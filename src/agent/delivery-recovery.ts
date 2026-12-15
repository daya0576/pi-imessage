import { basename } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import type { ConversationId, Harness, Tx } from "@earendil-works/pi-durable";
import type { Settings } from "../config/settings.ts";
import {
	classifySendError,
	type DeliveryInspector,
	normalizeOutgoingText,
	type VerifyOutcome,
} from "../transport/send.ts";
import { Chats } from "./chats.ts";
import { type DirectPendingPart, type DirectSendReceipt, DirectSends } from "./direct-send.ts";
import {
	type ActiveAttempt,
	Deliveries,
	type DeliveryStatus,
	type MatchedSendRow,
	retryDelayMs,
} from "./replies.ts";
import { Runs } from "./run.ts";

export type SendVerificationContext = {
	claimedRowIds: Set<number>;
	claimedAttachmentIds: Set<number>;
	reservedUnclaimedCount: number;
};

export function directKey(chatGuid: string, requestId: string) {
	return `${chatGuid}\0${requestId}`;
}

export function isReceiptTerminal(receipt: DirectSendReceipt): boolean {
	const textPending = receipt.textStatus === "sending" || receipt.textStatus === "retrying";
	const filePending = receipt.fileStatus === "sending" || receipt.fileStatus === "retrying";
	if (textPending || filePending) return false;
	if (receipt.fileStatus === "not_attempted" && receipt.textStatus === "sent") return false;
	return true;
}

export function nextDirectSeq(sends: {
	seq?: number;
	requests: DirectSendReceipt[];
	pending?: Record<string, { seq: number }>;
}): number {
	let max = sends.seq ?? 0;
	for (const record of Object.values(sends.pending ?? {})) {
		if (record.seq > max) max = record.seq;
	}
	const next = max + 1;
	sends.seq = next;
	return next;
}

export async function nextChatOrderSeq(tx: Tx): Promise<number> {
	const sends = await tx.doc(DirectSends);
	let max = sends.seq ?? 0;
	for (const record of Object.values(sends.pending ?? {})) {
		if (record.seq > max) max = record.seq;
	}
	const next = max + 1;
	sends.seq = next;
	return next;
}

export type DeliveryTarget = {
	conversationId: ConversationId;
	chatGuid: string;
	chat?: ConversationId;
	label?: string;
};

export async function deliveryTargets(tx: Tx): Promise<DeliveryTarget[]> {
	const chats = (await tx.doc(Chats)).items;
	const runs = (await tx.doc(Runs)).items;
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

export async function hasActiveSendInChat(tx: Tx, chatGuid: string): Promise<boolean> {
	const sends = await tx.doc(DirectSends);
	for (const request of sends.requests) {
		if (request.chatGuid !== chatGuid) continue;
		if (request.textStatus === "sending" || request.fileStatus === "sending") return true;
	}
	for (const target of await deliveryTargets(tx)) {
		if (target.chatGuid !== chatGuid) continue;
		const deliveries = await tx.doc(Deliveries, target.conversationId);
		if (Object.values(deliveries.answers).includes("sending")) return true;
	}
	return false;
}

export async function hasEarlierPendingInChat(
	tx: Tx,
	chatGuid: string,
	beforeSeq?: number,
): Promise<boolean> {
	const sends = await tx.doc(DirectSends);
	for (const pending of Object.values(sends.pending ?? {})) {
		if (pending.chatGuid !== chatGuid) continue;
		if (beforeSeq === undefined || pending.seq < beforeSeq) return true;
	}
	for (const target of await deliveryTargets(tx)) {
		if (target.chatGuid !== chatGuid) continue;
		const deliveries = await tx.doc(Deliveries, target.conversationId);
		for (const [answerId, status] of Object.entries(deliveries.answers)) {
			if (status !== "sending" && status !== "retrying") continue;
			const seq = deliveries.retries?.[answerId]?.seq ?? 0;
			if (beforeSeq === undefined || seq < beforeSeq) return true;
		}
	}
	return false;
}

export async function hasQueuedRetriesInChat(
	harness: Harness,
	chatGuid: string,
	context: Context,
): Promise<boolean> {
	const sends = await harness.snapshot(DirectSends, context);
	for (const pending of Object.values(sends?.pending ?? {})) {
		if (pending.chatGuid === chatGuid) return true;
	}
	const chats = (await harness.snapshot(Chats, context))?.items ?? [];
	const runs = (await harness.snapshot(Runs, context))?.items ?? [];
	for (const item of [...chats, ...runs]) {
		if (item.chatGuid !== chatGuid) continue;
		const deliveries = await harness.snapshot(Deliveries, item.conversationId, context);
		if (Object.values(deliveries?.answers ?? {}).some((status) => status === "retrying")) return true;
	}
	return false;
}

export async function buildVerificationContext(
	tx: Tx,
	chatGuid: string,
	attempt: ActiveAttempt,
	targetMatch: { normText?: string; fileName?: string },
	excludeKey: string,
): Promise<SendVerificationContext> {
	const claimedRowIds = new Set<number>();
	const claimedAttachmentIds = new Set<number>();
	let reservedUnclaimedCount = 0;

	const sends = await tx.doc(DirectSends);
	const directMatchedByKey = new Map<string, MatchedSendRow>();
	for (const entry of sends.matched ?? []) {
		if (entry.chatGuid !== chatGuid) continue;
		if (entry.rowId !== undefined) claimedRowIds.add(entry.rowId);
		if (entry.attachmentId !== undefined) claimedAttachmentIds.add(entry.attachmentId);
		directMatchedByKey.set(entry.key, entry);
	}
	for (const request of sends.requests) {
		if (request.chatGuid !== chatGuid) continue;
		if (targetMatch.normText !== undefined && request.textStatus === "sent" && request.text) {
			const matchKey = `direct:text:${directKey(request.chatGuid, request.requestId)}`;
			if (matchKey !== excludeKey && normalizeOutgoingText(request.text) === targetMatch.normText) {
				const recorded = directMatchedByKey.get(matchKey);
				if (
					!recorded ||
					(recorded.rowId === undefined &&
						(recorded.baselineRowId === undefined ||
							attempt.baselineRowId === undefined ||
							recorded.baselineRowId >= attempt.baselineRowId ||
							recorded.at >= attempt.startedAt - 60_000))
				) {
					reservedUnclaimedCount++;
				}
			}
		}
		if (targetMatch.fileName !== undefined && request.fileStatus === "sent" && request.filePath) {
			const matchKey = `direct:file:${directKey(request.chatGuid, request.requestId)}`;
			if (matchKey !== excludeKey && basename(request.filePath) === targetMatch.fileName) {
				const recorded = directMatchedByKey.get(matchKey);
				if (
					!recorded ||
					(recorded.attachmentId === undefined &&
						(recorded.baselineRowId === undefined ||
							attempt.baselineRowId === undefined ||
							recorded.baselineRowId >= attempt.baselineRowId ||
							recorded.at >= attempt.startedAt - 60_000))
				) {
					reservedUnclaimedCount++;
				}
			}
		}
	}

	for (const target of await deliveryTargets(tx)) {
		if (target.chatGuid !== chatGuid) continue;
		const deliveries = await tx.doc(Deliveries, target.conversationId);
		for (const [answerId, status] of Object.entries(deliveries.answers)) {
			const recorded = deliveries.matched?.[answerId];
			if (recorded?.rowId !== undefined) claimedRowIds.add(recorded.rowId);
			if (recorded?.attachmentId !== undefined) claimedAttachmentIds.add(recorded.attachmentId);
			if (targetMatch.normText === undefined || status !== "sent") continue;
			const matchKey = `reply:${target.conversationId}:${answerId}`;
			if (matchKey === excludeKey) continue;
			if (
				recorded &&
				recorded.normText === targetMatch.normText &&
				recorded.rowId === undefined &&
				(recorded.baselineRowId === undefined ||
					attempt.baselineRowId === undefined ||
					recorded.baselineRowId >= attempt.baselineRowId ||
					recorded.at >= attempt.startedAt - 60_000)
			) {
				reservedUnclaimedCount++;
			}
		}
	}

	return { claimedRowIds, claimedAttachmentIds, reservedUnclaimedCount };
}

export function verifyAttemptWithContext(
	inspector: DeliveryInspector,
	target:
		| { kind: "text"; chatGuid: string; text: string }
		| { kind: "file"; chatGuid: string; filePath: string },
	attempt: ActiveAttempt,
	context: SendVerificationContext,
): VerifyOutcome {
	if (attempt.baselineRowId === undefined) return { outcome: "ambiguous", reason: "missing_baseline" };
	if (target.kind === "text") {
		return inspector.verifyText({
			chatGuid: target.chatGuid,
			text: target.text,
			baselineRowId: attempt.baselineRowId,
			richMarkdown: attempt.richText?.enabled ? attempt.richText.markdown : undefined,
			claimedRowIds: context.claimedRowIds,
			reservedUnclaimedCount: context.reservedUnclaimedCount,
		});
	}
	return inspector.verifyAttachment({
		chatGuid: target.chatGuid,
		filePath: target.filePath,
		baselineRowId: attempt.baselineRowId,
		baselineAttachmentId: attempt.baselineAttachmentId,
		stagedName: attempt.stagedName,
		claimedRowIds: context.claimedRowIds,
		claimedAttachmentIds: context.claimedAttachmentIds,
		reservedUnclaimedCount: context.reservedUnclaimedCount,
	});
}

export function recordDirectMatched(
	sends: { matched?: (MatchedSendRow & { chatGuid: string; key: string })[] },
	entry: MatchedSendRow & { chatGuid: string; key: string },
) {
	sends.matched ??= [];
	const existing = sends.matched.findIndex((item) => item.key === entry.key);
	if (existing >= 0) sends.matched[existing] = entry;
	else sends.matched.push(entry);
	if (sends.matched.length > 256) sends.matched.splice(0, sends.matched.length - 256);
}

export function evaluateAttemptFailure(input: {
	error: unknown;
	now: number;
	attempts: number;
	maxAttempts?: number;
	ephemeral?: boolean;
	activeAttempt: ActiveAttempt;
	inspector?: DeliveryInspector;
	verify?: () => VerifyOutcome;
}): {
	status: DeliveryStatus;
	retry?: Omit<DirectPendingPart, "activeAttempt"> & { activeAttempt?: ActiveAttempt };
	matched?: { rowId: number; attachmentId?: number };
	warning?: string;
	hostWidePreSend: boolean;
} {
	const classified = classifySendError(input.error);
	if (input.ephemeral || classified.kind === "permanent") {
		return {
			status: "unknown",
			warning: classified.message,
			hostWidePreSend: false,
		};
	}

	if (classified.kind === "pre_send") {
		if (input.verify && input.activeAttempt.baselineRowId !== undefined) {
			const verified = input.verify();
			if (verified.outcome === "sent") {
				return {
					status: "sent",
					matched: { rowId: verified.matchedRowId, attachmentId: verified.matchedAttachmentId },
					hostWidePreSend: false,
				};
			}
		}
		const maxAttempts = classified.maxAttempts ?? input.maxAttempts;
		if (maxAttempts !== undefined && input.attempts >= maxAttempts) {
			return {
				status: "unknown",
				warning: classified.message,
				hostWidePreSend: false,
			};
		}
		return {
			status: "retrying",
			retry: {
				attempts: input.attempts,
				...(maxAttempts !== undefined ? { maxAttempts } : {}),
				nextAttemptAt: input.now + retryDelayMs(input.attempts),
				lastError: classified.message,
			},
			warning: classified.message,
			hostWidePreSend: maxAttempts === undefined,
		};
	}

	// Uncertain failure: verify against chat.db before retrying or failing closed to unknown.
	if (
		!input.inspector ||
		!input.verify ||
		input.activeAttempt.baselineRowId === undefined ||
		input.activeAttempt.richText?.enabled
	) {
		return {
			status: "unknown",
			warning: classified.message,
			hostWidePreSend: false,
		};
	}

	const verified = input.verify();
	if (verified.outcome === "sent") {
		return {
			status: "sent",
			matched: { rowId: verified.matchedRowId, attachmentId: verified.matchedAttachmentId },
			hostWidePreSend: false,
		};
	}
	if (verified.outcome === "ambiguous") {
		return {
			status: "unknown",
			warning: `${classified.message} (${verified.reason})`,
			hostWidePreSend: false,
		};
	}
	return {
		status: "retrying",
		retry: {
			attempts: input.attempts,
			...(input.maxAttempts !== undefined ? { maxAttempts: input.maxAttempts } : {}),
			nextAttemptAt: input.now + 2_000,
			lastError: classified.message,
			activeAttempt: {
				...input.activeAttempt,
				...(classified.stagedName ? { stagedName: classified.stagedName } : {}),
				uncertainError: classified.message,
			},
		},
		warning: classified.message,
		hostWidePreSend: false,
	};
}

export type RichTextResolver = (settings: Settings, chatGuid: string) => Settings["richText"] | undefined;
