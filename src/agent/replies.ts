import { defineDoc, type EntryId } from "@earendil-works/pi-durable";

export type DeliveryStatus = "sending" | "retrying" | "sent" | "unknown";
export type DraftDisposition =
	| { status: "held"; reason: "newer_input" }
	| { status: "superseded"; replacement: EntryId }
	| { status: "cancelled" };

export const RETRY_BACKOFF_MS = [5_000, 15_000, 30_000, 60_000, 120_000, 300_000] as const;
export const RETRY_PACE_MS = 1_000;
export const MAX_RETRY_AGE_MS = 72 * 3_600_000;

export function retryDelayMs(attempts: number): number {
	return RETRY_BACKOFF_MS[Math.min(Math.max(0, attempts - 1), RETRY_BACKOFF_MS.length - 1)];
}

export const Deliveries = defineDoc<{
	answers: Record<string, DeliveryStatus>;
	drafts?: Record<string, DraftDisposition>;
	/** Every final answer up to this entry has a receipt or a draft disposition. */
	scanned?: EntryId;
}>({
	kind: "imessage.deliveries",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ answers: {} }),
	checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 64,
});
