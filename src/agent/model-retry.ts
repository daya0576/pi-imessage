import { isDeepStrictEqual } from "node:util";
import { isContextOverflow } from "@earendil-works/pi-ai/utils/overflow";
import { isRetryableAssistantError } from "@earendil-works/pi-ai/utils/retry";
import {
	AssistantEntry,
	type ConversationId,
	type Cursor,
	defineDoc,
	defineExtension,
	defineTask,
	type EntryId,
	hook,
	LiveDoc,
	type SubmissionId,
	section,
	type TaskId,
	ToolTask,
	type Tx,
} from "@earendil-works/pi-durable";
import { isReplyEnabled, readSettings } from "../config/settings.ts";
import type { AdmitDelivery } from "./delivery-recovery.ts";
import { type DirectSendInput, DirectSends, directReceipt } from "./direct-send.ts";
import { activeRun, Runs } from "./run.ts";

export const MODEL_RETRY_KIND = "imessage.model-retry";
const INTERVAL = 5 * 60_000;
const DAY = 24 * 60 * 60_000;
type Input = { id: SubmissionId; receivedAt: number };
type Pending = {
	task: TaskId;
	inputs: Input[];
	continuation?: SubmissionId;
	interrupted?: { first: EntryId; last: EntryId };
	delayed?: boolean;
};

/** Only admissions made by the ordinary chat path can authorize a continuation. */
export const ModelRetry = defineDoc<{ pending?: Pending }>({
	kind: MODEL_RETRY_KIND,
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({}),
	checkpointWhen: () => true,
});

/** Match the actual failed generation, not a compaction, tool error or a prior failure. */
async function transient(tx: Tx, id: ConversationId, taskId: TaskId, first: EntryId) {
	let cursor: Cursor | undefined;
	do {
		const page = await tx.scanEntries({ conversationId: id, minEntryId: first }, 32, cursor);
		for (const entry of page.items) {
			if (!AssistantEntry.is(entry)) continue;
			const message = entry.model?.[0];
			if (
				entry.byTaskId !== taskId ||
				message?.role !== "assistant" ||
				isContextOverflow(message) ||
				!isRetryableAssistantError(message)
			)
				return;
			return entry.id;
		}
		cursor = page.next;
	} while (cursor);
}

/** Drop answered/cancelled work even if a new input beat the observer to the session line. */
export async function outstanding(tx: Tx, id: ConversationId) {
	const doc = await tx.doc(ModelRetry, id);
	const pending = doc.pending;
	if (!pending) return;
	const live = await tx.doc(LiveDoc, id);
	const latest = pending.continuation ?? pending.inputs.at(-1)?.id;
	if (!latest) return;
	const record = await tx.submission(latest);
	if (record?.status === "placed" || record?.status === "queued") return pending;
	const failure = live.runFailure;
	if (record?.status !== "unanswered" || record.reason !== "model_error" || !failure?.inputs.includes(latest))
		return;
	if (!failure.first) return;
	const last = await transient(tx, id, failure.taskId, failure.first);
	if (!last) return;
	// A queued message can start its own run immediately after the previous answer.
	// That answer also covers earlier failed inputs. Never inherit its deadline.
	for (let i = pending.inputs.length - 2; i >= 0; i--) {
		const prior = await tx.submission(pending.inputs[i].id);
		if (prior?.status === "done" || (prior?.status === "unanswered" && prior.reason !== "model_error")) {
			pending.inputs.splice(0, i + 1);
			delete pending.interrupted;
			delete pending.delayed;
			break;
		}
	}
	const original = await tx.submission(pending.inputs[0].id);
	pending.interrupted = { first: original?.entry ?? failure.first, last };
	return pending;
}

const done = { status: "terminal", outcome: { status: "completed", result: null } } as const;
type Checkpoint = { phase: "check"; due?: number };

export function modelRetryExtension(
	workingDir: string,
	admit: AdmitDelivery,
	notify: (input: DirectSendInput) => Promise<unknown>,
) {
	const task = defineTask<{ chatGuid: string }, Checkpoint, null>({
		name: MODEL_RETRY_KIND,
		version: 1,
		initial: () => ({ phase: "check" }),
		phases: {
			async check(task, runtime, context) {
				const {
					conversationId: id,
					input: { chatGuid },
				} = task;
				const { due } = task.state.checkpoint;
				const chat = await runtime.conversation(id, context);
				if (!chat) throw new Error("Missing model retry conversation");
				const enabled = due === undefined || isReplyEnabled(await readSettings(workingDir), chatGuid);
				let delayed = false;
				await runtime.commit(async (tx) => {
					const doc = await tx.doc(ModelRetry, id);
					if (doc.pending?.task !== task.id) return done;
					const live = await tx.doc(LiveDoc, id);
					// Follow generation handoffs, without waiting for unrelated work in the chat.
					if (live.run)
						return {
							status: "waiting",
							on: [live.run.taskId],
							policy: "allSettled",
							checkpoint: { phase: "check" },
						};
					const pending = await outstanding(tx, id);
					const failure = live.runFailure;
					if (
						!pending?.interrupted ||
						!failure ||
						!enabled ||
						!failure.inputs.includes(pending.continuation ?? pending.inputs[pending.inputs.length - 1].id)
					) {
						delete doc.pending;
						return done;
					}
					const now = runtime.now();
					const deadline = Math.min(...pending.inputs.map((input) => input.receivedAt)) + DAY;
					const failedAt = (await tx.task(failure.taskId))?.endedAt;
					const until = Math.min(
						deadline,
						failedAt === undefined ? (due ?? now + INTERVAL) : failedAt + INTERVAL,
					);
					const sleep = (at: number) =>
						({ status: "sleeping", until: at, checkpoint: { phase: "check", due: at } }) as const;
					if (due === undefined) {
						// Report only an outage that survived the first long retry. Mark the
						// transient notice before sending so recovery never replays it.
						if (pending.continuation && !pending.delayed && now < deadline) {
							pending.delayed = true;
							delayed = true;
						}
						return sleep(until);
					}
					if (now < until) return sleep(until);
					if (now >= deadline) {
						const requestId = `${MODEL_RETRY_KIND}:${task.id}:expired`;
						const text = "收到消息已满 24 小时，模型仍未能完成回复，已停止重试。如仍需要，请重新发消息。";
						const { existing } = directReceipt((await tx.doc(DirectSends)).requests, {
							chatGuid,
							requestId,
							text,
						});
						if (!existing)
							await admit(tx, {
								kind: "direct",
								requestId,
								chatGuid,
								conversationId: id,
								respectAllowlist: true,
							});
						delete doc.pending;
						return done;
					}
					if (activeRun((await tx.doc(Runs)).items, id)) return sleep(Math.min(deadline, now + INTERVAL));
					// Admission and checkpoint share a commit. A restart can only observe
					// the admitted continuation, never a new copy of the user's message.
					pending.continuation = await chat.admit(tx, { type: "continue" });
					return { status: "running", checkpoint: { phase: "check" } };
				}, context);
				if (
					delayed &&
					isReplyEnabled(await readSettings(workingDir), chatGuid) &&
					(await runtime.snapshot(ModelRetry, id, context))?.pending?.task === task.id
				)
					await notify({
						chatGuid,
						requestId: `${MODEL_RETRY_KIND}:${task.id}:delayed`,
						text: "模型暂时不可用，我会每 5 分钟重试，最晚到收到消息后 24 小时。发 /stop 可以取消。",
					});
			},
		},
		async abort(task, runtime, context) {
			await runtime.commit(async (tx) => {
				const doc = await tx.doc(ModelRetry, task.conversationId);
				if (doc.pending?.task === task.id) delete doc.pending;
				return { status: "terminal", outcome: { status: "aborted" } };
			}, context);
		},
	});
	return {
		task,
		extension: defineExtension({
			name: "model-retry",
			tasks: [task],
			sections: [
				section("interrupted-reply", async ({ conversationId, read }, context) => {
					const pending = (await read.snapshot(ModelRetry, conversationId, context))?.pending;
					if (
						pending?.interrupted ||
						(pending &&
							(await read.snapshot(LiveDoc, conversationId, context))?.runFailure?.reason === "model_error")
					)
						return "A model request failed before the chat got an answer. Finish the outstanding questions in context together with any new input, respecting corrections and cancellations. Use committed tool results. Never repeat completed actions or uncertain sends.";
				}),
			],
			hooks: [
				hook(ToolTask, {
					async beforeTool(call, api, context) {
						const pending = (await api.snapshot(ModelRetry, api.conversationId, context))?.pending;
						if (!pending) return;
						// A native failure boundary can hand queued input directly to a new
						// generation before the background observer has run.
						const live = await api.snapshot(LiveDoc, api.conversationId, context);
						const prior = live?.runFailure;
						const interrupted =
							prior?.reason === "model_error" && prior.first && live?.run?.first
								? { first: pending.interrupted?.first ?? prior.first, last: live.run.first }
								: pending.interrupted;
						if (!interrupted) return;
						let cursor: Cursor | undefined;
						do {
							const page = await api.entries(
								{ minEntryId: interrupted.first, maxEntryId: interrupted.last },
								64,
								cursor,
								context,
							);
							for (const entry of page.items) {
								if (!AssistantEntry.is(entry)) continue;
								const message = entry.model?.[0];
								if (
									message?.role === "assistant" &&
									message.stopReason === "toolUse" &&
									message.content.some(
										(part) =>
											part.type === "toolCall" &&
											part.name === call.name &&
											isDeepStrictEqual(part.arguments, call.arguments),
									)
								)
									return {
										block:
											"Already attempted before the interruption. Use its recorded result. Do not repeat the action.",
									};
							}
							cursor = page.next;
						} while (cursor);
					},
				}),
			],
		}),
	};
}
export type RetryTask = ReturnType<typeof modelRetryExtension>["task"];
