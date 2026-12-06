import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { type ConversationId, configure, defineDoc, type Harness } from "@earendil-works/pi-durable";
import type { AgentDefaults } from "./chats.ts";

/** Retained metadata for read-only inspection of historical isolated conversations. */
export const Sessions = defineDoc<{
	items: {
		key: string;
		label: string;
		conversationId: ConversationId;
		chatGuid: string;
		deliver: boolean;
		chat?: ConversationId;
	}[];
}>({
	kind: "imessage.sessions",
	version: 1,
	scope: "session",
	initial: () => ({ items: [] }),
	checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 32,
});

/** Explicit health checks create a fresh tool-less conversation each time and never deliver to a chat. */
export async function submitHealth(harness: Harness, defaults: AgentDefaults) {
	const key = JSON.stringify(["health", "model-health"]);
	const id = await harness.commit(async (tx) => {
		const sessions = await tx.doc(Sessions);
		const id = (await tx.createConversation({ ownership: { kind: "ownerless" } })).id;
		await configure(tx, id, {
			...defaults,
			extensions: [],
			tools: [],
			instructions: "Reply OK. Do not use tools.",
		});
		const found = sessions.items.find((item) => item.key === key);
		if (found) found.conversationId = id;
		else
			sessions.items.push({
				key,
				label: "model-health",
				conversationId: id,
				chatGuid: "health",
				deliver: false,
			});
		return id;
	}, BACKGROUND_CONTEXT);
	const conversation = await harness.conversation(id, BACKGROUND_CONTEXT);
	if (!conversation) throw new Error("Model health conversation missing");
	return conversation.submit(
		{ type: "input", content: "Reply OK.", requestId: crypto.randomUUID(), whenBusy: "followUp" },
		BACKGROUND_CONTEXT,
	);
}
