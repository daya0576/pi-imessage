import { basename } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
	AssistantEntry,
	type Cursor,
	type EntryId,
	type Harness,
	type Storage,
	UserEntry,
} from "@earendil-works/pi-durable";
import type { Settings } from "../config/settings.ts";
import { finalReplyText, interimText } from "../extensions/final-text.ts";
import { type DeliveryInspector, type MessageSender, normalizeOutgoingText } from "../transport/send.ts";
import { type AgentDefaults, Chats, chatConversation } from "./chats.ts";
import {
	buildVerificationContext,
	type DeliveryTarget,
	directKey,
	evaluateAttemptFailure,
	hasActiveSendInChat,
	hasEarlierPendingInChat,
	isReceiptTerminal,
	nextChatOrderSeq,
	recordDirectMatched,
	verifyAttemptWithContext,
} from "./delivery-recovery.ts";
import { type DirectSendReceipt, DirectSends } from "./direct-send.ts";
import {
	type ActiveAttempt,
	Deliveries,
	type DeliveryStatus,
	MAX_RETRY_AGE_MS,
	MAX_VERIFY_PENDING_MS,
	RETRY_PACE_MS,
	UNCERTAIN_SETTLE_MS,
} from "./replies.ts";
import { RUN_RECORD, Runs, runRecord } from "./run.ts";

export type SendText = MessageSender["sendMessage"];

async function targets(harness: Harness): Promise<DeliveryTarget[]> {
	const chats = (await harness.snapshot(Chats, BACKGROUND_CONTEXT))?.items ?? [];
	const runs = (await harness.snapshot(Runs, BACKGROUND_CONTEXT))?.items ?? [];
	return [
		...chats,
		...runs.map((run) => ({
			conversationId: run.conversationId,
			chatGuid: run.chatGuid,
			chat: run.chat,
			label: "/run reply",
		})),
	];
}

async function appendRunReplyRecord(
	harness: Harness,
	target: DeliveryTarget,
	answerId: EntryId,
	status: DeliveryStatus,
	text: string,
) {
	if (target.chat === undefined || (status !== "sent" && status !== "unknown")) return;
	const chat = await harness.conversation(target.chat, BACKGROUND_CONTEXT);
	await chat?.submit(
		{
			type: "write",
			requestId: `${RUN_RECORD}:${answerId}`,
			entry: runRecord(`[${target.label}, ${status}]\n${text}`, Date.now()),
		},
		BACKGROUND_CONTEXT,
	);
}

async function appendDirectChatRecord(
	harness: Harness,
	defaults: AgentDefaults,
	receipt: DirectSendReceipt,
	recordInChat: boolean | undefined,
) {
	if (recordInChat === false || !isReceiptTerminal(receipt)) return;
	const parts = [
		receipt.textStatus === "sent" || receipt.textStatus === "unknown"
			? `[sent message, ${receipt.textStatus}]\n${receipt.text}`
			: undefined,
		receipt.fileStatus === "sent" || receipt.fileStatus === "unknown"
			? `[sent file, ${receipt.fileStatus}] ${receipt.filePath}`
			: undefined,
	].filter((part) => part !== undefined);
	if (parts.length === 0) return;
	await (await chatConversation(harness, defaults, receipt.chatGuid)).submit(
		{
			type: "write",
			requestId: `direct:${receipt.requestId}`,
			entry: runRecord(parts.join("\n"), Date.now()),
		},
		BACKGROUND_CONTEXT,
	);
}

export async function recoverSending(harness: Harness, inspector?: DeliveryInspector) {
	const now = Date.now();
	const directUpdates = await harness.commit(async (tx) => {
		const sends = await tx.doc(DirectSends);
		const unknown: { chatGuid: string; requestId: string; part: string }[] = [];
		const retrying: { chatGuid: string; requestId: string; part: string }[] = [];
		for (const receipt of sends.requests) {
			const key = directKey(receipt.chatGuid, receipt.requestId);
			const pending = sends.pending?.[key];
			for (const part of ["textStatus", "fileStatus"] as const) {
				const partName = part === "textStatus" ? "text" : "file";
				const partState = pending?.[partName];
				if (receipt[part] === "sending") {
					if (
						inspector &&
						partState?.activeAttempt?.baselineRowId !== undefined &&
						!partState.activeAttempt.richText?.enabled
					) {
						receipt[part] = "retrying";
						partState.activeAttempt.uncertainError ??= "interrupted_by_restart";
						partState.nextAttemptAt = now;
						retrying.push({ chatGuid: receipt.chatGuid, requestId: receipt.requestId, part });
					} else {
						receipt[part] = "unknown";
						if (pending) delete pending[partName];
						unknown.push({ chatGuid: receipt.chatGuid, requestId: receipt.requestId, part });
					}
				} else if (receipt[part] === "retrying" && partState && !partState.activeAttempt) {
					partState.nextAttemptAt = Math.min(partState.nextAttemptAt, now);
				}
			}
			if (pending && !pending.text && !pending.file) delete sends.pending?.[key];
		}
		return { unknown, retrying };
	}, BACKGROUND_CONTEXT);
	for (const { chatGuid, requestId, part } of directUpdates.unknown)
		console.warn("Direct delivery unknown", chatGuid, requestId, part);
	for (const { chatGuid, requestId, part } of directUpdates.retrying)
		console.warn("Direct delivery queued for verification", chatGuid, requestId, part);

	for (const { conversationId } of await targets(harness)) {
		const updates = await harness.commit(async (tx) => {
			const deliveries = await tx.doc(Deliveries, conversationId);
			const unknown: string[] = [];
			const retrying: string[] = [];
			for (const [answerId, status] of Object.entries(deliveries.answers)) {
				const retry = deliveries.retries?.[answerId];
				if (status === "sending") {
					if (
						inspector &&
						retry?.activeAttempt?.baselineRowId !== undefined &&
						!retry.activeAttempt.richText?.enabled
					) {
						deliveries.answers[answerId] = "retrying";
						retry.activeAttempt.uncertainError ??= "interrupted_by_restart";
						retry.nextAttemptAt = now;
						retrying.push(answerId);
					} else {
						deliveries.answers[answerId] = "unknown";
						delete deliveries.retries?.[answerId];
						unknown.push(answerId);
					}
				} else if (status === "retrying" && retry && !retry.activeAttempt) {
					retry.nextAttemptAt = Math.min(retry.nextAttemptAt, now);
				}
			}
			return { unknown, retrying };
		}, BACKGROUND_CONTEXT);
		for (const answerId of updates.unknown) console.warn("Reply delivery unknown", conversationId, answerId);
		for (const answerId of updates.retrying)
			console.warn("Reply delivery queued for verification", conversationId, answerId);
	}
}

/** Returns false when the answer must wait for an earlier in-flight or queued send. */
async function deliverAnswer(
	harness: Harness,
	storage: Storage,
	target: DeliveryTarget,
	answerId: EntryId,
	send: SendText,
	options: {
		inspector?: DeliveryInspector;
		richText?: Settings["richText"];
		cooldownUntil?: number;
		onHostWidePreSend?: () => void;
	},
) {
	const { conversationId } = target;
	const attemptStart = Date.now();
	const preBaseline = options.inspector?.baseline();
	const claim = await harness.commit(async (tx) => {
		const entry = await tx.entry(AssistantEntry, answerId);
		const text = finalReplyText(entry?.model?.[0]);
		const deliveries = await tx.doc(Deliveries, conversationId);
		const key = String(answerId);
		const decided = () => {
			if (deliveries.scanned === undefined || deliveries.scanned < answerId) deliveries.scanned = answerId;
			return true;
		};
		if (!text || deliveries.answers[key] || deliveries.drafts?.[key]) return { decided: decided() };

		// The owning Session serializes admission with this claim. Read committed native submissions,
		// not arbitrary user entries: passive logs and /run continuation text are not new human input.
		let intervening = false;
		let cursor: Cursor | undefined;
		do {
			const page = await storage.scanSubmissions({ conversationId }, 100, cursor, BACKGROUND_CONTEXT);
			intervening = page.items.some(
				(input) =>
					input.type === "input" &&
					(input.status === "queued" || (input.entry !== undefined && input.entry > answerId)),
			);
			cursor = page.next;
		} while (cursor && !intervening);
		if (intervening) {
			deliveries.drafts ??= {};
			deliveries.drafts[key] = { status: "held", reason: "newer_input" };
			return { decided: decided() };
		}
		// Do not overtake an earlier in-flight send in this conversation.
		if (Object.values(deliveries.answers).includes("sending")) return { decided: false };

		// The same text already went out beside a tool call in this turn: the user has seen it.
		const sends = (await tx.doc(DirectSends)).requests;
		let echoed: "sent" | "sending" | undefined;
		let turnCursor: Cursor | undefined;
		do {
			const page = await tx.scanEntries({ conversationId, maxEntryId: answerId }, 100, turnCursor);
			for (const item of page.items) {
				if (UserEntry.is(item)) {
					turnCursor = undefined;
					break;
				}
				if (!AssistantEntry.is(item) || interimText(item.model?.[0]) !== text) continue;
				const status = sends.find(
					(sendItem) => sendItem.chatGuid === target.chatGuid && sendItem.requestId === `interim:${item.id}`,
				)?.textStatus;
				if (status === "sent" || status === "sending") echoed = status;
				if (echoed) break;
			}
			turnCursor = echoed ? undefined : page.next;
		} while (turnCursor);
		// Wait for that send to settle instead of racing it.
		if (echoed === "sending") return { decided: false };

		// Finals are claimed in order, so the only earlier unsent ones are held drafts; this answer replaces them.
		const drafts = deliveries.drafts ?? {};
		for (const [previous, draft] of Object.entries(drafts))
			if (draft.status === "held" && Number(previous) < answerId)
				drafts[previous] = { status: "superseded", replacement: answerId };

		if (echoed === "sent") {
			deliveries.answers[key] = "sent";
			return { decided: decided(), text, echoed: true };
		}

		const seq = await nextChatOrderSeq(tx);
		const deferToQueue =
			(options.cooldownUntil !== undefined && attemptStart < options.cooldownUntil) ||
			(await hasEarlierPendingInChat(tx, target.chatGuid));
		if (deferToQueue) {
			deliveries.answers[key] = "retrying";
			deliveries.retries ??= {};
			deliveries.retries[key] = {
				claimedAt: attemptStart,
				seq,
				attempts: 0,
				nextAttemptAt: options.cooldownUntil ?? attemptStart,
			};
			return { decided: decided(), queued: true };
		}

		const activeAttempt: ActiveAttempt = {
			startedAt: attemptStart,
			...(preBaseline !== undefined
				? { baselineRowId: preBaseline.messageRowId, baselineAttachmentId: preBaseline.attachmentRowId }
				: {}),
			...(options.richText?.enabled ? { richText: { ...options.richText } } : {}),
		};
		deliveries.answers[key] = "sending";
		deliveries.retries ??= {};
		deliveries.retries[key] = {
			claimedAt: attemptStart,
			seq,
			attempts: 1,
			nextAttemptAt: attemptStart,
			activeAttempt,
		};
		const verificationContext =
			options.inspector && preBaseline !== undefined
				? await buildVerificationContext(
						tx,
						target.chatGuid,
						activeAttempt,
						{ normText: normalizeOutgoingText(text) },
						`reply:${conversationId}:${key}`,
					)
				: undefined;
		return {
			decided: decided(),
			text,
			echoed: false,
			activeAttempt,
			verificationContext,
		};
	}, BACKGROUND_CONTEXT);
	if (!claim.text || claim.queued) return claim.decided;

	let status: DeliveryStatus = "sent";
	if (claim.echoed) console.log("Reply already sent as interim", conversationId, String(answerId));
	else if (claim.activeAttempt) {
		const activeAttempt = claim.activeAttempt;
		const replyText = claim.text;
		const inspector = options.inspector;
		const verificationContext = claim.verificationContext;
		let failure: ReturnType<typeof evaluateAttemptFailure> | undefined;
		try {
			await send(target.chatGuid, replyText);
		} catch (error) {
			failure = evaluateAttemptFailure({
				error,
				now: Date.now(),
				attempts: 1,
				activeAttempt,
				inspector,
				verify:
					inspector && verificationContext
						? () =>
								verifyAttemptWithContext(
									inspector,
									{ kind: "text", chatGuid: target.chatGuid, text: replyText },
									activeAttempt,
									verificationContext,
								)
						: undefined,
			});
			if (failure.hostWidePreSend) options.onHostWidePreSend?.();
			status = failure.status;
		}
		const verified =
			status === "sent" && inspector && verificationContext
				? verifyAttemptWithContext(
						inspector,
						{ kind: "text", chatGuid: target.chatGuid, text: replyText },
						activeAttempt,
						verificationContext,
					)
				: undefined;
		const matchedRowId =
			failure?.matched?.rowId ?? (verified?.outcome === "sent" ? verified.matchedRowId : undefined);
		await harness.commit(async (tx) => {
			const deliveries = await tx.doc(Deliveries, conversationId);
			const key = String(answerId);
			deliveries.answers[key] = status;
			if (status === "sent") {
				delete deliveries.retries?.[key];
				deliveries.matched ??= {};
				deliveries.matched[key] = {
					...(activeAttempt.baselineRowId !== undefined
						? { baselineRowId: activeAttempt.baselineRowId }
						: {}),
					...(matchedRowId !== undefined ? { rowId: matchedRowId } : {}),
					normText: normalizeOutgoingText(replyText),
					at: activeAttempt.startedAt,
				};
			} else if (status === "retrying" && failure?.retry) {
				const prev = deliveries.retries?.[key];
				deliveries.retries ??= {};
				deliveries.retries[key] = {
					claimedAt: prev?.claimedAt ?? activeAttempt.startedAt,
					seq: prev?.seq ?? 0,
					...failure.retry,
				};
			} else {
				delete deliveries.retries?.[key];
			}
		}, BACKGROUND_CONTEXT);
		if (status === "unknown") console.warn("Reply delivery unknown", conversationId, String(answerId));
		else if (status === "retrying")
			console.warn(
				"Reply delivery queued for retry",
				conversationId,
				String(answerId),
				failure?.warning ?? "",
			);
	}
	await appendRunReplyRecord(harness, target, answerId, status, claim.text);
	return true;
}

/** Sends committed final answers in order, including those a /run writes between continuations. */
export async function deliverReplies(
	harness: Harness,
	storage: Storage,
	send: SendText,
	enabled: (chatGuid: string) => boolean,
	options: {
		inspector?: DeliveryInspector;
		richText?: Settings["richText"];
		cooldownUntil?: number;
		onHostWidePreSend?: () => void;
	} = {},
) {
	for (const target of await targets(harness)) {
		if (!enabled(target.chatGuid)) continue;
		const scanned = (await harness.snapshot(Deliveries, target.conversationId, BACKGROUND_CONTEXT))?.scanned;
		const answers: EntryId[] = [];
		let cursor: Cursor | undefined;
		do {
			const page = await storage.scanEntries(
				{ conversationId: target.conversationId, ...(scanned === undefined ? {} : { minEntryId: scanned }) },
				100,
				cursor,
				BACKGROUND_CONTEXT,
			);
			for (const entry of page.items)
				if (AssistantEntry.is(entry) && finalReplyText(entry.model?.[0])) answers.push(entry.id);
			cursor = page.next;
		} while (cursor);
		for (const answerId of answers.reverse())
			if (!(await deliverAnswer(harness, storage, target, answerId, send, options))) break;
	}
}

type PendingItem =
	| {
			kind: "reply";
			chatGuid: string;
			seq: number;
			claimedAt: number;
			nextAttemptAt: number;
			attempts: number;
			maxAttempts?: number;
			activeAttempt?: ActiveAttempt;
			target: DeliveryTarget;
			answerId: EntryId;
			text: string;
	  }
	| {
			kind: "direct";
			chatGuid: string;
			seq: number;
			claimedAt: number;
			nextAttemptAt: number;
			activeAttempt?: ActiveAttempt;
			key: string;
			requestId: string;
			respectAllowlist: boolean;
			recordInChat: boolean;
			text: string | null;
			filePath: string | null;
			textStatus: DeliveryStatus | "not_attempted" | null;
			fileStatus: DeliveryStatus | "not_attempted" | null;
			part: "text" | "file";
			attempts: number;
			maxAttempts?: number;
	  };

async function collectPendingItems(harness: Harness): Promise<PendingItem[]> {
	const items: PendingItem[] = [];
	const sends = await harness.snapshot(DirectSends, BACKGROUND_CONTEXT);
	for (const [key, pending] of Object.entries(sends?.pending ?? {})) {
		const receipt = sends?.requests.find(
			(item) => item.chatGuid === pending.chatGuid && item.requestId === pending.requestId,
		);
		if (!receipt) continue;
		const partName =
			receipt.textStatus === "retrying" && pending.text
				? "text"
				: receipt.fileStatus === "retrying" && pending.file
					? "file"
					: undefined;
		const partState = partName ? pending[partName] : undefined;
		if (!partName || !partState) continue;
		items.push({
			kind: "direct",
			chatGuid: pending.chatGuid,
			seq: pending.seq,
			claimedAt: pending.claimedAt,
			nextAttemptAt: partState.nextAttemptAt,
			activeAttempt: partState.activeAttempt,
			key,
			requestId: pending.requestId,
			respectAllowlist: Boolean(pending.respectAllowlist),
			recordInChat: pending.recordInChat !== false,
			text: receipt.text,
			filePath: receipt.filePath,
			textStatus: receipt.textStatus,
			fileStatus: receipt.fileStatus,
			part: partName,
			attempts: partState.attempts,
			maxAttempts: partState.maxAttempts,
		});
	}

	for (const target of await targets(harness)) {
		const deliveries = await harness.snapshot(Deliveries, target.conversationId, BACKGROUND_CONTEXT);
		for (const [key, retry] of Object.entries(deliveries?.retries ?? {})) {
			if (deliveries?.answers[key] !== "retrying") continue;
			const answerId = Number(key) as EntryId;
			const entry = await harness.commit((tx) => tx.entry(AssistantEntry, answerId), BACKGROUND_CONTEXT);
			const text = finalReplyText(entry?.model?.[0]);
			if (!text) continue;
			items.push({
				kind: "reply",
				chatGuid: target.chatGuid,
				seq: retry.seq,
				claimedAt: retry.claimedAt,
				nextAttemptAt: retry.nextAttemptAt,
				attempts: retry.attempts,
				maxAttempts: retry.maxAttempts,
				activeAttempt: retry.activeAttempt,
				target,
				answerId,
				text,
			});
		}
	}
	return items;
}

async function settleVerifiedOutcome(
	harness: Harness,
	defaults: AgentDefaults,
	item: PendingItem,
	status: DeliveryStatus,
	matched: { rowId?: number; attachmentId?: number; reason?: string },
	nextRetry?: { nextAttemptAt: number; clearActiveAttempt?: boolean },
) {
	if (item.kind === "reply") {
		await harness.commit(async (tx) => {
			const deliveries = await tx.doc(Deliveries, item.target.conversationId);
			const key = String(item.answerId);
			if (deliveries.answers[key] !== "retrying") return;
			if (status === "sent") {
				deliveries.answers[key] = "sent";
				delete deliveries.retries?.[key];
				deliveries.matched ??= {};
				deliveries.matched[key] = {
					...(item.activeAttempt?.baselineRowId !== undefined
						? { baselineRowId: item.activeAttempt.baselineRowId }
						: {}),
					...(matched.rowId !== undefined ? { rowId: matched.rowId } : {}),
					normText: normalizeOutgoingText(item.text),
					at: item.activeAttempt?.startedAt ?? Date.now(),
				};
			} else if (status === "unknown") {
				deliveries.answers[key] = "unknown";
				delete deliveries.retries?.[key];
			} else if (deliveries.retries?.[key]) {
				deliveries.retries[key].nextAttemptAt = nextRetry?.nextAttemptAt ?? Date.now();
				if (nextRetry?.clearActiveAttempt) delete deliveries.retries[key].activeAttempt;
			}
		}, BACKGROUND_CONTEXT);
		if (status === "unknown")
			console.warn(
				"Reply delivery unknown",
				item.target.conversationId,
				String(item.answerId),
				matched.reason ?? "",
			);
		await appendRunReplyRecord(harness, item.target, item.answerId, status, item.text);
		return;
	}

	const receipt = await harness.commit(async (tx) => {
		const sends = await tx.doc(DirectSends);
		const record = sends.requests.find(
			(entry) => entry.chatGuid === item.chatGuid && entry.requestId === item.requestId,
		);
		const pending = sends.pending?.[item.key];
		if (!record) return undefined;
		const statusField = item.part === "text" ? "textStatus" : "fileStatus";
		if (record[statusField] !== "retrying") return undefined;
		if (status === "sent") {
			record[statusField] = "sent";
			const matchTarget =
				item.part === "text"
					? { normText: normalizeOutgoingText(item.text ?? "") }
					: { fileName: basename(item.filePath ?? "") };
			recordDirectMatched(sends, {
				chatGuid: item.chatGuid,
				key: `direct:${item.part}:${item.key}`,
				...(item.activeAttempt?.baselineRowId !== undefined
					? { baselineRowId: item.activeAttempt.baselineRowId }
					: {}),
				...(matched.rowId !== undefined ? { rowId: matched.rowId } : {}),
				...(matched.attachmentId !== undefined ? { attachmentId: matched.attachmentId } : {}),
				...matchTarget,
				at: item.activeAttempt?.startedAt ?? Date.now(),
			});
			if (pending) {
				delete pending[item.part];
				if (item.part === "text" && record.filePath && record.fileStatus === "not_attempted") {
					record.fileStatus = "retrying";
					pending.file = { attempts: 0, nextAttemptAt: Date.now() };
				}
				if (!pending.text && !pending.file) delete sends.pending?.[item.key];
			}
		} else if (status === "unknown") {
			record[statusField] = "unknown";
			if (pending) {
				delete pending[item.part];
				if (!pending.text && !pending.file) delete sends.pending?.[item.key];
			}
		} else {
			const partPending = pending?.[item.part];
			if (partPending) {
				partPending.nextAttemptAt = nextRetry?.nextAttemptAt ?? Date.now();
				if (nextRetry?.clearActiveAttempt) delete partPending.activeAttempt;
			}
		}
		return { ...record };
	}, BACKGROUND_CONTEXT);
	if (status === "unknown")
		console.warn("Direct delivery unknown", item.chatGuid, item.requestId, item.part, matched.reason ?? "");
	if (receipt) await appendDirectChatRecord(harness, defaults, receipt, item.recordInChat);
}

/**
 * Reconciles pending uncertain deliveries against chat.db and drains at most one
 * due head-of-line item per call in strict per-chat FIFO order.
 */
export async function drainPendingDeliveries(options: {
	harness: Harness;
	defaults: AgentDefaults;
	sender: MessageSender;
	inspector?: DeliveryInspector;
	enabled: (chatGuid: string) => boolean;
	richText: Settings["richText"];
	state: { lastRetryAttemptAt: number; cooldownUntil: number; draining: boolean };
}) {
	const { harness, defaults, sender, inspector, enabled, richText, state } = options;
	if (state.draining) return;
	state.draining = true;
	try {
		let pending = await collectPendingItems(harness);
		if (pending.length === 0) return;

		// Step 1: Verify any item with an activeAttempt against chat.db before retrying or advancing.
		const now = Date.now();
		for (const item of pending) {
			if (!item.activeAttempt) continue;
			const attempt = item.activeAttempt;
			if (!inspector || attempt.baselineRowId === undefined || attempt.richText?.enabled) {
				await settleVerifiedOutcome(harness, defaults, item, "unknown", {
					reason: "unverifiable_attempt",
				});
				continue;
			}
			const verificationContext = await harness.commit(
				(tx) =>
					buildVerificationContext(
						tx,
						item.chatGuid,
						attempt,
						item.kind === "reply" || item.part === "text"
							? { normText: normalizeOutgoingText(item.kind === "reply" ? item.text : (item.text ?? "")) }
							: { fileName: basename(item.filePath ?? "") },
						item.kind === "reply"
							? `reply:${item.target.conversationId}:${item.answerId}`
							: `direct:${item.part}:${item.key}`,
					),
				BACKGROUND_CONTEXT,
			);
			const verified = verifyAttemptWithContext(
				inspector,
				item.kind === "reply"
					? { kind: "text", chatGuid: item.chatGuid, text: item.text }
					: item.part === "text"
						? { kind: "text", chatGuid: item.chatGuid, text: item.text ?? "" }
						: { kind: "file", chatGuid: item.chatGuid, filePath: item.filePath ?? "" },
				attempt,
				verificationContext,
			);
			if (verified.outcome === "sent") {
				await settleVerifiedOutcome(harness, defaults, item, "sent", {
					rowId: verified.matchedRowId,
					attachmentId: verified.matchedAttachmentId,
				});
			} else if (verified.outcome === "ambiguous" || now - attempt.startedAt >= MAX_VERIFY_PENDING_MS) {
				await settleVerifiedOutcome(harness, defaults, item, "unknown", {
					reason: verified.outcome === "ambiguous" ? verified.reason : "verification_timeout",
				});
			} else if (verified.outcome === "pending") {
				await settleVerifiedOutcome(harness, defaults, item, "retrying", {}, { nextAttemptAt: now + 2_000 });
			} else if (now - attempt.startedAt >= UNCERTAIN_SETTLE_MS) {
				await settleVerifiedOutcome(
					harness,
					defaults,
					item,
					"retrying",
					{},
					{ nextAttemptAt: now, clearActiveAttempt: true },
				);
			} else {
				await settleVerifiedOutcome(
					harness,
					defaults,
					item,
					"retrying",
					{},
					{ nextAttemptAt: attempt.startedAt + UNCERTAIN_SETTLE_MS },
				);
			}
		}

		// Step 2: Re-collect and pick one due head-of-line item across chats (per-chat FIFO).
		const retryNow = Date.now();
		if (retryNow - state.lastRetryAttemptAt < RETRY_PACE_MS || retryNow < state.cooldownUntil) return;
		pending = await collectPendingItems(harness);
		if (pending.length === 0) return;

		const headsByChat = new Map<string, PendingItem>();
		for (const item of pending) {
			const existing = headsByChat.get(item.chatGuid);
			if (!existing || item.seq < existing.seq) headsByChat.set(item.chatGuid, item);
		}
		const heads = [...headsByChat.values()].sort((a, b) => a.seq - b.seq);

		for (const head of heads) {
			if ((head.kind === "reply" || head.respectAllowlist) && !enabled(head.chatGuid)) continue;
			if (head.activeAttempt) continue;
			if (retryNow - head.claimedAt > MAX_RETRY_AGE_MS) {
				await settleVerifiedOutcome(harness, defaults, head, "unknown", { reason: "retry_ttl_expired" });
				continue;
			}
			if (retryNow < head.nextAttemptAt) continue;

			// Execute this single due head-of-line retry.
			state.lastRetryAttemptAt = retryNow;
			if (head.kind === "reply") {
				await retryReplyHead(harness, head, sender.sendMessage, richText, inspector, state);
			} else {
				await retryDirectHead(harness, defaults, head, sender, inspector, state);
			}
			return;
		}
	} finally {
		state.draining = false;
	}
}

async function retryReplyHead(
	harness: Harness,
	head: Extract<PendingItem, { kind: "reply" }>,
	sender: SendText,
	richText: Settings["richText"],
	inspector: DeliveryInspector | undefined,
	state: { cooldownUntil: number },
) {
	const attemptStart = Date.now();
	const baseline = inspector?.baseline();
	const activeAttempt: ActiveAttempt = {
		startedAt: attemptStart,
		...(baseline !== undefined
			? { baselineRowId: baseline.messageRowId, baselineAttachmentId: baseline.attachmentRowId }
			: {}),
		...(richText.enabled ? { richText: { ...richText } } : {}),
	};
	const attemptCount = head.attempts + 1;
	const claim = await harness.commit(async (tx) => {
		const deliveries = await tx.doc(Deliveries, head.target.conversationId);
		const key = String(head.answerId);
		if (deliveries.answers[key] !== "retrying") return { claimed: false as const };
		if (
			(await hasActiveSendInChat(tx, head.chatGuid)) ||
			(await hasEarlierPendingInChat(tx, head.chatGuid, head.seq))
		) {
			return { claimed: false as const };
		}
		deliveries.answers[key] = "sending";
		deliveries.retries ??= {};
		deliveries.retries[key] = {
			claimedAt: head.claimedAt,
			seq: head.seq,
			attempts: attemptCount,
			...(head.maxAttempts !== undefined ? { maxAttempts: head.maxAttempts } : {}),
			nextAttemptAt: attemptStart,
			activeAttempt,
		};
		const verificationContext =
			inspector && baseline !== undefined
				? await buildVerificationContext(
						tx,
						head.chatGuid,
						activeAttempt,
						{ normText: normalizeOutgoingText(head.text) },
						`reply:${head.target.conversationId}:${key}`,
					)
				: undefined;
		return { claimed: true as const, verificationContext };
	}, BACKGROUND_CONTEXT);
	if (!claim.claimed) return;
	const verificationContext = claim.verificationContext;

	let status: DeliveryStatus = "sent";
	let failure: ReturnType<typeof evaluateAttemptFailure> | undefined;
	try {
		await sender(head.chatGuid, head.text, richText);
	} catch (error) {
		failure = evaluateAttemptFailure({
			error,
			now: Date.now(),
			attempts: attemptCount,
			maxAttempts: head.maxAttempts,
			activeAttempt,
			inspector,
			verify:
				inspector && verificationContext
					? () =>
							verifyAttemptWithContext(
								inspector,
								{ kind: "text", chatGuid: head.chatGuid, text: head.text },
								activeAttempt,
								verificationContext,
							)
					: undefined,
		});
		if (failure.hostWidePreSend) state.cooldownUntil = Date.now() + 5_000;
		status = failure.status;
	}
	const verified =
		status === "sent" && inspector && verificationContext
			? verifyAttemptWithContext(
					inspector,
					{ kind: "text", chatGuid: head.chatGuid, text: head.text },
					activeAttempt,
					verificationContext,
				)
			: undefined;
	const matchedRowId =
		failure?.matched?.rowId ?? (verified?.outcome === "sent" ? verified.matchedRowId : undefined);
	await harness.commit(async (tx) => {
		const deliveries = await tx.doc(Deliveries, head.target.conversationId);
		const key = String(head.answerId);
		deliveries.answers[key] = status;
		if (status === "sent") {
			delete deliveries.retries?.[key];
			deliveries.matched ??= {};
			deliveries.matched[key] = {
				...(activeAttempt.baselineRowId !== undefined ? { baselineRowId: activeAttempt.baselineRowId } : {}),
				...(matchedRowId !== undefined ? { rowId: matchedRowId } : {}),
				normText: normalizeOutgoingText(head.text),
				at: attemptStart,
			};
		} else if (status === "retrying" && failure?.retry) {
			deliveries.retries ??= {};
			deliveries.retries[key] = {
				claimedAt: head.claimedAt,
				seq: head.seq,
				...failure.retry,
			};
		} else {
			delete deliveries.retries?.[key];
		}
	}, BACKGROUND_CONTEXT);
	if (status === "unknown")
		console.warn("Reply delivery unknown", head.target.conversationId, String(head.answerId));
	else if (status === "retrying")
		console.warn(
			"Reply delivery retry deferred",
			head.target.conversationId,
			String(head.answerId),
			failure?.warning ?? "",
		);
	await appendRunReplyRecord(harness, head.target, head.answerId, status, head.text);
}

async function retryDirectHead(
	harness: Harness,
	defaults: AgentDefaults,
	head: Extract<PendingItem, { kind: "direct" }>,
	sender: MessageSender,
	inspector: DeliveryInspector | undefined,
	state: { cooldownUntil: number },
) {
	async function runPart(partName: "text" | "file", priorAttempts: number, maxAttempts?: number) {
		const attemptStart = Date.now();
		const baseline = inspector?.baseline();
		const activeAttempt: ActiveAttempt = {
			startedAt: attemptStart,
			...(baseline !== undefined
				? { baselineRowId: baseline.messageRowId, baselineAttachmentId: baseline.attachmentRowId }
				: {}),
		};
		const attemptCount = priorAttempts + 1;
		const statusField = partName === "text" ? "textStatus" : "fileStatus";
		const matchTarget =
			partName === "text"
				? { normText: normalizeOutgoingText(head.text ?? "") }
				: { fileName: basename(head.filePath ?? "") };
		const matchKey = `direct:${partName}:${head.key}`;

		const claim = await harness.commit(async (tx) => {
			const sends = await tx.doc(DirectSends);
			const record = sends.requests.find(
				(item) => item.chatGuid === head.chatGuid && item.requestId === head.requestId,
			);
			const pending = sends.pending?.[head.key];
			if (!record || !pending) return { claimed: false as const };
			if (
				(await hasActiveSendInChat(tx, head.chatGuid)) ||
				(await hasEarlierPendingInChat(tx, head.chatGuid, head.seq))
			) {
				return { claimed: false as const };
			}
			record[statusField] = "sending";
			pending[partName] = {
				attempts: attemptCount,
				...(maxAttempts !== undefined ? { maxAttempts } : {}),
				nextAttemptAt: attemptStart,
				activeAttempt,
			};
			const verificationContext =
				inspector && baseline !== undefined
					? await buildVerificationContext(tx, head.chatGuid, activeAttempt, matchTarget, matchKey)
					: undefined;
			return { claimed: true as const, verificationContext };
		}, BACKGROUND_CONTEXT);
		if (!claim.claimed) return "retrying";
		const verificationContext = claim.verificationContext;

		let status: DeliveryStatus = "sent";
		let failure: ReturnType<typeof evaluateAttemptFailure> | undefined;
		try {
			if (partName === "text") await sender.sendMessage(head.chatGuid, head.text ?? "");
			else await sender.sendAttachment(head.chatGuid, head.filePath ?? "");
		} catch (error) {
			failure = evaluateAttemptFailure({
				error,
				now: Date.now(),
				attempts: attemptCount,
				maxAttempts,
				activeAttempt,
				inspector,
				verify:
					inspector && verificationContext
						? () =>
								verifyAttemptWithContext(
									inspector,
									partName === "text"
										? { kind: "text", chatGuid: head.chatGuid, text: head.text ?? "" }
										: { kind: "file", chatGuid: head.chatGuid, filePath: head.filePath ?? "" },
									activeAttempt,
									verificationContext,
								)
						: undefined,
			});
			if (failure.hostWidePreSend) state.cooldownUntil = Date.now() + 5_000;
			status = failure.status;
		}
		const verified =
			status === "sent" && inspector && verificationContext
				? verifyAttemptWithContext(
						inspector,
						partName === "text"
							? { kind: "text", chatGuid: head.chatGuid, text: head.text ?? "" }
							: { kind: "file", chatGuid: head.chatGuid, filePath: head.filePath ?? "" },
						activeAttempt,
						verificationContext,
					)
				: undefined;

		const receipt = await harness.commit(async (tx) => {
			const sends = await tx.doc(DirectSends);
			const record = sends.requests.find(
				(item) => item.chatGuid === head.chatGuid && item.requestId === head.requestId,
			);
			const pending = sends.pending?.[head.key];
			if (!record) return undefined;
			record[statusField] = status;
			if (status === "sent") {
				const resolvedRowId =
					failure?.matched?.rowId ?? (verified?.outcome === "sent" ? verified.matchedRowId : undefined);
				const resolvedAttachmentId =
					failure?.matched?.attachmentId ??
					(verified?.outcome === "sent" ? verified.matchedAttachmentId : undefined);
				recordDirectMatched(sends, {
					chatGuid: head.chatGuid,
					key: matchKey,
					...(activeAttempt.baselineRowId !== undefined
						? { baselineRowId: activeAttempt.baselineRowId }
						: {}),
					...(resolvedRowId !== undefined ? { rowId: resolvedRowId } : {}),
					...(resolvedAttachmentId !== undefined ? { attachmentId: resolvedAttachmentId } : {}),
					...matchTarget,
					at: attemptStart,
				});
				if (pending) {
					delete pending[partName];
					if (partName === "text" && record.filePath && record.fileStatus === "not_attempted") {
						record.fileStatus = "retrying";
						pending.file = { attempts: 0, nextAttemptAt: Date.now() };
					}
					if (!pending.text && !pending.file) delete sends.pending?.[head.key];
				}
			} else if (status === "retrying" && failure?.retry && pending) {
				pending[partName] = failure.retry;
			} else if (pending) {
				delete pending[partName];
				if (!pending.text && !pending.file) delete sends.pending?.[head.key];
			}
			return { ...record };
		}, BACKGROUND_CONTEXT);
		if (status === "unknown")
			console.warn(
				"Direct delivery unknown",
				head.chatGuid,
				head.requestId,
				statusField,
				failure?.warning ?? "",
			);
		else if (status === "retrying")
			console.warn(
				"Direct delivery retry deferred",
				head.chatGuid,
				head.requestId,
				statusField,
				failure?.warning ?? "",
			);
		if (receipt) await appendDirectChatRecord(harness, defaults, receipt, head.recordInChat);
		return status;
	}

	if (head.part === "text") {
		const textResult = await runPart("text", head.attempts, head.maxAttempts);
		if (textResult === "sent" && head.filePath && head.fileStatus === "not_attempted") {
			await runPart("file", 0, undefined);
		}
		return;
	}
	await runPart("file", head.attempts, head.maxAttempts);
}
