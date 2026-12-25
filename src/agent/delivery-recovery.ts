import { BACKGROUND_CONTEXT, withCancel } from "@earendil-works/chord/context";
import {
	AssistantEntry,
	type ConversationId,
	defineExtension,
	defineTask,
	type EntryId,
	type Harness,
	type TaskId,
	type Tx,
} from "@earendil-works/pi-durable";
import { isReplyEnabled, readSettings } from "../config/settings.ts";
import { finalReplyText } from "../extensions/final-text.ts";
import { classifySendError, type MessageSender } from "../transport/send.ts";
import { DirectSends } from "./direct-send.ts";
import { Deliveries, type DeliveryStatus, MAX_RETRY_AGE_MS, RETRY_PACE_MS, retryDelayMs } from "./replies.ts";
import { RUN_RECORD, runRecord } from "./run.ts";

export const DELIVERY_KIND = "imessage.delivery";
type Destination = { chatGuid: string; chat?: ConversationId; conversationId: ConversationId } & (
	| { kind: "reply"; answerId: EntryId; reconciledText?: string }
	| { kind: "direct"; requestId: string; respectAllowlist: boolean }
);
type Input = Destination & { previous?: TaskId; createdAt: number; file: boolean };
type Checkpoint =
	| { phase: "attempt"; file: boolean; failures: number; paced?: boolean }
	| { phase: "record" };

/** Resolve only the receipt named at admission. Old receipts cannot create tasks. */
async function part(tx: Tx, input: Destination, file: boolean) {
	if (input.kind === "reply") {
		const { answers } = await tx.doc(Deliveries, input.conversationId);
		const key = String(input.answerId);
		const entry = await tx.entry(AssistantEntry, input.answerId);
		return {
			status: answers[key],
			value: input.reconciledText ?? finalReplyText(entry?.model?.[0]),
			set: (status: DeliveryStatus) => {
				answers[key] = status;
			},
		};
	}
	const receipt = (await tx.doc(DirectSends)).requests.find(
		(r) => r.chatGuid === input.chatGuid && r.requestId === input.requestId,
	);
	if (!receipt) throw new Error("Direct send receipt is missing");
	const field = file ? "fileStatus" : "textStatus";
	return {
		status: receipt[field],
		value: file ? receipt.filePath : receipt.text,
		receipt,
		set: (status: DeliveryStatus) => {
			receipt[field] = status;
		},
	};
}

async function finish(tx: Tx, input: Input, id: TaskId) {
	const { tails } = await tx.doc(DirectSends);
	const key = `chat:${input.chatGuid}`;
	if (tails?.[key] === id) delete tails[key];
	return { status: "terminal", outcome: { status: "completed", result: null } } as const;
}

export function deliveryExtension(workingDir: string, sender: MessageSender) {
	const Delivery = defineTask<Input, Checkpoint, null>({
		name: DELIVERY_KIND,
		version: 1,
		initial: (input) => ({ phase: "attempt", file: input.file, failures: 0 }),
		phases: {
			async attempt(task, runtime, context) {
				const { input } = task;
				const checkpoint = task.state.checkpoint;
				const { file, failures } = checkpoint;
				if (input.previous !== undefined) await runtime.waitForTask(input.previous, context);
				const settings =
					input.kind === "reply" || input.respectAllowlist ? await readSettings(workingDir) : undefined;
				const enabled = !settings || isReplyEnabled(settings, input.chatGuid);
				let content: string | undefined;
				// Commit the external-effect fence before calling Messages. If this phase is
				// interrupted, the next invocation may see sending/unknown, never permission to send.
				await runtime.commit(async (tx) => {
					const item = await part(tx, input, file);
					if (item.status !== "retrying") return { status: "running", checkpoint: { phase: "record" } };
					const now = runtime.now();
					if (!item.value || Date.now() - input.createdAt >= MAX_RETRY_AGE_MS) {
						item.set("unknown");
						return { status: "running", checkpoint: { phase: "record" } };
					}
					const sends = await tx.doc(DirectSends);
					const paced = checkpoint.paced || failures > 0 || input.previous !== undefined;
					const until = Math.max(
						sends.cooldownUntil ?? 0,
						paced ? (sends.nextRetryAt ?? 0) : 0,
						enabled ? 0 : now + 60_000,
					);
					if (until > now) return { status: "sleeping", until, checkpoint: { ...checkpoint, paced: true } };
					if (paced) sends.nextRetryAt = now + RETRY_PACE_MS;
					item.set("sending");
					content = item.value;
				}, context);
				if (!content) return;
				let failure: ReturnType<typeof classifySendError> | undefined;
				try {
					if (file) await sender.sendAttachment(input.chatGuid, content);
					else if (input.kind === "reply")
						await sender.sendMessage(input.chatGuid, content, settings?.richText);
					else await sender.sendMessage(input.chatGuid, content);
				} catch (error) {
					failure = classifySendError(error);
				}
				await runtime.commit(async (tx) => {
					const item = await part(tx, input, file);
					if (item.status !== "sending") return { status: "running", checkpoint: { phase: "record" } };
					if (
						failure?.kind === "pre_send" &&
						(failure.maxAttempts === undefined || failures + 1 < failure.maxAttempts)
					) {
						item.set("retrying");
						const now = runtime.now();
						console.warn(
							"Delivery retry scheduled",
							task.id,
							file ? "file" : "text",
							failures + 1,
							retryDelayMs(failures + 1),
						);
						if (failure.maxAttempts === undefined)
							(await tx.doc(DirectSends)).cooldownUntil = now + retryDelayMs(1);
						return {
							status: "sleeping",
							until: now + retryDelayMs(failures + 1),
							checkpoint: { ...checkpoint, failures: failures + 1 },
						};
					}
					item.set(failure ? "unknown" : "sent");
					if (failure) console.warn("Delivery unknown", task.id, file ? "file" : "text", failure.kind);
					if (!failure && !file && item.receipt?.fileStatus === "not_attempted") {
						item.receipt.fileStatus = "retrying";
						return { status: "running", checkpoint: { phase: "attempt", file: true, failures: 0 } };
					}
					return { status: "running", checkpoint: { phase: "record" } };
				}, context);
			},
			async record(task, runtime, context) {
				const { input } = task;
				if (input.chat !== undefined) {
					const chat = await runtime.conversation(input.chat, context);
					if (!chat) throw new Error("Missing chat for delivery");
					let requestId: string;
					let text: string;
					if (input.kind === "reply") {
						const status = (await runtime.snapshot(Deliveries, input.conversationId, context))?.answers[
							String(input.answerId)
						];
						const answer = await runtime.entry(AssistantEntry, input.answerId, context);
						requestId = `${RUN_RECORD}:${input.answerId}`;
						text = `[/run reply, ${status}]\n${finalReplyText(answer?.model?.[0])}`;
					} else {
						const receipt = (await runtime.snapshot(DirectSends, context))?.requests.find(
							(r) => r.chatGuid === input.chatGuid && r.requestId === input.requestId,
						);
						if (!receipt) throw new Error("Missing direct send");
						requestId = `direct:${input.requestId}`;
						text = [
							receipt.text ? `[sent message, ${receipt.textStatus}]\n${receipt.text}` : undefined,
							receipt.fileStatus === "sent" || receipt.fileStatus === "unknown"
								? `[sent file, ${receipt.fileStatus}] ${receipt.filePath}`
								: undefined,
						]
							.filter(Boolean)
							.join("\n");
					}
					await chat.submit({ type: "write", requestId, entry: runRecord(text, runtime.now()) }, context);
				}
				await runtime.commit((tx) => finish(tx, input, task.id), context);
			},
		},
		async abort(task, runtime, context) {
			await runtime.commit(async (tx) => {
				const checkpoint = task.state.checkpoint;
				if (checkpoint.phase === "attempt") {
					const item = await part(tx, task.input, checkpoint.file);
					if (item.status === "retrying" || item.status === "sending") item.set("unknown");
				}
				await finish(tx, task.input, task.id);
				return { status: "terminal", outcome: { status: "aborted" } };
			}, context);
		},
	});
	return {
		extension: defineExtension({ name: "delivery", tasks: [Delivery] }),
		async admit(tx: Tx, destination: Destination, file = false) {
			const sends = await tx.doc(DirectSends);
			const key = `chat:${destination.chatGuid}`;
			sends.tails ??= {};
			const previous = sends.tails[key];
			const id = await tx.createTask(
				Delivery,
				{ ...destination, file, createdAt: Date.now(), ...(previous !== undefined ? { previous } : {}) },
				{
					conversationId: destination.conversationId,
					ownership: { kind: "conversation" },
					background: true,
				},
			);
			sends.tails[key] = id;
			return previous === undefined ? id : undefined;
		},
	};
}
export type AdmitDelivery = ReturnType<typeof deliveryExtension>["admit"];

/** Return the initial receipt to a synchronous caller. Sleeping work belongs to Durable. */
export async function firstReceipt(harness: Harness, id: TaskId | undefined) {
	if (id === undefined) return;
	const { context, cancel } = withCancel(BACKGROUND_CONTEXT);
	// Cancel only our wait on the first persisted sleep, never the background task.
	const observation = harness.observeCommits({
		advance({ changes }) {
			for (const change of changes)
				if (change.type === "task" && change.value.id === id && change.value.state.status === "sleeping")
					cancel();
		},
		end() {},
	});
	try {
		if ((await harness.getTask(id, BACKGROUND_CONTEXT))?.state.status === "sleeping") return;
		await harness.waitForTask(id, context);
	} catch (error) {
		if (!context.abortSignal?.aborted) throw error;
	} finally {
		observation.detach();
		cancel();
	}
}
