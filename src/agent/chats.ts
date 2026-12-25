import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import {
	type ConversationId,
	configure,
	defineDoc,
	type Harness,
	type ModelRef,
	UserEntry,
} from "@earendil-works/pi-durable";
import type { Settings } from "../config/settings.ts";
import { ModelRetry, outstanding, type RetryTask } from "./model-retry.ts";
import { activeRun, Runs } from "./run.ts";

/** `progress` and `interim` are the chat's /verbose and /interim choices; absent means follow `settings.json`. */
export type ChatRecord = {
	chatGuid: string;
	conversationId: ConversationId;
	progress?: boolean;
	interim?: boolean;
};

export const Chats = defineDoc<{ items: ChatRecord[] }>({
	kind: "imessage.chats",
	version: 1,
	scope: "session",
	initial: () => ({ items: [] }),
	checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 32,
});

export const WatchCursor = defineDoc<{ rowid?: number }>({
	kind: "imessage.watch-cursor",
	version: 1,
	scope: "session",
	initial: () => ({}),
	checkpointWhen: () => true,
});

export type AgentDefaults = { model: ModelRef; thinkingLevel?: ModelThinkingLevel };

export function progressEnabled(settings: Settings, chats: ChatRecord[], chatGuid: string) {
	return chats.find((chat) => chat.chatGuid === chatGuid)?.progress ?? settings.progressMessages;
}

export function interimEnabled(settings: Settings, chats: ChatRecord[], chatGuid: string) {
	return chats.find((chat) => chat.chatGuid === chatGuid)?.interim ?? settings.interimMessages;
}

/** Stores a chat's /verbose or /interim choice; `undefined` returns the chat to the global setting. */
export async function setChatSwitch(
	harness: Harness,
	chatGuid: string,
	name: "progress" | "interim",
	value: boolean | undefined,
) {
	await harness.commit(async (tx) => {
		const chats = await tx.doc(Chats);
		const index = chats.items.findIndex((item) => item.chatGuid === chatGuid);
		if (index < 0) throw new Error("Chat conversation is missing");
		const { [name]: _previous, ...rest } = chats.items[index];
		// Replace the record so the stored delta never carries an undefined value.
		chats.items.splice(index, 1, value === undefined ? rest : { ...rest, [name]: value });
	}, BACKGROUND_CONTEXT);
}

export type MessageInput = {
	chatGuid: string;
	/** Source message GUID or another stable key; Durable deduplicates by it. */
	guid: string;
	receivedAt?: number;
	text: string;
	sender?: string;
	service?: string;
	groupName?: string;
	replyTo?: string | null;
	/** Archived local paths; the model reads them on demand. */
	attachments?: string[];
};

export function formatInput(input: MessageInput) {
	let prefix = "";
	if (input.sender !== undefined) {
		if (input.chatGuid.includes(";+;"))
			prefix = `[Group '${input.groupName || "unnamed"}' from ${input.sender}] `;
		else prefix = `[${input.service === "SMS" ? "SMS" : "DM"} from ${input.sender}] `;
	}
	const reply = input.replyTo ? `[replying to: "${input.replyTo}"] ` : "";
	const files = (input.attachments ?? []).map((path) => `\n[Attachment: ${path}]`).join("");
	return `${prefix}${reply}${input.text}${files}`;
}

export async function chatConversation(harness: Harness, defaults: AgentDefaults, chatGuid: string) {
	const conversationId = await harness.commit(async (tx) => {
		const chats = await tx.doc(Chats);
		const existing = chats.items.find((chat) => chat.chatGuid === chatGuid);
		if (existing) return existing.conversationId;
		const conversation = await tx.createConversation({ ownership: { kind: "ownerless" } });
		await configure(tx, conversation.id, defaults);
		chats.items.push({ chatGuid, conversationId: conversation.id });
		return conversation.id;
	}, BACKGROUND_CONTEXT);
	const conversation = await harness.conversation(conversationId, BACKGROUND_CONTEXT);
	if (!conversation) throw new Error("Chat conversation is missing");
	return conversation;
}

export async function submitMessage(
	harness: Harness,
	defaults: AgentDefaults,
	input: MessageInput,
	retry?: RetryTask,
) {
	// Snapshot before awaiting: callers may reuse their input object.
	const { guid, chatGuid } = input;
	const now = Date.now();
	const receivedAt = Math.min(input.receivedAt ?? now, now);
	const content = formatInput(input);
	if (!input.chatGuid.trim() || !guid.trim() || (!input.text.trim() && !input.attachments?.length))
		throw new Error("Chat GUID, message GUID and content are required");
	const conversation = await chatConversation(harness, defaults, input.chatGuid);
	const log = {
		type: "write",
		requestId: guid,
		entry: { kind: UserEntry.kind, model: [{ role: "user", content, timestamp: Date.now() }] },
	} as const;
	if (!retry) return conversation.submit(log, BACKGROUND_CONTEXT);
	const message = { type: "input", content, requestId: guid, whenBusy: "steer" } as const;
	const run = activeRun((await harness.snapshot(Runs, BACKGROUND_CONTEXT))?.items, conversation.id);
	const target = run && (await harness.conversation(run.conversationId, BACKGROUND_CONTEXT));
	if (!target) {
		const id = await conversation.commit(async (tx) => {
			const existing = await tx.submissionByRequest(conversation.id, guid);
			if (existing) return conversation.admit(tx, message);
			const doc = await tx.doc(ModelRetry, conversation.id);
			const previous = await outstanding(tx, conversation.id);

			const id = await conversation.admit(tx, message);
			if (previous) {
				// If input queues while a continuation is answering, its settlement
				// determines whether the queued message starts a fresh retry window.
				if (previous.continuation)
					previous.inputs.push({ id: previous.continuation, receivedAt: previous.inputs[0].receivedAt });
				previous.inputs.push({ id, receivedAt });
				delete previous.continuation;
			} else {
				const task = await tx.createTask(
					retry,
					{ chatGuid },
					{ ownership: { kind: "conversation" }, background: true },
				);
				doc.pending = { task, inputs: [{ id, receivedAt }] };
			}
			return id;
		}, BACKGROUND_CONTEXT);
		const submission = await harness.submission(id, BACKGROUND_CONTEXT);
		if (!submission) throw new Error("Missing chat submission");
		return submission;
	}
	// During a run, the chat has one place where work happens; its own conversation keeps the record.
	const submission = await target.submit(message, BACKGROUND_CONTEXT);
	await conversation.submit(log, BACKGROUND_CONTEXT);
	return submission;
}
