import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";

export type IncomingMessage = {
	rowid: number;
	receivedAt?: number;
	guid: string;
	chatGuid: string;
	text: string;
	sender: string;
	service: string;
	groupName: string;
	replyTo: string | null;
	attachments: string[];
};
type Row = {
	rowid: number;
	guid: string;
	chatGuid: string | null;
	text: string | null;
	attributedBody: Buffer | null;
	sender: string | null;
	service: string | null;
	groupName: string | null;
	replyGuid: string | null;
	isFromMe: number;
	reaction: number | null;
	date: number | null;
	hasAttachments: number | null;
};
const INCOMPLETE_GRACE_MS = 20_000;
export const defaultDatabasePath = join(homedir(), "Library", "Messages", "chat.db");

export function decodeMessageText(row: { text: string | null; attributedBody: Buffer | null }): {
	text: string;
	unparseable: boolean;
} {
	// Messages inserts U+FFFC as an inline attachment placeholder; it is not user text.
	const clean = (value: string) => value.replaceAll("\uFFFC", "").trim();
	const direct = row.text ? clean(row.text) : "";
	if (direct) return { text: direct, unparseable: false };
	const blob = row.attributedBody;
	if (!blob || blob.length === 0) return { text: "", unparseable: false };
	const marker = blob.indexOf("NSString");
	if (marker < 0) return { text: "", unparseable: true };
	let position = blob.indexOf(0x2b, marker + 8) + 1;
	if (position <= 0 || position >= blob.length) return { text: "", unparseable: true };
	let length = blob[position++];
	if (length >= 0x80) {
		if (length === 0x81) {
			if (position + 2 > blob.length) return { text: "", unparseable: true };
			length = blob.readUInt16LE(position);
			position += 2;
		} else if (length === 0x82) {
			if (position + 4 > blob.length) return { text: "", unparseable: true };
			length = blob.readUInt32LE(position);
			position += 4;
		} else if (length === 0x83) {
			if (position + 8 > blob.length) return { text: "", unparseable: true };
			const bigLength = blob.readBigUInt64LE(position);
			position += 8;
			if (bigLength > BigInt(blob.length - position)) return { text: "", unparseable: true };
			length = Number(bigLength);
		} else {
			return { text: "", unparseable: true };
		}
	}
	if (position + length > blob.length) return { text: "", unparseable: true };
	return {
		text: clean(blob.subarray(position, position + length).toString("utf8")),
		unparseable: false,
	};
}

export function resolveMessageText(row: { text: string | null; attributedBody: Buffer | null }): string {
	return decodeMessageText(row).text;
}

export function createWatcher(options: {
	dbPath: string;
	cursor?: number;
	intervalMs?: number;
	accept(message: IncomingMessage): Promise<void>;
	saveCursor(rowid: number): Promise<void>;
	onError(error: unknown): void;
}) {
	const db = new Database(options.dbPath, { readonly: true, fileMustExist: true });
	let cursor: number;
	try {
		const maximum = (
			db.prepare("SELECT COALESCE(MAX(ROWID),0) AS value FROM message").get() as { value: number }
		).value;
		cursor = options.cursor ?? maximum;
		if (!Number.isSafeInteger(cursor) || cursor < 0 || cursor > maximum)
			throw new Error("Messages cursor is invalid or ahead of the database; reconcile it before starting");
	} catch (error) {
		db.close();
		throw error;
	}
	let stopped = false;
	let started = false;
	let closing: Promise<void> | undefined;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let pending: Promise<void> | undefined;
	let deferred: { rowid: number; since: number } | undefined;
	async function readPage() {
		const rows = db
			.prepare(`SELECT m.ROWID AS rowid,m.guid,m.text,m.attributedBody,
			m.is_from_me AS isFromMe,m.associated_message_type AS reaction,m.service,m.date,
			m.cache_has_attachments AS hasAttachments,
			m.thread_originator_guid AS replyGuid,h.id AS sender,c.guid AS chatGuid,c.display_name AS groupName
			FROM message m LEFT JOIN handle h ON h.ROWID=m.handle_id
			LEFT JOIN chat_message_join j ON j.message_id=m.ROWID LEFT JOIN chat c ON c.ROWID=j.chat_id
			WHERE m.ROWID>? ORDER BY m.ROWID LIMIT 200`)
			.all(cursor) as Row[];
		for (const row of rows) {
			if (stopped) break;
			if (!row.isFromMe && !row.reaction) {
				const attachmentRows = db
					.prepare(`SELECT a.filename FROM attachment a
					JOIN message_attachment_join j ON j.attachment_id=a.ROWID WHERE j.message_id=?`)
					.all(row.rowid) as { filename: string | null }[];
				const attachmentPaths = attachmentRows.flatMap(({ filename }) =>
					// Link-preview and iMessage app payload plists carry nothing a model can read; the text already
					// holds the URL. Messages may record one in a transient transcoder directory and delete the
					// file, so archiving it would hold this row forever.
					filename && !filename.endsWith(".pluginPayloadAttachment")
						? [filename.replace(/^~(?=\/)/, homedir())]
						: [],
				);
				const reply = row.replyGuid
					? (db.prepare("SELECT text,attributedBody FROM message WHERE guid=?").get(row.replyGuid) as
							| Row
							| undefined)
					: undefined;
				const text = resolveMessageText(row);
				const now = Date.now();
				const waitedMs = deferred?.rowid === row.rowid ? now - deferred.since : undefined;
				// Messages can point an untransferred attachment at imagent TemporaryItems before download or
				// leave it missing permanently; keep retrying through the grace window, then drop missing files.
				const attachments =
					waitedMs !== undefined && waitedMs >= INCOMPLETE_GRACE_MS
						? attachmentPaths.filter((path) => existsSync(path))
						: attachmentPaths;
				const unreadableAttachments = attachmentPaths.length - attachments.length;
				// Messages may commit a message row before chat_message_join, body or attachment joins; hold
				// the cursor briefly so the next poll can pick up the finished row, then skip on timeout.
				const details = {
					rowid: row.rowid,
					guid: row.guid,
					chat: row.chatGuid,
					textChars: text.length,
					attributedBodyBytes: row.attributedBody?.length ?? 0,
					attachmentRows: attachmentRows.length,
					attachments: attachments.length,
					// Messages stores nanoseconds since 2001-01-01; zero or missing means unknown.
					ageMs: row.date ? now - (row.date / 1e6 + 978_307_200_000) : null,
				};
				const missingContent = !text && !attachments.length;
				const missingAttachments = Boolean(row.hasAttachments) && attachmentRows.length === 0;
				const incompleteReason = !row.chatGuid
					? "no-chat"
					: missingContent
						? "no-content"
						: missingAttachments
							? "no-attachments"
							: null;
				if (incompleteReason && (waitedMs === undefined || waitedMs < INCOMPLETE_GRACE_MS)) {
					if (waitedMs === undefined) {
						deferred = { rowid: row.rowid, since: now };
						console.log(new Date(now).toISOString(), "Messages row deferred", {
							reason: incompleteReason,
							...details,
						});
					}
					break;
				}
				const logDetails = waitedMs !== undefined ? { ...details, waitedMs } : details;
				if (!row.chatGuid || missingContent)
					console.warn(new Date(now).toISOString(), "Messages row skipped", {
						reason: !row.chatGuid
							? "no-chat"
							: unreadableAttachments > 0
								? "unreadable-attachments"
								: "no-content",
						...logDetails,
					});
				else {
					if (unreadableAttachments > 0)
						console.warn(new Date(now).toISOString(), "Messages row attachments skipped", {
							unreadableAttachments,
							...logDetails,
						});
					try {
						await options.accept({
							...(details.ageMs === null ? {} : { receivedAt: Math.floor(now - details.ageMs) }),
							rowid: row.rowid,
							guid: row.guid,
							chatGuid: row.chatGuid,
							text,
							sender: row.sender ?? "unknown",
							service: row.service ?? "iMessage",
							groupName: row.groupName ?? "",
							replyTo: reply ? resolveMessageText(reply) : null,
							attachments,
						});
					} catch (error) {
						if ((error as NodeJS.ErrnoException)?.code === "ENOENT" && attachments.length > 0) {
							if (deferred?.rowid !== row.rowid) {
								deferred = { rowid: row.rowid, since: now };
								console.log(new Date(now).toISOString(), "Messages row deferred", {
									reason: "unreadable-attachments",
									...details,
								});
							}
						}
						throw error;
					}
					console.log(new Date(now).toISOString(), "Messages row accepted", logDetails);
				}
			}
			await options.saveCursor(row.rowid);
			cursor = row.rowid;
			if (deferred?.rowid === row.rowid) deferred = undefined;
		}
	}
	function poll() {
		if (stopped) return Promise.resolve();
		pending ??= readPage().finally(() => {
			pending = undefined;
		});
		return pending;
	}
	function tick() {
		void poll()
			.catch(options.onError)
			.finally(() => {
				if (!stopped) timer = setTimeout(tick, options.intervalMs ?? 2000);
			});
	}
	return {
		get cursor() {
			return cursor;
		},
		poll,
		start() {
			if (stopped || started) return;
			started = true;
			tick();
		},
		stop() {
			stopped = true;
			clearTimeout(timer);
			closing ??= (async () => {
				await pending?.catch(() => {});
				db.close();
			})();
			return closing;
		},
	};
}
