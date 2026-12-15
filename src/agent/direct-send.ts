import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { defineDoc, type Harness, type TaskId } from "@earendil-works/pi-durable";
import { classifySendError, type MessageSender } from "../transport/send.ts";
import type { DeliveryStatus } from "./replies.ts";

export type DirectSendInput = { chatGuid: string; requestId: string; text?: string; filePath?: string };
export type DirectSendReceipt = {
	chatGuid: string;
	requestId: string;
	text: string | null;
	filePath: string | null;
	textStatus: DeliveryStatus | "not_attempted" | null;
	fileStatus: DeliveryStatus | "not_attempted" | null;
};
export type DirectSendOptions = { ephemeral?: boolean; respectAllowlist?: boolean; recordInChat?: boolean };

export const DirectSends = defineDoc<{
	requests: DirectSendReceipt[];
	/** Only the last native task ID per chat, for ordering concurrent admissions. */
	tails?: Record<string, TaskId>;
	nextRetryAt?: number;
	cooldownUntil?: number;
}>({
	kind: "imessage.direct-sends",
	version: 1,
	scope: "session",
	initial: () => ({ requests: [] }),
	checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 128,
});

export function directReceipt(requests: DirectSendReceipt[], input: DirectSendInput) {
	const { chatGuid, requestId } = input;
	const text = input.text || null;
	const filePath = input.filePath || null;
	if (!chatGuid.trim() || !requestId.trim() || (!text && !filePath))
		throw new Error("Chat GUID, request ID and text or file path are required");
	const existing = requests.find((send) => send.chatGuid === chatGuid && send.requestId === requestId);
	if (existing) {
		if (existing.text !== text || existing.filePath !== filePath)
			throw new Error("Send request ID was already used with different content");
		return { existing: true, receipt: existing };
	}
	const receipt: DirectSendReceipt = {
		chatGuid,
		requestId,
		text,
		filePath,
		textStatus: text ? "retrying" : null,
		fileStatus: filePath ? (text ? "not_attempted" : "retrying") : null,
	};
	requests.push(receipt);
	return { existing: false, receipt: requests[requests.length - 1] };
}

/** Transient notices have no task. Skip them while formal deliveries are pending. */
export async function sendNotice(harness: Harness, input: DirectSendInput, sender: MessageSender) {
	const { chatGuid, requestId, text } = input;
	if (!text || input.filePath) throw new Error("Notices require text only");
	const accepted = await harness.commit(async (tx) => {
		const sends = await tx.doc(DirectSends);
		const { existing, receipt } = directReceipt(sends.requests, input);
		if (existing) return { ...receipt };
		if (sends.tails?.[`chat:${chatGuid}`] || (sends.cooldownUntil ?? 0) > Date.now()) {
			receipt.textStatus = "not_attempted";
			return { ...receipt };
		}
		receipt.textStatus = "sending";
	}, BACKGROUND_CONTEXT);
	if (accepted) return accepted;
	let status: DeliveryStatus | "not_attempted" = "sent";
	try {
		await sender.sendMessage(chatGuid, text);
	} catch (error) {
		status = classifySendError(error).kind === "pre_send" ? "not_attempted" : "unknown";
	}
	return harness.commit(async (tx) => {
		const { receipt } = directReceipt((await tx.doc(DirectSends)).requests, { chatGuid, requestId, text });
		receipt.textStatus = status;
		return { ...receipt };
	}, BACKGROUND_CONTEXT);
}
