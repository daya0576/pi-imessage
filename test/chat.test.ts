import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createAssistantMessageEventStream, type TranscriptContext } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import {
	type FauxProviderHandle,
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { ModelRuntime, SettingsManager } from "@earendil-works/pi-coding-agent";
import {
	defineExtension,
	defineTask,
	defineTool,
	Harness,
	type Submission,
	UserEntry,
} from "@earendil-works/pi-durable";
import { Type } from "typebox";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Chats } from "../src/agent/chats.ts";
import type { SendText } from "../src/agent/deliver.ts";
import { DirectSends } from "../src/agent/direct-send.ts";
import { MODEL_RETRY_KIND } from "../src/agent/model-retry.ts";
import * as modelConfig from "../src/agent/models.ts";
import { Deliveries } from "../src/agent/replies.ts";
import { Schedules } from "../src/agent/scheduling.ts";
import { startService } from "../src/main.ts";
import type { MessageSender } from "../src/transport/send.ts";

let directory: string;
let agent: Awaited<ReturnType<typeof startService>>;
let faux: FauxProviderHandle;
let options: Required<Omit<Parameters<typeof startService>[0], "runScheduled">>;
const send = vi.fn<SendText>();
const sendAttachment = vi.fn<MessageSender["sendAttachment"]>();
const textCalls = () => send.mock.calls.map(([chatGuid, text]) => [chatGuid, text]);

beforeEach(async () => {
	directory = await mkdtemp(join(tmpdir(), "imessage-chat-"));
	await writeFile(
		join(directory, "settings.json"),
		JSON.stringify({
			chatAllowlist: { whitelist: ["*"], blacklist: [] },
		}),
	);
	faux = fauxProvider();
	const models = createModels(); // In-memory credentials; no installed providers or auth files.
	models.setProvider(faux.provider);
	const model = faux.getModel();
	send.mockReset().mockResolvedValue(undefined);
	sendAttachment.mockReset().mockResolvedValue(undefined);
	vi.spyOn(console, "warn").mockImplementation(() => {});
	options = {
		workingDir: directory,
		agentDir: join(directory, "agent"),
		runtime: { models, defaults: { model: { provider: model.provider, modelId: model.id } } },
		extensions: () => [],
		send,
		sendAttachment,
	};
	agent = await startService(options);
});

afterEach(async () => {
	await agent.close();
	vi.useRealTimers();
	vi.restoreAllMocks();
	await rm(directory, { recursive: true, force: true });
});

async function answered(submission: Submission) {
	const record = await submission.wait(BACKGROUND_CONTEXT);
	expect(record.status).toBe("done");
	if (record.status !== "done" || record.type !== "input") throw new Error("Expected a final answer");
	return record;
}

/** The reply-delivery section in effect after replaying system patches in order. */
function replyDelivery(context: TranscriptContext) {
	let text: string | undefined;
	for (const message of context.messages) {
		if (message.role !== "system" || !message.sections || !("reply-delivery" in message.sections)) continue;
		text = message.sections["reply-delivery"] ?? undefined;
	}
	return text;
}

it("maps chats separately, passes source GUIDs, and sends only final text", async () => {
	const requests: TranscriptContext[] = [];
	const reply = (context: TranscriptContext) => {
		requests.push(context);
		return fauxAssistantMessage([
			{ type: "thinking", thinking: "private" },
			{ type: "text", text: "planning", textSignature: JSON.stringify({ v: 1, phase: "commentary" }) },
			{ type: "text", text: "answer", textSignature: JSON.stringify({ v: 1, phase: "final" }) },
		]);
	};
	faux.setResponses([reply, reply]);
	const [first, second] = await Promise.all([
		agent.submit({ chatGuid: "chat-a", guid: "source-1", text: "alpha" }),
		agent.submit({ chatGuid: "chat-b", guid: "source-1", text: "beta" }),
	]);
	const records = await Promise.all([answered(first), answered(second)]);
	expect(records.map((record) => record.requestId)).toEqual(["source-1", "source-1"]);
	expect(records[0].conversationId).not.toBe(records[1].conversationId);
	expect(
		requests.map((request) => request.messages.filter((message) => message.role === "user").length),
	).toEqual([1, 1]);
	for (const request of requests) {
		for (const message of request.messages) {
			if (message.role === "system") expect(message.toolsAdded ?? []).toHaveLength(0);
		}
	}
	// #33 / ADR 0007: a passive user entry is not an intervening ordinary input.
	const conversation = await agent.harness.conversation(records[0].conversationId, BACKGROUND_CONTEXT);
	if (!conversation) throw new Error("Missing conversation");
	await (
		await conversation.submit(
			{
				type: "write",
				entry: {
					kind: UserEntry.kind,
					model: [{ role: "user", content: "Passive host note.", timestamp: Date.now() }],
				},
			},
			BACKGROUND_CONTEXT,
		)
	).wait(BACKGROUND_CONTEXT);
	await agent.deliver();
	expect(textCalls()).toEqual(
		expect.arrayContaining([
			["chat-a", "answer"],
			["chat-b", "answer"],
		]),
	);
	expect(send).toHaveBeenCalledTimes(2);
});

// #33 Phase 2: configure native all-at-once steer and pass guidance without a host batch/replay loop.
it("admits all busy-chat additions at the next tool boundary without repeating completed work", async () => {
	await agent.close();
	const lookup = vi.fn(async () => ({
		output: [{ type: "text" as const, text: "Lookup completed: museum is open." }],
	}));
	const tools = defineExtension({
		name: "fixture",
		tools: [
			defineTool({
				name: "lookup",
				description: "Read a fixture fact",
				parameters: Type.Object({}),
				replay: "safe",
				execute: lookup,
			}),
		],
	});
	agent = await startService({ ...options, extensions: () => [tools] });
	const gate = Promise.withResolvers<void>();
	const started = Promise.withResolvers<void>();
	const additions = [
		"Include a museum.",
		"Correction: three days instead of two.",
		"Separately, what is 2 + 2?",
		"What is finished so far?",
	];
	const reply = "Three-day plan with a museum. Separate answer: 4. Progress: lookup complete.";
	faux.setResponses([
		async () => {
			started.resolve();
			await gate.promise;
			return fauxAssistantMessage(fauxToolCall("lookup", {}), { stopReason: "toolUse" });
		},
		(context) => {
			const messages = JSON.stringify(context.messages);
			for (const text of additions) expect(messages).toContain(text);
			expect(messages).toContain("Lookup completed: museum is open.");
			const sections = context.messages
				.filter((message) => message.role === "system")
				.flatMap((message) => message.sections?.["chat-facts"] ?? []);
			expect(sections).toHaveLength(1);
			expect(sections[0]).toContain("Different people in a group are different people.");
			// A scripted answer verifies our wiring, not a real model's semantic judgment.
			return fauxAssistantMessage(reply);
		},
	]);
	const first = await agent.submit({
		chatGuid: "chat",
		guid: "first-guid",
		text: "Plan a trip for two days.",
	});
	await started.promise;
	try {
		const pending = [];
		for (const [index, text] of additions.entries()) {
			const submission = await agent.submit({ chatGuid: "chat", guid: `addition-${index}`, text });
			expect((await submission.status(BACKGROUND_CONTEXT)).status).toBe("queued");
			pending.push(submission);
		}
		gate.resolve();
		const records = await Promise.all([first, ...pending].map(answered));
		expect(new Set(records.map((record) => record.answer)).size).toBe(1);
		await Promise.all([agent.deliver(), agent.deliver()]);
		expect(textCalls()).toEqual([["chat", reply]]);
		expect(lookup).toHaveBeenCalledTimes(1);
		expect(faux.state.callCount).toBe(2);
	} finally {
		gate.resolve();
	}
});

// #33 / ADR 0007: late input from another sender holds an unattempted draft until reconciliation.
it("reconciles unsent answers with multiple senders and preserves the replaced draft", async () => {
	const firstStarted = Promise.withResolvers<void>();
	const finishFirst = Promise.withResolvers<void>();
	const nextStarted = Promise.withResolvers<void>();
	const finishNext = Promise.withResolvers<void>();
	const oldText = "Alex: a two-day plan.";
	const newText = "Alex: corrected four-day plan. Blair: separate three-day plan.";
	faux.setResponses([
		async () => {
			firstStarted.resolve();
			await finishFirst.promise;
			return fauxAssistantMessage(oldText);
		},
		async (context) => {
			const messages = JSON.stringify(context.messages);
			expect(messages).toContain("from Alex]");
			expect(messages).toContain("from Blair]");
			expect(messages).toContain("Different people in a group are different people.");
			const facts = replyDelivery(context);
			expect(facts).toContain(oldText);
			expect(facts).toContain(" unattempted: ");
			nextStarted.resolve();
			await finishNext.promise;
			const id = facts?.match(/#(\d+) unattempted/)?.[1];
			return fauxAssistantMessage(`[[reply #${id}]]\n${newText}`);
		},
	]);
	const source = {
		chatGuid: "iMessage;+;shared",
		groupName: "Shared",
		sender: "Alex",
		guid: "alex-1",
		text: "My plan is two days.",
	};
	const first = await agent.submit(source);
	await firstStarted.promise;
	try {
		const second = await agent.submit({
			...source,
			guid: "blair-1",
			sender: "Blair",
			text: "My separate plan is three days. Keep Alex's request too.",
		});
		const third = await agent.submit({
			...source,
			guid: "alex-2",
			text: "Correction: my own trip is four days.",
		});
		finishFirst.resolve();
		const original = await answered(first);
		await nextStarted.promise;
		await agent.deliver();
		expect(send).not.toHaveBeenCalled();
		expect(
			(await agent.harness.snapshot(Deliveries, original.conversationId, BACKGROUND_CONTEXT))?.drafts?.[
				String(original.answer)
			],
		).toEqual({ status: "held", reason: "newer_input" });
		finishNext.resolve();
		const [replacement, shared] = await Promise.all([answered(second), answered(third)]);
		expect(replacement.answer).toBe(shared.answer);
		await Promise.all([agent.deliver(), agent.deliver()]);
		expect(textCalls()).toEqual([[source.chatGuid, newText]]);
		const receipts = await agent.harness.snapshot(Deliveries, original.conversationId, BACKGROUND_CONTEXT);
		expect(receipts?.drafts?.[String(original.answer)]).toEqual({
			status: "superseded",
			replacement: replacement.answer,
		});
		expect(receipts?.answers[String(original.answer)]).toBeUndefined();
		expect(receipts?.answers[String(replacement.answer)]).toBe("sent");
		const conversation = await agent.harness.conversation(original.conversationId, BACKGROUND_CONTEXT);
		expect(JSON.stringify(await conversation?.entries({}, 100, undefined, BACKGROUND_CONTEXT))).toContain(
			oldText,
		);
		expect(faux.state.callCount).toBe(2);
	} finally {
		finishFirst.resolve();
		finishNext.resolve();
	}

	// #33: the first follow-up lands between final and claim. Two messages from
	// another sender steer together while the second answer is being generated.
	const secondStarted = Promise.withResolvers<void>();
	const finishSecond = Promise.withResolvers<void>();
	const missed = Promise.withResolvers<void>();
	const repair = Promise.withResolvers<void>();
	const stock = `Stock example. ${"Details. ".repeat(50).trim()}`;
	const index = "Index example.";
	const other = "Afternoon break.";
	faux.setResponses([
		fauxAssistantMessage(stock),
		async () => {
			secondStarted.resolve();
			await finishSecond.promise;
			return fauxAssistantMessage(index);
		},
		(context) => {
			const facts = replyDelivery(context);
			expect(facts).toContain(" held: ");
			expect(facts).toContain(" unattempted: ");
			expect(facts).toContain("from Alex] Stock?");
			expect(facts).toContain("from Alex] And index?");
			return fauxAssistantMessage(other); // Omits both unsent answers.
		},
		async (context) => {
			missed.resolve();
			await repair.promise;
			const ids = [...(replyDelivery(context) ?? "").matchAll(/^- #(\d+) (held|unattempted):/gm)];
			expect(ids).toHaveLength(3);
			return fauxAssistantMessage(
				`[[keep #${ids[0][1]}]]\n[[keep #${ids[1][1]}]]\n[[reply #${ids[2][1]}]]\n${other}`,
			);
		},
	]);
	const submit = (guid: string, text: string, sender = "Alex") =>
		agent.submit({ ...source, sender, guid, text });
	const one = await answered(await submit("a3", "Stock?"));
	const two = await submit("a4", "And index?");
	try {
		await secondStarted.promise;
		await agent.deliver();
		const three = await submit("b2", "Morning break.", "Blair");
		const four = await submit("b3", "I meant afternoon.", "Blair");
		expect((await four.status(BACKGROUND_CONTEXT)).status).toBe("queued");
		finishSecond.resolve();
		const second = await answered(two);
		await missed.promise;
		await agent.deliver();
		expect(send).toHaveBeenCalledTimes(1);
		repair.resolve();
		const [third, fourth] = await Promise.all([answered(three), answered(four)]);
		expect(fourth.answer).toBe(third.answer);
		await agent.close();
		agent = await startService(options);
		await Promise.all([agent.deliver(), agent.deliver()]);
		expect(textCalls()).toEqual([
			[source.chatGuid, newText],
			[source.chatGuid, [stock, index, other].join("\n\n")],
		]);
		const delivery = await agent.harness.snapshot(Deliveries, one.conversationId, BACKGROUND_CONTEXT);
		for (const { answer } of [one, second])
			expect(delivery?.drafts?.[String(answer)]).toEqual({ status: "superseded", replacement: third.answer });
		expect(delivery?.answers[String(third.answer)]).toBe("sent");
	} finally {
		finishSecond.resolve();
		repair.resolve();
	}
});

// #33 / ADR 0007: reconciliation failure is not permission to release the obsolete draft.
it("retains a held draft after reconciliation fails and the service reopens", async () => {
	faux.setResponses([fauxAssistantMessage("obsolete draft")]);
	const first = await answered(await agent.submit({ chatGuid: "chat", guid: "old", text: "Old condition." }));
	const started = Promise.withResolvers<void>();
	const finish = Promise.withResolvers<void>();
	faux.setResponses([
		async () => {
			started.resolve();
			await finish.promise;
			return fauxAssistantMessage("", { stopReason: "error", errorMessage: "invalid input" });
		},
	]);
	const second = await agent.submit({
		chatGuid: "chat",
		guid: "correction",
		text: "Use the corrected condition.",
	});
	await started.promise;
	try {
		await agent.deliver();
		expect(send).not.toHaveBeenCalled();
		finish.resolve();
		expect(await second.wait(BACKGROUND_CONTEXT)).toMatchObject({ status: "unanswered" });
		await agent.close();
		agent = await startService(options);
		await agent.deliver();
		expect(send).not.toHaveBeenCalled();
		expect(
			(await agent.harness.snapshot(Deliveries, first.conversationId, BACKGROUND_CONTEXT))?.drafts?.[
				String(first.answer)
			],
		).toEqual({ status: "held", reason: "newer_input" });
	} finally {
		finish.resolve();
	}

	// A second incomplete group final must neither loop nor release any draft.
	const chatGuid = "iMessage;+;cancel";
	const ask = (guid: string) => agent.submit({ chatGuid, guid, sender: "Alex", text: guid });
	faux.setResponses([
		fauxAssistantMessage("Old plan"),
		fauxAssistantMessage("Partial"),
		fauxAssistantMessage("Still incomplete"),
	]);
	const old = await answered(await ask("plan"));
	const partial = await answered(await ask("change"));
	await agent.deliver();
	const drafts = async () =>
		(await agent.harness.snapshot(Deliveries, old.conversationId, BACKGROUND_CONTEXT))?.drafts;
	expect((await drafts())?.[String(partial.answer)]).toEqual({
		status: "held",
		reason: "incomplete_reconciliation",
	});
	expect(send).not.toHaveBeenCalled();
	await agent.command({ chatGuid, guid: "clear", text: "/new" });
	expect((await drafts())?.[String(old.answer)]?.status).toBe("cancelled");
	const repairing = Promise.withResolvers<void>();
	faux.setResponses([
		fauxAssistantMessage("Obsolete result"),
		fauxAssistantMessage("Another partial"),
		async (_context, options) => {
			repairing.resolve();
			await new Promise((resolve) => options?.signal?.addEventListener("abort", resolve, { once: true }));
			return fauxAssistantMessage("Cancelled");
		},
		fauxAssistantMessage("Fresh answer"),
	]);
	const beforeStop = await answered(await ask("old request"));
	const stopping = await ask("update");
	await repairing.promise;
	await agent.deliver();
	const queued = await ask("new request");
	await agent.command({ chatGuid, guid: "stop", text: "/stop" });
	expect(await stopping.wait(BACKGROUND_CONTEXT)).toMatchObject({ status: "unanswered", reason: "aborted" });
	expect((await drafts())?.[String(beforeStop.answer)]?.status).toBe("cancelled");
	await answered(queued);
	await agent.deliver();
	expect(textCalls().map(([, text]) => text)).toEqual([expect.any(String), "Stopped.", "Fresh answer"]);
});

// #33 / ADR 0007: input after a transport claim cannot retract that send or overtake it.
it("keeps an already claimed reply and sends the subsequent answer only after it settles", async () => {
	faux.setResponses([
		fauxAssistantMessage("claimed answer"),
		(context) => {
			expect(replyDelivery(context)).toMatch(/^- #\d+ sending: "claimed answer"$/m);
			return fauxAssistantMessage("new answer");
		},
		(context) => {
			// Sent answers are not listed.
			expect(replyDelivery(context)).toContain("None. Recent final answers were sent.");
			return fauxAssistantMessage("final answer");
		},
	]);
	await answered(await agent.submit({ chatGuid: "chat", guid: "first", text: "Original." }));
	const started = Promise.withResolvers<void>();
	const finish = Promise.withResolvers<void>();
	send.mockImplementationOnce(async () => {
		started.resolve();
		await finish.promise;
	});
	const sending = agent.deliver();
	await started.promise;
	try {
		await answered(await agent.submit({ chatGuid: "chat", guid: "later", text: "Later request." }));
		await agent.deliver();
		expect(send).toHaveBeenCalledTimes(1);
		finish.resolve();
		await sending;
		await agent.deliver();
		expect(textCalls()).toEqual([
			["chat", "claimed answer"],
			["chat", "new answer"],
		]);
		await answered(await agent.submit({ chatGuid: "chat", guid: "third", text: "Third request." }));
		expect(faux.state.callCount).toBe(3);
	} finally {
		finish.resolve();
		await sending;
	}
});

it("rejects commands, empty source IDs and disabled chats before model admission", async () => {
	await expect(agent.submit({ chatGuid: "chat", guid: "1", text: "/stop" })).rejects.toThrow("command()");
	await expect(agent.submit({ chatGuid: "chat", guid: "", text: "hello" })).rejects.toThrow("required");
	await writeFile(join(directory, "settings.json"), "{}");
	await expect(agent.submit({ chatGuid: "chat", guid: "2", text: "hello" })).rejects.toThrow("disabled");
	expect(await agent.harness.snapshot(Chats, BACKGROUND_CONTEXT)).toBeUndefined();
	const disabled = { chatGuid: "chat", guid: "logged", text: "/stop" };
	const logged = await agent.submit(disabled, { logDisabled: true });
	expect(await logged.wait(BACKGROUND_CONTEXT)).toMatchObject({ type: "write", status: "done" });
	expect((await agent.submit(disabled, { logDisabled: true })).id).toBe(logged.id);
	expect(faux.state.callCount).toBe(0);
	expect(send).not.toHaveBeenCalled();
});

it("continues failed chats across restart without replaying tools, input or a saved reply", async () => {
	await agent.close();
	vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
	vi.spyOn(SettingsManager.prototype, "getRetrySettings").mockReturnValue({
		enabled: true,
		maxRetries: 3,
		baseDelayMs: 0,
		maxAgentDelayMs: 0,
	});
	const effect = vi.fn(async () => ({ output: [{ type: "text" as const, text: "already completed" }] }));
	options.extensions = () => [
		defineExtension({
			name: "fixture",
			tools: [
				defineTool({
					name: "effect",
					description: "test",
					parameters: Type.Object({}),
					replay: "unsafe",
					execute: effect,
				}),
			],
		}),
	];
	agent = await startService(options);
	const call = () => fauxAssistantMessage(fauxToolCall("effect", {}), { stopReason: "toolUse" });
	const failures = () =>
		Array.from({ length: 4 }, () =>
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "502 upstream EOF" }),
		);
	const retries = async () =>
		(await agent.harness.inspect(BACKGROUND_CONTEXT)).tasks
			.filter(({ record }) => record.kind === MODEL_RETRY_KIND)
			.map(({ record }) => record);
	const interval = 300_000;
	const input = { chatGuid: "chat", guid: "original", text: "Please finish the work." };
	const requests: TranscriptContext[] = [];
	faux.setResponses([
		call(),
		...failures(),
		...failures(),
		(context) => {
			requests.push(context);
			return call();
		},
		fauxAssistantMessage("saved"),
	]);
	const first = await agent.submit(input);
	expect(await first.wait(BACKGROUND_CONTEXT)).toMatchObject({ status: "unanswered", reason: "model_error" });
	expect(faux.state.callCount).toBe(5);
	const until = Date.now() + interval;
	await vi.waitFor(async () =>
		expect(await retries()).toMatchObject([{ background: true, state: { status: "sleeping", until } }]),
	);
	await vi.advanceTimersByTimeAsync(100_000);
	await agent.close();
	agent = await startService(options);
	agent.harness.resume();
	expect((await agent.submit(input)).id).toBe(first.id);
	await vi.advanceTimersByTimeAsync(until - Date.now() - 1);
	expect(send).not.toHaveBeenCalled();
	await vi.advanceTimersByTimeAsync(1);
	await vi.waitFor(
		async () =>
			expect(await retries()).toMatchObject([{ state: { status: "sleeping", until: until + interval } }]),
		{ interval: 0 },
	);
	expect(faux.state.callCount).toBe(9);
	await vi.waitFor(() => expect(textCalls()).toEqual([["chat", expect.stringContaining("/stop")]]));
	await vi.advanceTimersByTimeAsync(until + interval - Date.now());
	await vi.waitFor(async () => expect(await retries()).toEqual([]));
	expect(JSON.stringify(requests[0].messages)).toContain("already completed");
	expect(requests[0].messages.filter((m) => m.role === "user" && m.content === input.text)).toHaveLength(1);
	expect(effect).toHaveBeenCalledTimes(1);
	await agent.close();
	agent = await startService(options);
	const duplicate = await agent.submit(input);
	expect(duplicate.id).toBe(first.id);
	await agent.deliver();
	expect(textCalls()).toEqual([
		["chat", expect.stringContaining("/stop")],
		["chat", "saved"],
	]);
	await agent.close();
	agent = await startService(options);
	await agent.deliver();
	expect(send).toHaveBeenCalledTimes(2);
	expect(faux.state.callCount).toBe(11);

	const fail = async (guid: string, receivedAt = Date.now()) => {
		faux.setResponses(failures());
		const submission = await agent.submit({ ...input, guid, receivedAt });
		expect(await submission.wait(BACKGROUND_CONTEXT)).toMatchObject({
			status: "unanswered",
			reason: "model_error",
		});
	};
	await fail("corrected");
	faux.setResponses([
		(context) => {
			requests.push(context);
			return fauxAssistantMessage("combined");
		},
	]);
	const correction = await agent.submit({ ...input, guid: "correction", text: "And this too." });
	await answered(correction);
	expect(JSON.stringify(requests.at(-1)?.messages)).toContain("outstanding questions");
	await agent.deliver();
	expect(textCalls().at(-1)).toEqual(["chat", "combined"]);
	const afterCorrection = faux.state.callCount;
	await vi.advanceTimersByTimeAsync(interval);
	await vi.waitFor(async () => expect(await retries()).toEqual([]));
	expect(faux.state.callCount).toBe(afterCorrection);
	// A new foreground request still owns a busy chat when the old timer wakes.
	await fail("busy");
	// Keep this request alive across the earlier retry deadline.
	vi.spyOn(SettingsManager.prototype, "getHttpIdleTimeoutMs").mockReturnValue(interval * 2);
	const release = Promise.withResolvers<void>();
	const started = Promise.withResolvers<void>();
	faux.setResponses([
		async () => {
			started.resolve();
			await release.promise;
			return fauxAssistantMessage("both");
		},
	]);
	const newer = await agent.submit({ ...input, guid: "newer", text: "Also check the status." });
	await started.promise;
	try {
		await vi.advanceTimersByTimeAsync(interval);
		await vi.waitFor(async () => expect(await retries()).toMatchObject([{ state: { status: "waiting" } }]));
	} finally {
		release.resolve();
	}
	await answered(newer);
	await agent.deliver();
	expect(textCalls().at(-1)).toEqual(["chat", "both"]);
	for (const text of ["/stop", "/new"]) {
		await fail(`before-${text}`);
		await agent.command({ chatGuid: "chat", guid: text, text });
		await vi.waitFor(async () => expect(await retries()).toEqual([]));
	}
	faux.setResponses([
		fauxAssistantMessage("", { stopReason: "error", errorMessage: "429 insufficient_quota" }),
	]);
	await (await agent.submit({ ...input, guid: "permanent" })).wait(BACKGROUND_CONTEXT);
	await vi.advanceTimersByTimeAsync(interval * 2);
	await vi.waitFor(async () => expect(await retries()).toEqual([]));
	const count = send.mock.calls.length;
	await fail("expire", Date.now() - 86_400_000 + 60_000);
	await vi.advanceTimersByTimeAsync(60_000);
	await vi.waitFor(() => expect(textCalls().at(-1)).toEqual(["chat", expect.stringContaining("已停止重试")]));
	await vi.advanceTimersByTimeAsync(interval * 2);
	expect(send.mock.calls.length).toBe(count + 1);
	await vi.waitFor(async () => expect(await retries()).toEqual([]));

	// Bytes still arrive after the parsed arguments stop advancing. Even an uncooperative
	// provider must release the run for native retry without executing the unfinished call.
	const source = createAssistantMessageEventStream();
	const startedStream = Promise.withResolvers<AbortSignal>();
	const requestsSpy = vi
		.spyOn(options.runtime.models, "streamSimple")
		.mockImplementationOnce((_model, _context, request) => {
			if (!request?.signal) throw new Error("Missing cancellation signal");
			startedStream.resolve(request.signal);
			return source;
		});
	const idle = 1000;
	vi.spyOn(SettingsManager.prototype, "getHttpIdleTimeoutMs").mockReturnValue(idle);
	faux.setResponses([fauxAssistantMessage("recovered")]);
	const stuck = await agent.submit({ ...input, guid: "stuck" });
	const signal = await startedStream.promise;
	const partial = call();
	const tool = partial.content[0];
	if (tool.type !== "toolCall") throw new Error("Missing fixture call");
	source.push({ type: "toolcall_start", contentIndex: 0, partial });
	for (const delta of ["a", "b", "c"]) {
		await vi.advanceTimersByTimeAsync(700);
		tool.arguments = { input: delta };
		source.push({ type: "toolcall_delta", contentIndex: 0, delta, partial });
	}
	await vi.advanceTimersByTimeAsync(idle - 1);
	expect(signal.aborted).toBe(false);
	for (const delta of ["  ", "junk"])
		source.push({ type: "toolcall_delta", contentIndex: 0, delta, partial });
	await vi.advanceTimersByTimeAsync(1);
	expect(signal.aborted).toBe(true);
	source.push({ type: "done", reason: "toolUse", message: partial });
	await answered(stuck);
	expect(requestsSpy).toHaveBeenCalledTimes(2);
	expect(effect).toHaveBeenCalledTimes(1);
	await agent.deliver();
	expect(textCalls().at(-1)).toEqual(["chat", "recovered"]);

	const parent = new AbortController();
	requestsSpy.mockReturnValueOnce(createAssistantMessageEventStream());
	const wrapped = modelConfig.withModelPolicy(options.runtime.models, () => ({}));
	const cancelled = wrapped.completeSimple(
		faux.getModel(),
		{ messages: [] },
		{ timeoutMs: idle, signal: parent.signal },
	);
	parent.abort();
	expect((await cancelled).stopReason).toBe("aborted");
	expect(requestsSpy.mock.calls.at(-1)?.[2]?.signal?.aborted).toBe(true);
});

// #33 Phase 2: reread delivery settings without retrying a possibly completed rich send.
it("passes live delivery settings and does not retry a sender that throws after a possible effect", async () => {
	faux.setResponses([fauxAssistantMessage("uncertain")]);
	const record = await answered(await agent.submit({ chatGuid: "chat", guid: "1", text: "hello" }));
	await writeFile(join(directory, "settings.json"), "{}");
	await agent.deliver();
	expect(send).not.toHaveBeenCalled();
	await writeFile(
		join(directory, "settings.json"),
		JSON.stringify({
			chatAllowlist: { whitelist: ["*"], blacklist: [] },
			richText: { enabled: true, markdown: false },
		}),
	);
	send.mockRejectedValue(new Error("transport failed after effect"));
	await agent.deliver();
	expect(send).toHaveBeenCalledWith("chat", "uncertain", { enabled: true, markdown: false });
	await agent.close();
	agent = await startService(options);
	await agent.deliver();
	expect(send).toHaveBeenCalledTimes(1);
	expect(
		(await agent.harness.snapshot(Deliveries, record.conversationId, BACKGROUND_CONTEXT))?.answers[
			String(record.answer)
		],
	).toBe("unknown");
});

it("holds the storage lock and joins an in-flight send before closing", async () => {
	await expect(startService(options)).rejects.toMatchObject({ code: "EEXIST" });
	faux.setResponses([fauxAssistantMessage("saved")]);
	await answered(await agent.submit({ chatGuid: "chat", guid: "1", text: "hello" }));
	const gate = Promise.withResolvers<void>();
	const sending = Promise.withResolvers<void>();
	send.mockImplementation(async () => {
		sending.resolve();
		await gate.promise;
	});
	const delivery = agent.deliver();
	await sending.promise;
	try {
		const closing = agent.close();
		expect(agent.close()).toBe(closing);
		await expect(agent.deliver()).rejects.toThrow("closed");
		await expect(agent.submit({ chatGuid: "chat", guid: "2", text: "later" })).rejects.toThrow("closed");
		await expect(startService(options)).rejects.toMatchObject({ code: "EEXIST" });
		gate.resolve();
		await Promise.all([delivery, closing]);
		agent = await startService(options);
		await agent.deliver();
		expect(send).toHaveBeenCalledTimes(1);
	} finally {
		gate.resolve();
	}
});

// #33 Phase 2: direct sends report each effect, reuse receipts and are recorded in the chat, without an agent turn.
it("records direct text/file outcomes, rejects conflicting IDs and stops after uncertain text", async () => {
	await writeFile(join(directory, "settings.json"), "{}"); // Explicit sends are not automatic replies.
	const input = { chatGuid: "chat", requestId: "send-1", text: "report", filePath: "/fake/report.pdf" };
	const sent = await agent.sendDirect(input);
	expect(sent).toMatchObject({ textStatus: "sent", fileStatus: "sent" });
	expect(await agent.sendDirect(input)).toEqual(sent);
	await expect(agent.sendDirect({ ...input, text: "changed" })).rejects.toThrow("different content");
	await expect(agent.sendDirect({ chatGuid: "chat", requestId: "empty" })).rejects.toThrow("required");
	expect(send.mock.calls).toEqual([["chat", "report"]]);
	expect(sendAttachment.mock.calls).toEqual([["chat", "/fake/report.pdf"]]);
	await agent.sendDirect({ chatGuid: "other", requestId: input.requestId, filePath: "/fake/other.pdf" });
	expect(sendAttachment).toHaveBeenCalledTimes(2);
	send.mockRejectedValueOnce(new Error("text might already be sent"));
	const uncertain = { ...input, requestId: "send-2" };
	expect(await agent.sendDirect(uncertain)).toMatchObject({
		textStatus: "unknown",
		fileStatus: "not_attempted",
	});
	expect(await agent.sendDirect(uncertain)).toMatchObject({
		textStatus: "unknown",
		fileStatus: "not_attempted",
	});
	expect(send).toHaveBeenCalledTimes(2);
	expect(sendAttachment).toHaveBeenCalledTimes(2);
	expect(faux.state.callCount).toBe(0);
	// The chat conversation records each attempted send once, without a model turn.
	const chat = (await agent.harness.snapshot(Chats, BACKGROUND_CONTEXT))?.items.find(
		(item) => item.chatGuid === "chat",
	);
	const conversation = chat && (await agent.harness.conversation(chat.conversationId, BACKGROUND_CONTEXT));
	const records = JSON.stringify(await conversation?.entries({}, 100, undefined, BACKGROUND_CONTEXT));
	expect(records.match(/sent message, sent/g)).toHaveLength(1);
	expect(records).toContain("sent file, sent] /fake/report.pdf");
	expect(records).toContain("sent message, unknown");
});

// #33 Phase 2: a partial direct send must not repeat successful or uncertain parts after close/reopen.
it("joins a partial direct send and preserves per-part receipts across restart", async () => {
	const sending = Promise.withResolvers<void>();
	const gate = Promise.withResolvers<void>();
	sendAttachment.mockImplementation(async () => {
		sending.resolve();
		await gate.promise;
		throw new Error("attachment result unknown");
	});
	const input = { chatGuid: "chat", requestId: "partial", text: "report", filePath: "/fake/report.pdf" };
	const delivery = agent.sendDirect({ ...input });
	await sending.promise;
	try {
		expect(await agent.sendDirect(input)).toMatchObject({ textStatus: "sent", fileStatus: "sending" });
		const closing = agent.close();
		await expect(agent.sendDirect(input)).rejects.toThrow("closed");
		await expect(startService(options)).rejects.toMatchObject({ code: "EEXIST" });
		gate.resolve();
		expect(await delivery).toMatchObject({ textStatus: "sent", fileStatus: "unknown" });
		await closing;
		agent = await startService(options);
		expect(await agent.sendDirect(input)).toMatchObject({ textStatus: "sent", fileStatus: "unknown" });
		// Seed only our receipt state, not a Durable subprocess/crash simulation.
		await agent.harness.commit(async (tx) => {
			(await tx.doc(DirectSends)).requests.push({
				...input,
				requestId: "interrupted",
				textStatus: "sent",
				fileStatus: "sending",
			});
		}, BACKGROUND_CONTEXT);
		await agent.close();
		agent = await startService(options);
		expect(await agent.sendDirect({ ...input, requestId: "interrupted" })).toMatchObject({
			textStatus: "sent",
			fileStatus: "unknown",
		});
		expect(send).toHaveBeenCalledTimes(1);
		expect(sendAttachment).toHaveBeenCalledTimes(1);
		expect(faux.state.callCount).toBe(0);
	} finally {
		gate.resolve();
	}
});

// #33 Phase 1: exercise the service entry point, not a second agent loop.
it("starts quietly and wires default coding/image tools, model defaults and working directory", async () => {
	await agent.close();
	await writeFile(join(directory, "fixture.txt"), "isolated tool result");
	const stream = vi.spyOn(options.runtime.models, "streamSimple");
	agent = await startService({ ...options, extensions: undefined });
	expect(stream).not.toHaveBeenCalled();
	expect(send).not.toHaveBeenCalled();
	faux.setResponses([
		() => fauxAssistantMessage(fauxToolCall("read", { path: "fixture.txt" }), { stopReason: "toolUse" }),
		(context) => {
			expect(JSON.stringify(context.messages)).toContain("isolated tool result");
			return fauxAssistantMessage("read complete");
		},
	]);
	const input = {
		chatGuid: "chat",
		guid: "tool-input",
		text: "Read the file.",
		attachments: ["original.txt"],
	};
	const submission = agent.submit(input);
	input.attachments[0] = "mutated.txt";
	const record = await answered(await submission);
	const conversation = await agent.harness.conversation(record.conversationId, BACKGROUND_CONTEXT);
	const resolved = await conversation?.agent(BACKGROUND_CONTEXT);
	expect(resolved?.model).toEqual(options.runtime.defaults.model);
	expect(resolved?.tools.map((tool) => tool.name).sort()).toEqual([
		"bash",
		"codemode",
		"edit",
		"fetch_content",
		"load_memory",
		"read",
		"save_memory",
		"search_memory",
		"send_message",
		"tool_search",
		"web_search",
		"write",
	]);
	// Rarely used tools wait for tool_search, and the prompt names them.
	expect(resolved?.deferred.map((tool) => tool.name).sort()).toEqual([
		"browser",
		"get_search_results",
		"reload_extensions",
		"subagent",
	]);
	expect(JSON.stringify(stream.mock.calls[0][1])).toContain(
		"before calling it: browser, get_search_results, reload_extensions, subagent.",
	);
	// Built-ins default to safe; browser mutations opt out.
	const unsafe = new Set(["browser"]);
	expect(
		[...(resolved?.tools ?? []), ...(resolved?.deferred ?? [])].every(
			(tool) => tool.replay === (unsafe.has(tool.name) ? "unsafe" : "safe"),
		),
	).toBe(true);
	expect(resolved?.tools.find((tool) => tool.name === "read")?.description).toContain(
		"Images are kept as file references",
	);
	// Code mode summarizes callable tools without repeating offered tool schemas; `models.*` is off.
	const initialPrompt = JSON.stringify(stream.mock.calls[0][1]);
	expect(initialPrompt).toContain("Tools scripts can call");
	expect(initialPrompt).not.toContain("codemode tool declaration:");
	expect(initialPrompt).not.toContain("models.classify");
	expect(stream.mock.calls[0][2]).toMatchObject({
		transport: "sse",
		timeoutMs: 300_000,
		maxRetryDelayMs: 60_000,
	});
	expect(JSON.stringify(stream.mock.calls[0][1])).toContain("original.txt");
	expect(JSON.stringify(stream.mock.calls[0][1])).not.toContain("mutated.txt");
	await agent.deliver();
	expect(textCalls()).toEqual([["chat", "read complete"]]);
	// An uncertain tool send and an identical final must share the original outcome.
	send.mockRejectedValueOnce(new Error("ambiguous send"));
	faux.setResponses([
		fauxAssistantMessage(fauxToolCall("send_message", { text: "already attempted" }), {
			stopReason: "toolUse",
		}),
		fauxAssistantMessage("already attempted"),
	]);
	const echoed = await answered(await agent.submit({ ...input, guid: "tool-echo" }));
	await agent.deliver();
	expect(textCalls().filter(([, text]) => text === "already attempted")).toHaveLength(1);
	expect(
		(await agent.harness.snapshot(Deliveries, echoed.conversationId, BACKGROUND_CONTEXT))?.answers[
			String(echoed.answer)
		],
	).toBe("unknown");
});

// #33: explicit agent configuration and failed startup must not escape the host's ownership boundary.
it("uses supplied agent configuration and releases ownership after startup failure", async () => {
	await agent.close();
	const models = vi.spyOn(modelConfig, "openModels").mockRejectedValueOnce(new Error("auth unavailable"));
	await expect(startService({ ...options, runtime: undefined })).rejects.toThrow("auth unavailable");
	expect(models).toHaveBeenCalledWith(options.agentDir);
	models.mockRestore();
	await expect(
		startService({
			...options,
			runtime: { ...options.runtime, defaults: { model: { provider: "missing", modelId: "missing" } } },
		}),
	).rejects.toThrow("Model is unavailable");
	const open = vi.spyOn(Harness, "open").mockRejectedValueOnce(new Error("startup failed"));
	await expect(startService(options)).rejects.toThrow("startup failed");
	open.mockRestore();
	await expect(access(join(directory, "durable", "owner.lock"))).rejects.toMatchObject({ code: "ENOENT" });
	// #33: validate explicit paths BEFORE any SDK disk access; fake requests never reach paid providers.
	await mkdir(options.agentDir, { recursive: true });
	await writeFile(join(options.agentDir, "auth.json"), "{}");
	await writeFile(join(options.agentDir, "models.json"), "{}");
	await writeFile(
		join(options.agentDir, "settings.json"),
		JSON.stringify({
			defaultProvider: "faux",
			defaultModel: "faux-1",
			defaultThinkingLevel: "high",
		}),
	);
	const createRuntime = ModelRuntime.create;
	let installed: ModelRuntime | undefined;
	const create = vi.spyOn(ModelRuntime, "create").mockImplementation(async (config) => {
		expect(config).toEqual({
			authPath: join(options.agentDir, "auth.json"),
			modelsPath: join(options.agentDir, "models.json"),
		});
		installed = await createRuntime.call(ModelRuntime, { ...config, refreshOnCreate: false });
		vi.spyOn(installed, "refresh").mockResolvedValue({ aborted: false, errors: new Map() });
		vi.spyOn(installed, "getModel").mockImplementation((provider, modelId) =>
			provider === "faux" && modelId === "faux-1" ? faux.getModel() : undefined,
		);
		vi.spyOn(installed, "hasConfiguredAuth").mockImplementation((provider) => provider === "faux");
		vi.spyOn(installed, "streamSimple").mockImplementation(() => {
			throw new Error("Unexpected model request");
		});
		return installed;
	});
	const createSettings = SettingsManager.create;
	vi.spyOn(SettingsManager, "create").mockImplementation((workingDir, agentDir, settingsOptions) => {
		expect(workingDir).toBe(directory);
		expect(agentDir).toBe(options.agentDir);
		return createSettings.call(SettingsManager, workingDir, agentDir, settingsOptions);
	});
	agent = await startService({ ...options, runtime: undefined });
	expect(send).not.toHaveBeenCalled();
	await agent.command({ chatGuid: "chat", guid: "status-scoped", text: "/status" });
	const chat = (await agent.harness.snapshot(Chats, BACKGROUND_CONTEXT))?.items[0];
	if (!chat) throw new Error("Missing scoped chat");
	const conversation = await agent.harness.conversation(chat.conversationId, BACKGROUND_CONTEXT);
	expect((await conversation?.agent(BACKGROUND_CONTEXT))?.thinkingLevel).toBe("high");
	await writeFile(
		join(options.agentDir, "settings.json"),
		JSON.stringify({
			defaultProvider: "faux",
			defaultModel: "faux-1",
			defaultThinkingLevel: "low",
		}),
	);
	await agent.command({ chatGuid: "chat", guid: "reload-scoped", text: "/reload" });
	expect((await conversation?.agent(BACKGROUND_CONTEXT))?.thinkingLevel).toBe("high"); // Preserve chat thinking.
	await agent.command({ chatGuid: "new-chat", guid: "status-reloaded", text: "/status" });
	const reloaded = (await agent.harness.snapshot(Chats, BACKGROUND_CONTEXT))?.items.find(
		(item) => item.chatGuid === "new-chat",
	);
	if (!reloaded) throw new Error("Missing reloaded chat");
	expect(
		(
			await (
				await agent.harness.conversation(reloaded.conversationId, BACKGROUND_CONTEXT)
			)?.agent(BACKGROUND_CONTEXT)
		)?.thinkingLevel,
	).toBe("low");
	expect(create).toHaveBeenCalledTimes(1);
	expect(installed?.refresh).toHaveBeenCalledTimes(2);
	expect(installed?.streamSimple).not.toHaveBeenCalled();
	expect(faux.state.callCount).toBe(0);
	if (!installed) throw new Error("Missing model runtime");
	// #33: fallbacks are opt-in and /reload applies the workspace policy without inference.
	await writeFile(
		join(options.agentDir, "settings.json"),
		JSON.stringify({ defaultProvider: "missing", defaultModel: "missing" }),
	);
	await expect(modelConfig.readDefaults(installed, directory, options.agentDir)).rejects.toThrow(
		"no available configured fallback",
	);
	await writeFile(
		join(directory, "settings.json"),
		JSON.stringify({
			chatAllowlist: { whitelist: ["*"], blacklist: [] },
			modelPolicy: { fallback: options.runtime.defaults.model },
		}),
	);
	await agent.command({ chatGuid: "chat", guid: "reload-fallback", text: "/reload" });
	await expect(
		modelConfig.readDefaults(installed, directory, options.agentDir, {
			fallback: { provider: "unavailable", modelId: "unavailable" },
		}),
	).rejects.toThrow("configured fallback");
	// Observe payload construction only; the sentinel prevents all provider execution.
	const stream = vi.spyOn(options.runtime.models, "streamSimple").mockImplementation(() => {
		throw new Error("payload captured");
	});
	const codex = { ...faux.getModel(), provider: "openai-codex", id: "gpt-fixture" };
	for (const tier of [undefined, "default", "priority"] as const) {
		const wrapped = modelConfig.withModelPolicy(options.runtime.models, () => ({ codexServiceTier: tier }));
		const request = { onPayload: async () => ({ original: true }) };
		expect(() => wrapped.streamSimple(codex, { messages: [] }, request)).toThrow("payload captured");
		const captured = stream.mock.calls.at(-1)?.[2];
		if (!captured?.onPayload) throw new Error("Missing payload callback");
		expect(await captured.onPayload({}, codex)).toEqual(
			tier ? { original: true, service_tier: tier } : { original: true },
		);
	}
	expect(faux.state.callCount).toBe(0);
	// #33: verify Pi 1.9.0 google-ai-ultra/gemini-4-neon high offline catalog, fallback without auth, and inheritance.
	await agent.close();
	vi.restoreAllMocks();
	vi.stubEnv("PI_OFFLINE", "1");
	const ultraDir = await mkdtemp(join(tmpdir(), "imessage-ultra-"));
	const ultraWork = join(ultraDir, "workspace");
	const ultraAgentDir = join(ultraDir, "agent");
	let ultraService: Awaited<ReturnType<typeof startService>> | undefined;
	let scheduleService: Awaited<ReturnType<typeof startService>> | undefined;
	try {
		await mkdir(join(ultraWork, ".pi"), { recursive: true });
		await mkdir(ultraAgentDir, { recursive: true });
		await writeFile(
			join(ultraWork, "settings.json"),
			JSON.stringify({
				chatAllowlist: { whitelist: ["*"], blacklist: [] },
				modelPolicy: { fallback: { provider: "faux-fallback", modelId: "faux-1" } },
			}),
		);
		await writeFile(
			join(ultraAgentDir, "models.json"),
			JSON.stringify({
				providers: {
					"faux-fallback": {
						baseUrl: "http://127.0.0.1:1",
						api: "openai-completions",
						apiKey: "synthetic-key",
						models: [
							{
								id: "faux-1",
								name: "Faux Fallback",
								reasoning: true,
								input: ["text"],
								contextWindow: 128000,
								maxTokens: 4096,
							},
						],
					},
				},
			}),
		);
		await writeFile(join(ultraAgentDir, "auth.json"), "{}");
		const ultraRuntime = await modelConfig.openModels(ultraAgentDir);
		const neon = ultraRuntime.getModel("google-ai-ultra", "gemini-4-neon");
		expect(neon).toMatchObject({
			provider: "google-ai-ultra",
			id: "gemini-4-neon",
			api: "google-interactions",
			contextWindow: 1_048_576,
			reasoning: true,
		});
		expect(neon?.thinkingLevelMap?.high).toBe("high");
		expect(ultraRuntime.hasConfiguredAuth("google-ai-ultra")).toBe(false);
		await writeFile(
			join(ultraWork, ".pi", "settings.json"),
			JSON.stringify({
				defaultProvider: "google-ai-ultra",
				defaultModel: "gemini-4-neon",
				defaultThinkingLevel: "high",
			}),
		);
		expect(
			await modelConfig.readDefaults(ultraRuntime, ultraWork, ultraAgentDir, {
				fallback: { provider: "faux-fallback", modelId: "faux-1" },
			}),
		).toEqual({
			model: { provider: "faux-fallback", modelId: "faux-1" },
			thinkingLevel: "high",
		});
		await writeFile(
			join(ultraWork, ".pi", "settings.json"),
			JSON.stringify({
				defaultProvider: "faux-fallback",
				defaultModel: "faux-1",
				defaultThinkingLevel: "medium",
			}),
		);
		expect(await modelConfig.readDefaults(ultraRuntime, ultraWork, ultraAgentDir)).toEqual({
			model: { provider: "faux-fallback", modelId: "faux-1" },
			thinkingLevel: "medium",
		});
		await writeFile(
			join(ultraAgentDir, "auth.json"),
			JSON.stringify({
				"google-ai-ultra": {
					type: "oauth",
					access: "synthetic-access",
					refresh: "synthetic-refresh",
					expires: Date.now() + 3_600_000,
				},
			}),
		);
		await writeFile(
			join(ultraWork, ".pi", "settings.json"),
			JSON.stringify({
				defaultProvider: "google-ai-ultra",
				defaultModel: "gemini-4-neon",
				defaultThinkingLevel: "high",
			}),
		);
		expect(await modelConfig.readDefaults(ultraRuntime, ultraWork, ultraAgentDir)).toEqual({
			model: { provider: "google-ai-ultra", modelId: "gemini-4-neon" },
			thinkingLevel: "high",
		});
		vi.spyOn(ModelRuntime.prototype, "streamSimple").mockImplementation(() => {
			throw new Error("Unexpected model request");
		});
		await writeFile(
			join(ultraWork, ".pi", "settings.json"),
			JSON.stringify({
				defaultProvider: "faux-fallback",
				defaultModel: "faux-1",
				defaultThinkingLevel: "medium",
			}),
		);
		ultraService = await startService({
			workingDir: ultraWork,
			agentDir: ultraAgentDir,
			extensions: () => [],
			send,
			sendAttachment,
		});
		await ultraService.command({ chatGuid: "existing-chat", guid: "ultra-init", text: "/thinking low" });
		await writeFile(
			join(ultraWork, ".pi", "settings.json"),
			JSON.stringify({
				defaultProvider: "google-ai-ultra",
				defaultModel: "gemini-4-neon",
				defaultThinkingLevel: "high",
			}),
		);
		await ultraService.command({ chatGuid: "existing-chat", guid: "ultra-reload", text: "/reload" });
		const ultraChats = (await ultraService.harness.snapshot(Chats, BACKGROUND_CONTEXT))?.items ?? [];
		const existingChat = ultraChats.find((item) => item.chatGuid === "existing-chat");
		if (!existingChat) throw new Error("Missing existing chat");
		expect(
			await (await ultraService.harness.conversation(existingChat.conversationId, BACKGROUND_CONTEXT))?.agent(
				BACKGROUND_CONTEXT,
			),
		).toMatchObject({
			model: { provider: "google-ai-ultra", modelId: "gemini-4-neon" },
			thinkingLevel: "low",
		});
		await ultraService.command({ chatGuid: "existing-chat", guid: "ultra-high", text: "/thinking high" });
		expect(
			await (await ultraService.harness.conversation(existingChat.conversationId, BACKGROUND_CONTEXT))?.agent(
				BACKGROUND_CONTEXT,
			),
		).toMatchObject({
			model: { provider: "google-ai-ultra", modelId: "gemini-4-neon" },
			thinkingLevel: "high",
		});
		await ultraService.command({ chatGuid: "fresh-chat", guid: "ultra-fresh", text: "/status" });
		const freshChat = (await ultraService.harness.snapshot(Chats, BACKGROUND_CONTEXT))?.items.find(
			(item) => item.chatGuid === "fresh-chat",
		);
		if (!freshChat) throw new Error("Missing fresh chat");
		expect(
			await (await ultraService.harness.conversation(freshChat.conversationId, BACKGROUND_CONTEXT))?.agent(
				BACKGROUND_CONTEXT,
			),
		).toMatchObject({
			model: { provider: "google-ai-ultra", modelId: "gemini-4-neon" },
			thinkingLevel: "high",
		});
		await ultraService.close();
		ultraService = undefined;
		const scheduledWork = join(ultraDir, "scheduled-workspace");
		await mkdir(join(scheduledWork, ".pi"), { recursive: true });
		await writeFile(
			join(scheduledWork, "settings.json"),
			JSON.stringify({ chatAllowlist: { whitelist: ["*"], blacklist: [] } }),
		);
		await writeFile(
			join(scheduledWork, ".pi", "settings.json"),
			JSON.stringify({
				defaultProvider: "google-ai-ultra",
				defaultModel: "gemini-4-neon",
				defaultThinkingLevel: "high",
			}),
		);
		const scheduleTask = defineTask({
			name: "ultra.noop",
			version: 1,
			initial: () => ({ phase: "done" as const }),
			phases: {
				async done(_task, runtime, context) {
					await runtime.commit(
						() => ({ status: "terminal", outcome: { status: "completed", result: { ok: true } } }),
						context,
					);
				},
			},
			async abort(_task, runtime, context) {
				await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context);
			},
		});
		scheduleService = await startService({
			workingDir: scheduledWork,
			agentDir: ultraAgentDir,
			extensions: () => [
				{
					...defineExtension({ name: "ultra-schedule", tasks: [scheduleTask] }),
					schedules: [
						{
							id: "ultra-daily",
							name: "Ultra daily",
							kind: "task",
							time: "09:00",
							task: scheduleTask.definition.name,
						},
					],
				},
			],
			send,
			sendAttachment,
		});
		const scheduled = (await scheduleService.harness.snapshot(Schedules, BACKGROUND_CONTEXT))?.items[0];
		if (!scheduled) throw new Error("Missing scheduled job");
		expect(
			await (await scheduleService.harness.conversation(scheduled.conversationId, BACKGROUND_CONTEXT))?.agent(
				BACKGROUND_CONTEXT,
			),
		).toMatchObject({
			model: { provider: "google-ai-ultra", modelId: "gemini-4-neon" },
			thinkingLevel: "high",
		});
	} finally {
		await ultraService?.close();
		await scheduleService?.close();
		vi.unstubAllEnvs();
		await rm(ultraDir, { recursive: true, force: true });
	}
});

// #33 Phase 1: shutting down must cancel active model work before releasing ownership.
it("closes during model execution without waiting for a final answer or sending one", async () => {
	const started = Promise.withResolvers<void>();
	const gate = Promise.withResolvers<void>();
	let signal: AbortSignal | undefined;
	faux.setResponses([
		async (_context, streamOptions) => {
			signal = streamOptions?.signal;
			signal?.addEventListener("abort", () => gate.resolve(), { once: true });
			started.resolve();
			await gate.promise;
			return fauxAssistantMessage("late answer");
		},
	]);
	await agent.submit({ chatGuid: "chat", guid: "in-flight", text: "hello" });
	await started.promise;
	try {
		await agent.close();
		expect(signal?.aborted).toBe(true);
		await expect(access(join(directory, "durable", "owner.lock"))).rejects.toMatchObject({ code: "ENOENT" });
		expect(send).not.toHaveBeenCalled();
	} finally {
		gate.resolve();
	}
});
