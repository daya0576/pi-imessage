import { basename } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { defineDoc, type Harness } from "@earendil-works/pi-durable";
import { type DeliveryInspector, type MessageSender, normalizeOutgoingText } from "../transport/send.ts";
import {
	buildVerificationContext,
	directKey,
	evaluateAttemptFailure,
	hasEarlierPendingInChat,
	isReceiptTerminal,
	nextDirectSeq,
	recordDirectMatched,
	verifyAttemptWithContext,
} from "./delivery-recovery.ts";
import type { ActiveAttempt, DeliveryStatus, MatchedSendRow } from "./replies.ts";

export type DirectSendInput = { chatGuid: string; requestId: string; text?: string; filePath?: string };
export type DirectSendReceipt = {
	chatGuid: string;
	requestId: string;
	text: string | null;
	filePath: string | null;
	textStatus: DeliveryStatus | "not_attempted" | null;
	fileStatus: DeliveryStatus | "not_attempted" | null;
};

export type DirectPendingPart = {
	attempts: number;
	maxAttempts?: number;
	nextAttemptAt: number;
	lastError?: string;
	activeAttempt?: ActiveAttempt;
};

export type DirectPendingRecord = {
	chatGuid: string;
	requestId: string;
	claimedAt: number;
	seq: number;
	respectAllowlist?: boolean;
	recordInChat?: boolean;
	text?: DirectPendingPart;
	file?: DirectPendingPart;
};

export type DirectSendOptions = {
	ephemeral?: boolean;
	respectAllowlist?: boolean;
	recordInChat?: boolean;
	inspector?: DeliveryInspector;
	cooldownUntil?: number;
	onHostWidePreSend?: () => void;
};

/** Durable direct-send receipts plus evidence-based pending retry state. */
export const DirectSends = defineDoc<{
	requests: DirectSendReceipt[];
	pending?: Record<string, DirectPendingRecord>;
	matched?: (MatchedSendRow & { chatGuid: string; key: string })[];
	seq?: number;
}>({
	kind: "imessage.direct-sends",
	version: 1,
	scope: "session",
	initial: () => ({ requests: [] }),
	checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 128,
});

export async function deliverDirect(
	harness: Harness,
	input: DirectSendInput,
	sender: MessageSender,
	options: DirectSendOptions = {},
) {
	const { chatGuid, requestId } = input;
	const text = input.text || null;
	const filePath = input.filePath || null;
	if (!chatGuid.trim() || !requestId.trim() || (!text && !filePath))
		throw new Error("Chat GUID, request ID and text or file path are required");

	const key = directKey(chatGuid, requestId);
	const preBaseline = !options.ephemeral ? options.inspector?.baseline() : undefined;
	const now = Date.now();
	const accepted = await harness.commit(async (tx) => {
		const sends = await tx.doc(DirectSends);
		const existing = sends.requests.find(
			(send) => send.chatGuid === chatGuid && send.requestId === requestId,
		);
		if (existing) {
			if (existing.text !== text || existing.filePath !== filePath)
				throw new Error("Send request ID was already used with different content");
			return { claimed: false, queued: false, receipt: { ...existing } };
		}
		const deferToQueue =
			!options.ephemeral &&
			((options.cooldownUntil !== undefined && now < options.cooldownUntil) ||
				(await hasEarlierPendingInChat(tx, chatGuid)));
		const receipt: DirectSendReceipt = {
			chatGuid,
			requestId,
			text,
			filePath,
			textStatus: text ? (deferToQueue ? "retrying" : "not_attempted") : null,
			fileStatus: filePath ? (deferToQueue && !text ? "retrying" : "not_attempted") : null,
		};
		sends.requests.push(receipt);
		if (deferToQueue) {
			const seq = nextDirectSeq(sends);
			sends.pending ??= {};
			sends.pending[key] = {
				chatGuid,
				requestId,
				claimedAt: now,
				seq,
				...(options.respectAllowlist ? { respectAllowlist: true } : {}),
				...(options.recordInChat !== undefined ? { recordInChat: options.recordInChat } : {}),
				...(text
					? { text: { attempts: 0, nextAttemptAt: options.cooldownUntil ?? now } }
					: { file: { attempts: 0, nextAttemptAt: options.cooldownUntil ?? now } }),
			};
		}
		return { claimed: true, queued: deferToQueue, receipt: { ...receipt } };
	}, BACKGROUND_CONTEXT);
	if (!accepted.claimed || accepted.queued) return accepted.receipt;

	let receipt = accepted.receipt;

	async function attemptPart(
		part: "textStatus" | "fileStatus",
		content: { kind: "text"; text: string } | { kind: "file"; filePath: string },
		send: () => Promise<void>,
	): Promise<DeliveryStatus> {
		const partName = part === "textStatus" ? "text" : "file";
		const attemptStart = Date.now();
		const baseline = !options.ephemeral ? (options.inspector?.baseline() ?? preBaseline) : undefined;
		const activeAttempt: ActiveAttempt = {
			startedAt: attemptStart,
			...(baseline !== undefined
				? { baselineRowId: baseline.messageRowId, baselineAttachmentId: baseline.attachmentRowId }
				: {}),
		};
		const matchTarget =
			content.kind === "text"
				? { normText: normalizeOutgoingText(content.text) }
				: { fileName: basename(content.filePath) };
		const matchKey = `direct:${partName}:${key}`;

		const verificationContext = await harness.commit(async (tx) => {
			const sends = await tx.doc(DirectSends);
			const record = sends.requests.find(
				(item) => item.chatGuid === chatGuid && item.requestId === requestId,
			);
			if (!record) throw new Error("Direct send receipt is missing");
			record[part] = "sending";
			if (!options.ephemeral) {
				sends.pending ??= {};
				let pending = sends.pending[key];
				if (!pending) {
					pending = {
						chatGuid,
						requestId,
						claimedAt: now,
						seq: nextDirectSeq(sends),
						...(options.respectAllowlist ? { respectAllowlist: true } : {}),
						...(options.recordInChat !== undefined ? { recordInChat: options.recordInChat } : {}),
					};
					sends.pending[key] = pending;
				}
				pending[partName] = {
					attempts: (pending[partName]?.attempts ?? 0) + 1,
					...(pending[partName]?.maxAttempts !== undefined
						? { maxAttempts: pending[partName]?.maxAttempts }
						: {}),
					nextAttemptAt: attemptStart,
					activeAttempt,
				};
			}
			receipt = { ...record };
			return options.inspector && baseline !== undefined
				? buildVerificationContext(tx, chatGuid, activeAttempt, matchTarget, matchKey)
				: undefined;
		}, BACKGROUND_CONTEXT);

		try {
			await send();
		} catch (error) {
			const inspector = options.inspector;
			const failure = evaluateAttemptFailure({
				error,
				now: Date.now(),
				attempts: 1,
				ephemeral: options.ephemeral,
				activeAttempt,
				inspector,
				verify:
					inspector && verificationContext
						? () =>
								verifyAttemptWithContext(
									inspector,
									content.kind === "text"
										? { kind: "text", chatGuid, text: content.text }
										: { kind: "file", chatGuid, filePath: content.filePath },
									activeAttempt,
									verificationContext,
								)
						: undefined,
			});
			if (failure.hostWidePreSend) options.onHostWidePreSend?.();

			receipt = await harness.commit(async (tx) => {
				const sends = await tx.doc(DirectSends);
				const record = sends.requests.find(
					(item) => item.chatGuid === chatGuid && item.requestId === requestId,
				);
				if (!record) throw new Error("Direct send receipt is missing");
				record[part] = failure.status;
				if (failure.status === "sent") {
					recordDirectMatched(sends, {
						chatGuid,
						key: matchKey,
						...(activeAttempt.baselineRowId !== undefined
							? { baselineRowId: activeAttempt.baselineRowId }
							: {}),
						...(failure.matched?.rowId !== undefined ? { rowId: failure.matched.rowId } : {}),
						...(failure.matched?.attachmentId !== undefined
							? { attachmentId: failure.matched.attachmentId }
							: {}),
						...matchTarget,
						at: attemptStart,
					});
					if (sends.pending?.[key]) {
						delete sends.pending[key][partName];
						if (!sends.pending[key].text && !sends.pending[key].file) delete sends.pending[key];
					}
				} else if (failure.status === "retrying" && failure.retry && sends.pending?.[key]) {
					sends.pending[key][partName] = failure.retry;
				} else if (sends.pending?.[key]) {
					delete sends.pending[key][partName];
					if (!sends.pending[key].text && !sends.pending[key].file) delete sends.pending[key];
				}
				return { ...record };
			}, BACKGROUND_CONTEXT);

			if (failure.status === "unknown") {
				console.warn("Direct delivery unknown", chatGuid, requestId, part, failure.warning ?? "");
			} else if (failure.status === "retrying") {
				console.warn("Direct delivery queued for retry", chatGuid, requestId, part, failure.warning ?? "");
			}
			return failure.status;
		}

		const verified =
			options.inspector && verificationContext
				? verifyAttemptWithContext(
						options.inspector,
						content.kind === "text"
							? { kind: "text", chatGuid, text: content.text }
							: { kind: "file", chatGuid, filePath: content.filePath },
						activeAttempt,
						verificationContext,
					)
				: undefined;
		receipt = await harness.commit(async (tx) => {
			const sends = await tx.doc(DirectSends);
			const record = sends.requests.find(
				(item) => item.chatGuid === chatGuid && item.requestId === requestId,
			);
			if (!record) throw new Error("Direct send receipt is missing");
			record[part] = "sent";
			if (!options.ephemeral) {
				recordDirectMatched(sends, {
					chatGuid,
					key: matchKey,
					...(activeAttempt.baselineRowId !== undefined
						? { baselineRowId: activeAttempt.baselineRowId }
						: {}),
					...(verified?.outcome === "sent"
						? {
								rowId: verified.matchedRowId,
								...(verified.matchedAttachmentId !== undefined
									? { attachmentId: verified.matchedAttachmentId }
									: {}),
							}
						: {}),
					...matchTarget,
					at: attemptStart,
				});
			}
			if (sends.pending?.[key]) {
				delete sends.pending[key][partName];
				if (!sends.pending[key].text && !sends.pending[key].file) delete sends.pending[key];
			}
			return { ...record };
		}, BACKGROUND_CONTEXT);
		return "sent";
	}

	// Explicit sends are plain text, independent of automatic reply settings.
	if (text) {
		const textStatus = await attemptPart("textStatus", { kind: "text", text }, () =>
			sender.sendMessage(chatGuid, text),
		);
		if (textStatus !== "sent") {
			if (textStatus === "retrying" && filePath) {
				// File stays not_attempted while text is queued; cleared once text settles.
				return receipt;
			}
			return receipt;
		}
	}
	if (filePath) {
		await attemptPart("fileStatus", { kind: "file", filePath }, () =>
			sender.sendAttachment(chatGuid, filePath),
		);
	}
	return receipt;
}

export { isReceiptTerminal };
