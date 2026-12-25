import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import {
	type ConversationId,
	type Cursor,
	configure,
	defineDoc,
	defineExtension,
	defineTask,
	type Harness,
	type Task,
	type TaskId,
	type Tx,
} from "@earendil-works/pi-durable";
import { ScheduledOutbox, validateSchedules, type WorkspaceExtension } from "../extensions/schedules.ts";
import type { AgentDefaults } from "./chats.ts";
import type { DirectSendInput, DirectSendReceipt } from "./direct-send.ts";
import { dailyTime, localDate, nextDaily } from "./time.ts";

export { ScheduledOutbox };

const SIX_HOURS = 6 * 3600000;
export const EXECUTION_KIND = "imessage.scheduled-execution";

type Schedule = {
	id: string;
	name: string;
	group?: string;
	description?: string;
	kind: string;
	intervalMs?: number;
	time?: string;
	timezone?: string;
	chatGuid?: string;
	extension?: string;
	execution?: string;
	input?: JsonValue;
	conversationId: ConversationId;
	taskId: TaskId;
	manualRuns?: Record<string, TaskId<ExecutionResult>>;
};
export const Schedules = defineDoc<{ items: Schedule[] }>({
	kind: "imessage.schedules",
	version: 1,
	scope: "session",
	initial: () => ({ items: [] }),
	checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 32,
});

export const RunRequests = defineDoc<{
	items: {
		id: string;
		jobId: string;
		requestedAt: "now" | number;
		at: number;
		taskId: TaskId;
		enabled: boolean;
	}[];
}>({
	kind: "imessage.schedule-requests",
	version: 1,
	scope: "session",
	initial: () => ({ items: [] }),
	checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 32,
});

function nextAt(schedule: Schedule, previous: number, now: number) {
	if (schedule.time !== undefined) return nextDaily(schedule.time, now);
	const interval = schedule.intervalMs ?? SIX_HOURS;
	return previous + (Math.max(0, Math.floor((now - previous) / interval)) + 1) * interval;
}

type ExecutionInput = {
	jobId: string;
	dueAt: number;
	startedAt: number;
	date: string;
	requestId?: string;
};
type ExecutionResult = { summary: string; requestId?: string; finishedAt: number };
type ExecutionState = { phase: "start" } | { phase: "execute"; execution: TaskId<ExecutionResult> };
type ScheduleState =
	| { phase: "sleep"; at: number }
	| { phase: "advance"; at: number; execution: TaskId<ExecutionResult> }
	| { phase: "retry"; at: number; execution: TaskId<ExecutionResult> };

/** Durable owns cadence and execution receipts; extensions own business tasks and documents. */
export function schedulingExtension(harness: Harness, defaults: AgentDefaults) {
	let admissionReady = true;
	const Execution = defineTask<ExecutionInput, ExecutionState, ExecutionResult>({
		name: EXECUTION_KIND,
		version: 2,
		initial: () => ({ phase: "start" }),
		phases: {
			async start(task, runtime, context) {
				const schedule = (await runtime.snapshot(Schedules, context))?.items.find(
					(item) => item.id === task.input.jobId,
				);
				if (!schedule) throw new Error("Scheduled job is missing");
				const definition = schedule.execution && runtime.registry.task(schedule.execution);
				if (!definition) throw new Error(`Missing scheduled task definition: ${schedule.execution}`);
				await runtime.commit(async (tx) => {
					const execution = await tx.createTask(
						definition as Task<JsonValue, { phase: string }, ExecutionResult, object>,
						{ ...task.input, config: schedule.input ?? null, chatGuid: schedule.chatGuid ?? null },
						{ ownership: { kind: "task", taskId: task.id } },
					);
					return {
						status: "waiting",
						checkpoint: { phase: "execute", execution },
						on: [execution],
						policy: "allSettled",
					};
				}, context);
			},
			async execute(task, runtime, context) {
				const receipt = await runtime.waitForTask(task.state.checkpoint.execution, context);
				await runtime.commit(() => ({ status: "terminal", outcome: receipt.state.outcome }), context);
			},
		},
		async abort(_task, runtime, context) {
			await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context);
		},
	});
	const Scheduler = defineTask<{ jobId: string; firstAt: number; requestId?: string }, ScheduleState, null>({
		name: "imessage.schedule",
		version: 2,
		migrate(input, checkpoint) {
			return { input: input as { jobId: string; firstAt: number }, checkpoint: checkpoint as ScheduleState };
		},
		initial: (input) => ({ phase: "sleep", at: input.firstAt }),
		phases: {
			async sleep(task, runtime, context) {
				const { at } = task.state.checkpoint;
				// A sleeping task resumes this phase at the same checkpoint once it is due.
				if (runtime.now() < at) return runtime.sleepUntil(at, task.state.checkpoint, context);
				// Due-now work must not start between the configuration commit and registry publication.
				if (!admissionReady) return runtime.sleepUntil(runtime.now() + 100, task.state.checkpoint, context);
				await runtime.commit(async (tx) => {
					const schedule = (await tx.doc(Schedules)).items.find((item) => item.id === task.input.jobId);
					// A removed framework job ends its timer instead of faulting.
					if (!schedule) return { status: "terminal", outcome: { status: "completed", result: null } };
					if (
						task.input.requestId &&
						!(await tx.doc(RunRequests)).items.find((item) => item.id === task.input.requestId)?.enabled
					)
						return { status: "terminal", outcome: { status: "completed", result: null } };
					const now = runtime.now();
					const beforeToday = schedule.time !== undefined && now < dailyTime(schedule.time, now);
					if (!task.input.requestId && beforeToday)
						return { status: "running", checkpoint: { phase: "sleep", at: nextAt(schedule, at, now) } };
					// All triggers of a job share its non-overlap boundary. Scan by status alone so
					// SQLite uses tasks_by_status instead of walking every historical run in the chat.
					for (const status of ["pending", "running", "waiting", "completing", "sleeping"] as const) {
						let cursor: Cursor | undefined;
						do {
							const page = await tx.scanTasks({ status }, 100, cursor);
							const existing = page.items.find(
								(item) => item.conversationId === schedule.conversationId && item.kind === EXECUTION_KIND,
							);
							if (existing)
								return {
									status: "waiting",
									checkpoint: {
										phase: task.input.requestId ? "retry" : "advance",
										at,
										execution: existing.id as TaskId<ExecutionResult>,
									},
									on: [existing.id],
									policy: "allSettled",
								};
							cursor = page.next;
						} while (cursor);
					}
					const execution = await tx.createTask(
						Execution,
						{
							jobId: schedule.id,
							dueAt: at,
							startedAt: now,
							date: localDate(now),
							...(task.input.requestId ? { requestId: task.input.requestId } : {}),
						},
						{ ownership: { kind: "task", taskId: task.id } },
					);
					return {
						status: "waiting",
						checkpoint: { phase: "advance", at, execution },
						on: [execution],
						policy: "allSettled",
					};
				}, context);
			},
			async retry(task, runtime, context) {
				await runtime.commit(
					() => ({ status: "running", checkpoint: { phase: "sleep", at: task.state.checkpoint.at } }),
					context,
				);
			},
			async advance(task, runtime, context) {
				if (task.input.requestId) {
					await runtime.commit(
						() => ({ status: "terminal", outcome: { status: "completed", result: null } }),
						context,
					);
					return;
				}
				await runtime.commit(async (tx) => {
					const schedule = (await tx.doc(Schedules)).items.find((item) => item.id === task.input.jobId);
					if (!schedule) return { status: "terminal", outcome: { status: "completed", result: null } };
					const execution = await tx.task(task.state.checkpoint.execution);
					const outcome = execution?.state.outcome;
					const result = outcome?.status === "completed" ? outcome.result : undefined;
					const finishedAt =
						result &&
						typeof result === "object" &&
						!Array.isArray(result) &&
						typeof result.finishedAt === "number"
							? result.finishedAt
							: runtime.now();
					return {
						status: "running",
						checkpoint: { phase: "sleep", at: nextAt(schedule, task.state.checkpoint.at, finishedAt) },
					};
				}, context);
			},
		},
		async abort(_task, runtime, context) {
			await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context);
		},
	});
	return {
		extension: defineExtension({ name: "scheduling", tasks: [Scheduler, Execution] }),
		/** May join a host reload commit. Existing task IDs and absolute deadlines are never reset. */
		async initialize(extensions: readonly WorkspaceExtension[], transaction?: Tx, publish?: () => void) {
			validateSchedules(extensions);
			const timezone = new Intl.DateTimeFormat().resolvedOptions().timeZone;
			// Undeclared schedules are permanently removed; sleeping timers are aborted after commit.
			const removed: TaskId[] = [];
			const initialize = async (tx: Tx) => {
				const state = await tx.doc(Schedules);
				const definitions: (Omit<Schedule, "conversationId" | "taskId"> & {
					initialize?: (tx: Tx, conversationId: ConversationId) => Promise<void>;
				})[] = [
					...extensions.flatMap((extension) =>
						(extension.schedules ?? []).map((schedule) => ({
							id: schedule.id,
							name: schedule.name,
							...(schedule.group?.trim() ? { group: schedule.group.trim() } : {}),
							...(schedule.description?.trim() ? { description: schedule.description.trim() } : {}),
							kind: schedule.kind ?? "custom",
							...(schedule.time !== undefined ? { time: schedule.time } : {}),
							...(schedule.intervalMs !== undefined ? { intervalMs: schedule.intervalMs } : {}),
							...(schedule.chatGuid !== undefined ? { chatGuid: schedule.chatGuid } : {}),
							...(schedule.input !== undefined ? { input: schedule.input } : {}),
							extension: extension.name,
							execution: schedule.task,
							timezone,
							initialize: schedule.initialize,
						})),
					),
				];
				for (const { initialize: initializeBusiness, ...definition } of definitions) {
					const found = state.items.find((item) => item.id === definition.id);
					if (found) {
						// Clear old cadence and legacy enabled flag when updating an existing schedule.
						delete (found as { enabled?: boolean }).enabled;
						delete found.group;
						delete found.description;
						delete found.time;
						delete found.intervalMs;
						delete found.input;
						delete found.chatGuid;
						Object.assign(found, definition);
						await initializeBusiness?.(tx, found.conversationId);
						continue;
					}
					const conversation = await tx.createConversation({ ownership: { kind: "ownerless" } });
					await configure(tx, conversation.id, { ...defaults, extensions: [], tools: [] });
					await initializeBusiness?.(tx, conversation.id);
					const firstAt =
						definition.time !== undefined
							? nextDaily(definition.time, Date.now())
							: Date.now() + (definition.intervalMs ?? SIX_HOURS);
					const taskId = await tx.createTask(
						Scheduler,
						{ jobId: definition.id, firstAt },
						{ conversationId: conversation.id, ownership: { kind: "conversation" }, background: true },
					);
					state.items.push({ ...definition, conversationId: conversation.id, taskId });
				}
				const ids = new Set(definitions.map((definition) => definition.id));
				for (const item of [...state.items]) {
					if (ids.has(item.id)) continue;
					state.items.splice(state.items.indexOf(item), 1);
					removed.push(item.taskId);
				}
				const requests = await tx.doc(RunRequests);
				for (const request of [...requests.items]) {
					if (ids.has(request.jobId)) continue;
					requests.items.splice(requests.items.indexOf(request), 1);
					removed.push(request.taskId);
				}
				for (const extension of extensions)
					for (const request of extension.runRequests ?? []) {
						const existing = requests.items.find((item) => item.id === request.id);
						if (existing) {
							if (existing.jobId !== request.scheduleId || existing.requestedAt !== request.at)
								throw new Error(`Run request ID already used with different configuration: ${request.id}`);
							existing.enabled = true;
							continue;
						}
						const schedule = state.items.find((item) => item.id === request.scheduleId);
						if (!schedule) throw new Error("Run request target is unavailable");
						if (schedule.manualRuns?.[request.id])
							throw new Error("Run request ID belongs to a historical operator run");
						const at = request.at === "now" ? Date.now() : request.at;
						const taskId = await tx.createTask(
							Scheduler,
							{ jobId: schedule.id, firstAt: at, requestId: request.id },
							{
								conversationId: schedule.conversationId,
								ownership: { kind: "conversation" },
								background: true,
							},
						);
						requests.items.push({
							id: request.id,
							jobId: schedule.id,
							requestedAt: request.at,
							at,
							taskId,
							enabled: true,
						});
					}
				const declaredRequests = new Set(
					extensions.flatMap((extension) => (extension.runRequests ?? []).map((request) => request.id)),
				);
				for (const request of requests.items) if (!declaredRequests.has(request.id)) request.enabled = false;
			};
			admissionReady = false;
			try {
				if (transaction) await initialize(transaction);
				else await harness.commit(initialize, BACKGROUND_CONTEXT);
				publish?.();
			} finally {
				admissionReady = true;
			}
			for (const taskId of removed) {
				const task = await harness.getTask(taskId, BACKGROUND_CONTEXT);
				const checkpoint = task?.state.checkpoint;
				const phase =
					checkpoint && typeof checkpoint === "object" && !Array.isArray(checkpoint)
						? checkpoint.phase
						: undefined;
				// Let an already-admitted occurrence settle; Scheduler exits in advance once it finishes.
				if (phase !== "advance" && phase !== "retry") await harness.abortTask(taskId, BACKGROUND_CONTEXT);
			}
		},
	};
}

/** Reuse durable direct-send receipts; retry confirmed-unsent items in order. */
export async function deliverScheduled(
	harness: Harness,
	send: (input: DirectSendInput) => Promise<DirectSendReceipt>,
	enabled: (chatGuid: string) => boolean,
) {
	for (const item of (await harness.snapshot(ScheduledOutbox, BACKGROUND_CONTEXT))?.items ?? []) {
		if (!enabled(item.chatGuid)) continue;
		await send(item);
		await harness.commit(async (tx) => {
			const outbox = await tx.doc(ScheduledOutbox);
			outbox.items = outbox.items.filter(
				(queued) => queued.requestId !== item.requestId || queued.chatGuid !== item.chatGuid,
			);
		}, BACKGROUND_CONTEXT);
	}
}
