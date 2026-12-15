import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
	type ConversationId,
	type Cursor,
	type Harness,
	UsageDoc,
	type UsageState,
} from "@earendil-works/pi-durable";
import { type DirectSendReceipt, DirectSends } from "../agent/direct-send.ts";
import { EXECUTION_KIND, RunRequests, Schedules } from "../agent/scheduling.ts";

function scheduledDeliveryStatus(receipt: DirectSendReceipt): string | undefined {
	const statuses = [receipt.textStatus, receipt.fileStatus].filter(
		(status): status is NonNullable<typeof status> => status !== null,
	);
	if (statuses.includes("sending")) return "sending";
	if (statuses.includes("unknown")) return "unknown";
	if (statuses.includes("retrying")) return "retrying";
	if (statuses.includes("not_attempted")) return "not_attempted";
	if (statuses.includes("sent")) return "sent";
	return undefined;
}

function sumUsageTokens(usage: Readonly<UsageState>): number {
	let total = 0;
	for (const bucket of [usage.models, usage.tools]) {
		for (const item of Object.values(bucket)) {
			total += item.totalTokens || item.input + item.output + item.cacheRead + item.cacheWrite;
		}
	}
	return total;
}

type ScheduleIndex = {
	ownerOf: Map<ConversationId, ConversationId | undefined>;
	tokens: Map<ConversationId, number>;
	revisions: Map<ConversationId, number>;
	seeded?: Promise<void>;
};

const indexes = new WeakMap<Harness, ScheduleIndex>();

function scheduleIndex(harness: Harness): ScheduleIndex {
	const existing = indexes.get(harness);
	if (existing) return existing;
	const index: ScheduleIndex = {
		ownerOf: new Map(),
		tokens: new Map(),
		revisions: new Map(),
	};
	harness.observeCommits({
		advance(publication) {
			for (const change of publication.changes) {
				if (change.type === "conversation") {
					index.ownerOf.set(change.value.id, change.value.owner?.conversationId);
				} else if (
					change.type === "document" &&
					change.record.kind === UsageDoc.definition.kind &&
					change.conversationId !== undefined
				) {
					index.revisions.set(change.conversationId, (index.revisions.get(change.conversationId) ?? 0) + 1);
					if (change.kind === "change")
						index.tokens.set(change.conversationId, sumUsageTokens(change.value as UsageState));
					else index.tokens.delete(change.conversationId);
				} else if (change.type === "document.copy" && change.record.kind === UsageDoc.definition.kind) {
					index.revisions.set(change.conversationId, (index.revisions.get(change.conversationId) ?? 0) + 1);
					index.tokens.delete(change.conversationId);
				}
			}
		},
		end() {
			index.ownerOf.clear();
			index.tokens.clear();
			index.revisions.clear();
		},
	});
	indexes.set(harness, index);
	return index;
}

/** Native occurrence tasks are the execution history; this view keeps no parallel log. */
export async function readSchedules(harness: Harness) {
	const index = scheduleIndex(harness);
	index.seeded ??= harness
		.commit(async (tx) => {
			let cursor: Cursor | undefined;
			do {
				const page = await tx.scanConversations({}, 500, cursor);
				for (const conversation of page.items)
					index.ownerOf.set(conversation.id, conversation.owner?.conversationId);
				cursor = page.next;
			} while (cursor);
		}, BACKGROUND_CONTEXT)
		.catch((error) => {
			index.seeded = undefined;
			throw error;
		});
	const [, schedules, requests, sends] = await Promise.all([
		index.seeded,
		harness.snapshot(Schedules, BACKGROUND_CONTEXT),
		harness.snapshot(RunRequests, BACKGROUND_CONTEXT),
		harness.snapshot(DirectSends, BACKGROUND_CONTEXT),
	]);
	const items = schedules?.items ?? [];
	const requestItems = (requests?.items ?? []).filter((item) => item.enabled);
	const receipts = new Map(
		(sends?.requests ?? []).flatMap((item) => {
			const status = scheduledDeliveryStatus(item);
			return status ? [[item.requestId, status] as const] : [];
		}),
	);
	const jobs = await harness.commit(async (tx) => {
		const rows = [];
		for (const schedule of items) {
			const task = await tx.task(schedule.taskId);
			const checkpoint = task?.state.checkpoint;
			const state =
				checkpoint && typeof checkpoint === "object" && !Array.isArray(checkpoint) ? checkpoint : undefined;
			const pendingRequests = [];
			for (const request of requestItems) {
				if (request.jobId !== schedule.id) continue;
				const requestTask = await tx.task(request.taskId);
				if (requestTask && requestTask.state.status !== "terminal")
					pendingRequests.push({ id: request.id, at: request.at });
			}
			pendingRequests.sort((a, b) => a.at - b.at);
			// Occurrence IDs grow with admission time; the newest ten are the history shown.
			const executions = await tx.scanTasks(
				{ conversationId: schedule.conversationId, kind: EXECUTION_KIND, order: "descending" },
				10,
			);
			const runs = executions.items.map((run) => {
				const outcome = run.state.outcome;
				const result =
					outcome?.status === "completed" &&
					outcome.result &&
					typeof outcome.result === "object" &&
					!Array.isArray(outcome.result)
						? outcome.result
						: undefined;
				const textStatus = typeof result?.requestId === "string" ? receipts.get(result.requestId) : undefined;
				return {
					id: run.id,
					input: run.input,
					status: outcome?.status ?? run.state.status,
					result,
					error:
						outcome?.status === "failed" || outcome?.status === "faulted" ? outcome.error.message : undefined,
					delivery: textStatus ?? (result?.requestId ? "queued" : undefined),
				};
			});
			rows.push({
				id: schedule.id,
				name: schedule.name,
				...(schedule.group ? { group: schedule.group } : {}),
				...(schedule.description ? { description: schedule.description } : {}),
				kind: schedule.kind,
				time: schedule.time,
				intervalMs: schedule.intervalMs,
				timezone: schedule.timezone,
				chatGuid: schedule.chatGuid,
				extension: schedule.extension,
				execution: schedule.execution,
				conversationId: schedule.conversationId,
				taskId: schedule.taskId,
				status: task?.state.outcome?.status ?? task?.state.status ?? "missing",
				phase: state?.phase,
				nextAt: state?.phase === "sleep" ? state.at : undefined,
				...(pendingRequests.length ? { requests: pendingRequests } : {}),
				tokens: 0,
				runs,
			});
		}
		return rows;
	}, BACKGROUND_CONTEXT);
	const roots = new Set(items.map((schedule) => schedule.conversationId));
	const conversationsByRoot = new Map<ConversationId, ConversationId[]>(
		items.map((schedule) => [schedule.conversationId, [schedule.conversationId]]),
	);
	if (roots.size > 0) {
		for (const [id, parent] of index.ownerOf) {
			if (parent === undefined || roots.has(id)) continue;
			const seen = new Set<ConversationId>([id]);
			let current: ConversationId | undefined = parent;
			while (current !== undefined && !seen.has(current)) {
				if (roots.has(current)) {
					conversationsByRoot.get(current)?.push(id);
					break;
				}
				seen.add(current);
				current = index.ownerOf.get(current);
			}
		}
	}
	for (const job of jobs) {
		let tokens = 0;
		for (const id of conversationsByRoot.get(job.conversationId) ?? [job.conversationId]) {
			let count = index.tokens.get(id);
			if (count === undefined) {
				const before = index.revisions.get(id) ?? 0;
				const state = await harness.snapshot(UsageDoc, id, BACKGROUND_CONTEXT);
				const loaded = state ? sumUsageTokens(state) : 0;
				if ((index.revisions.get(id) ?? 0) === before) {
					index.tokens.set(id, loaded);
					count = loaded;
				} else {
					count = index.tokens.get(id) ?? loaded;
				}
			}
			tokens += count;
		}
		job.tokens = tokens;
	}
	jobs.sort((a, b) => b.tokens - a.tokens);
	return {
		jobs,
		recent: jobs
			.flatMap((job) => job.runs.map((run) => ({ ...run, jobId: job.id, name: job.name })))
			.sort((a, b) => b.id - a.id)
			.slice(0, 10),
	};
}
