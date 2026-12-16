import type { Context } from "@earendil-works/chord/context";
import {
	AssistantEntry,
	type ConversationId,
	type Cursor,
	type DocumentReader,
	type EntryId,
	ResetEntry,
	type Storage,
	UserEntry,
} from "@earendil-works/pi-durable";
import { finalReplyText } from "../extensions/final-text.ts";
import { Deliveries } from "./replies.ts";

/** Group finals must account for each unsent answer. Acknowledging a list of IDs
 * with one unrelated paragraph would lose the very answers we want to protect. */
export function groupReply(text: string, pending: ReadonlyMap<string, string>) {
	if (!pending.size && !/^\[\[(keep|reply) /m.test(text)) return text;
	const blocks = text.split(/^\[\[(keep|reply) (#\d+|new)\]\][ \t]*$/gm);
	if (blocks[0].trim()) return;
	const parts = new Map<string, string>();
	let answered = false;
	for (let i = 1; i < blocks.length; i += 3) {
		const key = blocks[i + 1].replace(/^#/, "");
		const body = blocks[i + 2].trim();
		if (parts.has(key) || (key !== "new" && !pending.has(key))) return;
		const keep = blocks[i] === "keep";
		if (keep && body) return;
		const value = keep ? pending.get(key) : body;
		// A composite draft needs fresh reconciliation. Never expand nested delivery directives.
		if (!value || /^\s*\[\[(keep|reply) /m.test(value)) return;
		parts.set(key, value);
		if (!keep) answered = true;
	}
	// Merely copying every old draft leaves the new message unanswered.
	if (!answered) return;
	const ordered = new Set<string>();
	for (const key of [...pending.keys()].sort((a, b) => Number(a) - Number(b))) {
		const part = parts.get(key);
		if (!part) return;
		ordered.add(part);
	}
	const latest = parts.get("new");
	if (latest) ordered.add(latest);
	return [...ordered].join("\n\n");
}

/** A committed final may be visible to the next generation before the delivery poll
 * marks it held. Keep the originating group messages next to each draft in that view. */
export async function recentReplies(
	storage: Storage,
	read: DocumentReader,
	conversationId: ConversationId,
	context: Context,
	group: boolean,
) {
	const receipts = await read.snapshot(Deliveries, conversationId, context);
	const lines: string[] = [];
	const pending = new Map<string, string>();
	let cursor: Cursor | undefined;
	let draft: EntryId | undefined;
	pages: do {
		const page = await storage.scanEntries({ conversationId }, 100, cursor, context);
		for (const entry of page.items) {
			if (ResetEntry.is(entry)) break pages;
			if (draft && UserEntry.is(entry)) {
				const content = entry.model?.[0]?.content;
				if (typeof content === "string" && content.startsWith("[Group '"))
					lines.push(`- Input for #${draft}: ${JSON.stringify(content.slice(0, 300))}`);
			}
			if (!AssistantEntry.is(entry)) continue;
			const text = finalReplyText(entry.model?.[0]);
			if (!text) continue;
			const key = String(entry.id);
			const status = receipts?.answers[key] ?? receipts?.drafts?.[key]?.status ?? "unattempted";
			if (status === "sent") break pages;
			lines.push(`- #${key} ${status}: ${JSON.stringify(text.slice(0, 300))}`);
			draft = group && (status === "unattempted" || status === "held") ? entry.id : undefined;
			if (draft) pending.set(key, text);
			if (lines.length >= 10 && !draft) break pages;
		}
		cursor = page.next;
	} while (cursor);
	return { lines: lines.reverse(), pending };
}
