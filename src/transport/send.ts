/**
 * Send iMessages via macOS Messages.app AppleScript.
 *
 *   ┌──────────┐   AppleScript    ┌──────────────┐
 *   │ send.ts  │ ───────────────> │ Messages.app │
 *   └──────────┘                  └──────────────┘
 *
 * Supports DM (buddy), group chat (chat id), and SMS targets.
 * Check Messages.app environment before first send with checkEnvironment().
 *
 * Attachment sends stage the file into ~/Library/Messages/Attachments/pi-imessage/
 * because Messages.app's imagent helper is sandboxed and cannot read arbitrary
 * paths (e.g. ~/.pi/..., ~/dotfile/...); staged copies are then verified against
 * chat.db so we surface real failures instead of trusting AppleScript's ack.
 */

import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { accessSync, constants } from "node:fs";
import { copyFile, mkdir, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, extname, join } from "node:path";
import { promisify } from "node:util";
import Database from "better-sqlite3";
import type { Settings } from "../config/settings.ts";
import {
	type DeliveryFailureKind,
	readDeliveryErrorMeta,
	sendRichTextMessage,
	stripRichMarkdown,
	tagDeliveryError,
} from "./rich-text.ts";
import { decodeMessageText } from "./watch.ts";

type RichTextSettings = Settings["richText"];

const execFileAsync = promisify(execFile);
const SCRIPT_TIMEOUT_MS = 30_000;
const ATTACHMENT_VERIFY_TIMEOUT_MS = 30_000;
const ATTACHMENT_VERIFY_POLL_MS = 500;
const MESSAGES_APP_PATH = "/System/Applications/Messages.app";
const CHAT_DB_PATH = join(homedir(), "Library", "Messages", "chat.db");

// ── AppleScript helpers ───────────────────────────────────────────────────────

/** Escape special characters for AppleScript string literals. */
function escapeAppleScript(str: string): string {
	return str
		.replace(/\0/g, "�")
		.replace(/\\/g, "\\\\")
		.replace(/"/g, '\\"')
		.replace(/\n/g, "\\n")
		.replace(/\r/g, "\\r")
		.replace(/\t/g, "\\t");
}

/**
 * Build the AppleScript for sending a text message.
 *
 * chatGuid format (from iMessage database):
 *   "iMessage;-;+1234567890"    → DM   → send via buddy
 *   "iMessage;+;chat123..."     → group → send via chat id
 *   "SMS;-;+1234567890"         → SMS   → send via buddy
 */
function buildSendScript(chatGuid: string, text: string): string {
	const escapedText = escapeAppleScript(text);
	const parts = chatGuid.split(";");
	const isGroup = parts[1] === "+";

	if (isGroup) {
		const escapedChatId = escapeAppleScript(chatGuid);
		return `tell application "${MESSAGES_APP_PATH}"
	set targetChat to chat id "${escapedChatId}"
	send "${escapedText}" to targetChat
end tell`;
	}

	const recipient = escapeAppleScript(parts[2] ?? "");
	return `tell application "${MESSAGES_APP_PATH}"
	set targetService to 1st service whose service type = iMessage
	set targetBuddy to buddy "${recipient}" of targetService
	send "${escapedText}" to targetBuddy
end tell`;
}

/** Build AppleScript for sending a local file attachment. */
function buildSendAttachmentScript(chatGuid: string, filePath: string): string {
	const escapedPath = escapeAppleScript(filePath);
	const parts = chatGuid.split(";");
	const isGroup = parts[1] === "+";

	if (isGroup) {
		const escapedChatId = escapeAppleScript(chatGuid);
		return `tell application "${MESSAGES_APP_PATH}"
	set targetChat to chat id "${escapedChatId}"
	send POSIX file "${escapedPath}" to targetChat
end tell`;
	}

	const recipient = escapeAppleScript(parts[2] ?? "");
	return `tell application "${MESSAGES_APP_PATH}"
	set targetService to 1st service whose service type = iMessage
	set targetBuddy to buddy "${recipient}" of targetService
	send POSIX file "${escapedPath}" to targetBuddy
end tell`;
}

// ── Attachment staging & verification ─────────────────────────────────────────

/**
 * Copy an attachment into a location the sandboxed imagent process is allowed
 * to read. Paths under ~/Library/Messages/Attachments/ are proven-good; paths
 * under ~/.pi/... or ~/dotfile/... get rejected by TCC (Operation not permitted),
 * which shows up as transfer_state=6 / is_sent=0 in chat.db.
 *
 * Returns the staged path; caller is responsible for cleanup after send.
 */
export function sanitizedAttachmentName(filePath: string): string {
	const ext = extname(filePath);
	const base = basename(filePath, ext)
		.replace(/[^A-Za-z0-9._-]/g, "_")
		.slice(0, 40);
	return `${base}${ext}`;
}

async function stageAttachment(
	sourcePath: string,
	attachmentsRoot: string,
): Promise<{ stagedPath: string; cleanup: () => Promise<void> }> {
	// If the source is already inside the Attachments root, imagent can read it.
	if (sourcePath.startsWith(`${attachmentsRoot}/`)) {
		return { stagedPath: sourcePath, cleanup: async () => {} };
	}

	const stagingDirectory = join(attachmentsRoot, "pi-imessage");
	await mkdir(stagingDirectory, { recursive: true, mode: 0o755 });
	const stagedPath = join(
		stagingDirectory,
		`${Date.now()}-${randomUUID().slice(0, 8)}-${sanitizedAttachmentName(sourcePath)}`,
	);
	await copyFile(sourcePath, stagedPath);
	return {
		stagedPath,
		cleanup: async () => {
			try {
				await unlink(stagedPath);
			} catch {
				// best-effort; Messages may still hold a handle
			}
		},
	};
}

interface AttachmentStatus {
	attachmentId: number | null;
	transferState: number | null;
	isSent: number | null;
	error: number | null;
}

/** Poll chat.db until the staged attachment finishes transferring (or times out). */
async function verifyAttachmentSent(
	stagedPath: string,
	timeoutMs: number,
	dbPath: string,
): Promise<AttachmentStatus & { ok: boolean; detail: string }> {
	const stagedBase = basename(stagedPath);
	// filename in chat.db can be stored as absolute path or "~/Library/Messages/Attachments/...",
	// so match on the unique basename we generated (Date.now() + UUID prefix).
	const sql = `SELECT a.ROWID AS attachment_id, a.transfer_state, m.is_sent, m.error
		FROM attachment a
		LEFT JOIN message_attachment_join j ON j.attachment_id = a.ROWID
		LEFT JOIN message m ON m.ROWID = j.message_id
		WHERE a.filename LIKE '%${stagedBase.replace(/'/g, "''")}'
		ORDER BY a.ROWID DESC
		LIMIT 1;`;

	const deadline = Date.now() + timeoutMs;
	let last: AttachmentStatus = { attachmentId: null, transferState: null, isSent: null, error: null };

	while (Date.now() < deadline) {
		try {
			const { stdout } = await execFileAsync("sqlite3", ["-json", dbPath, sql], { timeout: 5_000 });
			const rows = stdout.trim() ? (JSON.parse(stdout) as Array<Record<string, number | null>>) : [];
			const row = rows[0];
			if (row) {
				last = {
					attachmentId: (row.attachment_id as number) ?? null,
					transferState: (row.transfer_state as number) ?? null,
					isSent: (row.is_sent as number) ?? null,
					error: (row.error as number) ?? null,
				};
				// transfer_state: 5 = transferred, 6 = failed, other = in-progress/pending
				if (last.transferState === 5 && last.isSent === 1) {
					return {
						ok: true,
						detail: `attachment_id=${last.attachmentId} transfer_state=5 is_sent=1`,
						...last,
					};
				}
				if (last.transferState === 6) {
					return {
						ok: false,
						detail: `imagent rejected file (transfer_state=6, is_sent=${last.isSent}, error=${last.error}) — likely TCC/sandbox denial`,
						...last,
					};
				}
				if (last.error && last.error !== 0) {
					return {
						ok: false,
						detail: `message error=${last.error} transfer_state=${last.transferState} is_sent=${last.isSent}`,
						...last,
					};
				}
			}
		} catch (err) {
			// ignore transient sqlite lock errors; try again
			void err;
		}
		await new Promise((r) => setTimeout(r, ATTACHMENT_VERIFY_POLL_MS));
	}

	return {
		ok: false,
		detail: `timeout after ${timeoutMs}ms (attachment_id=${last.attachmentId} transfer_state=${last.transferState} is_sent=${last.isSent} error=${last.error})`,
		...last,
	};
}

// ── Environment check ─────────────────────────────────────────────────────────

/** Check Messages.app is running and iMessage is signed in. */
export async function checkEnvironment(): Promise<void> {
	// 1. Check Messages.app process
	try {
		await execFileAsync("pgrep", ["-x", "Messages"], { timeout: 5_000 });
	} catch {
		throw new Error("Messages.app is not running");
	}

	// 2. Check Full Disk Access (required to read chat.db)
	try {
		accessSync(CHAT_DB_PATH, constants.R_OK);
	} catch {
		throw new Error(
			`Cannot read ${CHAT_DB_PATH} — grant Full Disk Access to your terminal in System Settings > Privacy & Security > Full Disk Access`,
		);
	}

	// 3. Check iMessage has active accounts
	const script = `tell application "${MESSAGES_APP_PATH}"
	try
		set accountList to every account
		if (count of accountList) is 0 then return "no_accounts"
		repeat with acct in accountList
			if enabled of acct is true then return "active"
		end repeat
		return "inactive"
	on error errorMessage number errorNumber
		return "error " & errorNumber & ": " & errorMessage
	end try
end tell`;

	try {
		const { stdout } = await execFileAsync("osascript", ["-e", script], { timeout: 5_000 });
		const status = stdout.trim();
		if (status !== "active") {
			console.warn(
				`[send] iMessage account status check returned ${status}; continuing so the watchdog can diagnose send failures`,
			);
		}
	} catch (error) {
		console.warn(
			`[send] failed to check iMessage status; continuing so the watchdog can diagnose send failures: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

// ── Failure classification & chat.db verification ─────────────────────────────

export type { DeliveryFailureKind };

const PRE_SEND_NODE_CODES = new Set(["ENOENT", "EACCES", "EAGAIN", "ENOMEM", "EMFILE", "ENFILE"]);
// LaunchServices / AppleEvents errors thrown before Messages.app accepts a send.
const PRE_SEND_APPLESCRIPT_CODES = new Set([
	-10827, -10810, -10811, -10813, -10814, -10822, -10823, -600, -1743, -1708,
]);

export function classifySendError(error: unknown): {
	kind: DeliveryFailureKind;
	message: string;
	stagedName?: string;
	maxAttempts?: number;
} {
	const meta = readDeliveryErrorMeta(error);
	const record =
		error && typeof error === "object"
			? (error as { code?: unknown; killed?: unknown; stderr?: unknown })
			: {};
	const message = error instanceof Error ? error.message : String(error);
	const stderr = typeof record.stderr === "string" ? record.stderr : "";
	const detail = [typeof record.code === "string" ? record.code : "", message, stderr]
		.filter(Boolean)
		.join(" ");
	if (meta?.kind) {
		return {
			kind: meta.kind,
			message,
			...(meta.stagedName ? { stagedName: meta.stagedName } : {}),
			...(meta.maxAttempts !== undefined ? { maxAttempts: meta.maxAttempts } : {}),
		};
	}
	if (!record.killed && typeof record.code === "string" && PRE_SEND_NODE_CODES.has(record.code)) {
		return {
			kind: "pre_send",
			message,
			...(meta?.stagedName ? { stagedName: meta.stagedName } : {}),
			...(meta?.maxAttempts !== undefined ? { maxAttempts: meta.maxAttempts } : {}),
		};
	}
	if (!record.killed) {
		for (const match of detail.matchAll(/\((-?\d+)\)|(?:error|number|Code=)\s*(-?\d+)\b/gi)) {
			const code = Number(match[1] ?? match[2]);
			if (!Number.isSafeInteger(code)) continue;
			if (PRE_SEND_APPLESCRIPT_CODES.has(code) || (code >= -10669 && code <= -10660)) {
				return {
					kind: "pre_send",
					message,
					...(meta?.stagedName ? { stagedName: meta.stagedName } : {}),
					...(meta?.maxAttempts !== undefined ? { maxAttempts: meta.maxAttempts } : {}),
				};
			}
			if (code === -1728) {
				return {
					kind: "pre_send",
					message,
					maxAttempts: meta?.maxAttempts ?? 3,
					...(meta?.stagedName ? { stagedName: meta.stagedName } : {}),
				};
			}
		}
	}
	return {
		kind: "uncertain",
		message,
		...(meta?.stagedName ? { stagedName: meta.stagedName } : {}),
		...(meta?.maxAttempts !== undefined ? { maxAttempts: meta.maxAttempts } : {}),
	};
}

export function normalizeOutgoingText(text: string): string {
	return text.replace(/\0/g, "\uFFFD").replaceAll("\uFFFC", "").replace(/\r\n?/g, "\n").trim();
}

export type VerifyOutcome =
	| { outcome: "sent"; matchedRowId: number; matchedAttachmentId?: number }
	| { outcome: "pending"; reason: string }
	| { outcome: "unsent" }
	| { outcome: "ambiguous"; reason: string };

export interface DeliveryInspector {
	baseline(): { messageRowId: number; attachmentRowId: number };
	verifyText(input: {
		chatGuid: string;
		text: string;
		baselineRowId: number;
		richMarkdown?: boolean;
		claimedRowIds: ReadonlySet<number>;
		reservedUnclaimedCount: number;
	}): VerifyOutcome;
	verifyAttachment(input: {
		chatGuid: string;
		filePath: string;
		baselineRowId: number;
		baselineAttachmentId?: number;
		stagedName?: string;
		claimedRowIds: ReadonlySet<number>;
		claimedAttachmentIds: ReadonlySet<number>;
		reservedUnclaimedCount: number;
	}): VerifyOutcome;
	close(): void;
}

function tableColumns(db: Database.Database, table: string): Set<string> {
	const rows = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
	return new Set(rows.map((row) => row.name));
}

export function openDeliveryInspector(dbPath: string): DeliveryInspector {
	const db = new Database(dbPath, { readonly: true, fileMustExist: true });
	const messageCols = tableColumns(db, "message");
	const attachmentCols = tableColumns(db, "attachment");
	const hasIsSent = messageCols.has("is_sent");
	const hasError = messageCols.has("error");
	const hasReaction = messageCols.has("associated_message_type");
	const hasAttachmentsFlag = messageCols.has("cache_has_attachments");
	const hasTransferState = attachmentCols.has("transfer_state");
	const hasTransferName = attachmentCols.has("transfer_name");

	const selectMessageCols = [
		"m.ROWID AS rowid",
		"m.text AS text",
		"m.attributedBody AS attributedBody",
		hasIsSent ? "COALESCE(m.is_sent, 1) AS isSent" : "1 AS isSent",
		hasError ? "COALESCE(m.error, 0) AS error" : "0 AS error",
		hasReaction ? "COALESCE(m.associated_message_type, 0) AS reaction" : "0 AS reaction",
		hasAttachmentsFlag ? "COALESCE(m.cache_has_attachments, 0) AS hasAttachments" : "0 AS hasAttachments",
		"c.guid AS chatGuid",
		"(SELECT COUNT(*) FROM message_attachment_join maj WHERE maj.message_id = m.ROWID) AS attachmentCount",
	].join(", ");

	const selectAttachmentCols = [
		"m.ROWID AS messageRowId",
		"a.ROWID AS attachmentId",
		"a.filename AS filename",
		hasTransferName ? "a.transfer_name AS transferName" : "NULL AS transferName",
		hasTransferState ? "COALESCE(a.transfer_state, 5) AS transferState" : "5 AS transferState",
		hasIsSent ? "COALESCE(m.is_sent, 1) AS isSent" : "1 AS isSent",
		hasError ? "COALESCE(m.error, 0) AS error" : "0 AS error",
		"c.guid AS chatGuid",
	].join(", ");

	return {
		baseline() {
			const message = db.prepare("SELECT COALESCE(MAX(ROWID), 0) AS value FROM message").get() as {
				value: number;
			};
			const attachment = db.prepare("SELECT COALESCE(MAX(ROWID), 0) AS value FROM attachment").get() as {
				value: number;
			};
			return { messageRowId: message.value, attachmentRowId: attachment.value };
		},
		verifyText(input) {
			const rows = db
				.prepare(
					`SELECT ${selectMessageCols}
					FROM message m
					LEFT JOIN chat_message_join j ON j.message_id = m.ROWID
					LEFT JOIN chat c ON c.ROWID = j.chat_id
					WHERE m.is_from_me = 1 AND m.ROWID > ?
					ORDER BY m.ROWID ASC`,
				)
				.all(input.baselineRowId) as {
				rowid: number;
				text: string | null;
				attributedBody: Buffer | null;
				isSent: number;
				error: number;
				reaction: number;
				hasAttachments: number;
				chatGuid: string | null;
				attachmentCount: number;
			}[];

			const candidates = new Set([normalizeOutgoingText(input.text)]);
			if (input.richMarkdown) {
				const stripped = normalizeOutgoingText(stripRichMarkdown(input.text));
				if (stripped) candidates.add(stripped);
			}

			const sentRows: number[] = [];
			const inFlightRows: number[] = [];
			for (const row of rows) {
				if (row.reaction !== 0) continue;
				if (!row.chatGuid) return { outcome: "pending", reason: "incomplete_outgoing_row" };
				if (row.chatGuid !== input.chatGuid) continue;
				if (input.claimedRowIds.has(row.rowid)) continue;
				if (
					row.text === null &&
					(!row.attributedBody || row.attributedBody.length === 0) &&
					row.hasAttachments === 0 &&
					row.attachmentCount === 0
				) {
					return { outcome: "pending", reason: "incomplete_outgoing_row" };
				}
				const decoded = decodeMessageText(row);
				if (decoded.unparseable && row.attachmentCount === 0) {
					return { outcome: "ambiguous", reason: "unparseable_attributed_body" };
				}
				const normalized = normalizeOutgoingText(decoded.text);
				if (!normalized || !candidates.has(normalized)) continue;
				if (row.isSent === 1 && row.error === 0) sentRows.push(row.rowid);
				else if (row.isSent === 0 && row.error === 0) inFlightRows.push(row.rowid);
			}

			if (input.reservedUnclaimedCount > 0) {
				if (sentRows.length > input.reservedUnclaimedCount) {
					return { outcome: "sent", matchedRowId: sentRows[input.reservedUnclaimedCount] };
				}
				if (sentRows.length > 0 || inFlightRows.length > 0) {
					return { outcome: "ambiguous", reason: "duplicate_text_overlap" };
				}
				return { outcome: "unsent" };
			}
			if (sentRows.length > 0) return { outcome: "sent", matchedRowId: sentRows[0] };
			if (inFlightRows.length > 0) return { outcome: "pending", reason: "messages_in_flight" };
			return { outcome: "unsent" };
		},
		verifyAttachment(input) {
			const incompleteRows = db
				.prepare(
					`SELECT ${selectMessageCols}
					FROM message m
					LEFT JOIN chat_message_join j ON j.message_id = m.ROWID
					LEFT JOIN chat c ON c.ROWID = j.chat_id
					WHERE m.is_from_me = 1 AND m.ROWID > ?
					ORDER BY m.ROWID ASC`,
				)
				.all(input.baselineRowId) as {
				rowid: number;
				reaction: number;
				hasAttachments: number;
				chatGuid: string | null;
				attachmentCount: number;
			}[];
			for (const row of incompleteRows) {
				if (row.reaction !== 0) continue;
				if (!row.chatGuid) return { outcome: "pending", reason: "incomplete_attachment_row" };
				if (row.chatGuid === input.chatGuid && row.hasAttachments !== 0 && row.attachmentCount === 0) {
					return { outcome: "pending", reason: "incomplete_attachment_row" };
				}
			}

			const baselineAttId = input.baselineAttachmentId ?? 0;
			const rows = db
				.prepare(
					`SELECT ${selectAttachmentCols}
					FROM message m
					JOIN message_attachment_join maj ON maj.message_id = m.ROWID
					JOIN attachment a ON a.ROWID = maj.attachment_id
					LEFT JOIN chat_message_join j ON j.message_id = m.ROWID
					LEFT JOIN chat c ON c.ROWID = j.chat_id
					WHERE m.is_from_me = 1 AND (m.ROWID > ? OR a.ROWID > ?)
					ORDER BY a.ROWID ASC`,
				)
				.all(input.baselineRowId, baselineAttId) as {
				messageRowId: number;
				attachmentId: number;
				filename: string | null;
				transferName: string | null;
				transferState: number;
				isSent: number;
				error: number;
				chatGuid: string | null;
			}[];

			const originalName = basename(input.filePath);
			const stagedSuffix = `-${sanitizedAttachmentName(input.filePath)}`;
			const matchesName = (filename: string | null, transferName: string | null) => {
				const fileBase = filename ? basename(filename) : "";
				if (input.stagedName) {
					return fileBase === input.stagedName || transferName === input.stagedName;
				}
				return (
					fileBase === originalName ||
					transferName === originalName ||
					fileBase.endsWith(stagedSuffix) ||
					(transferName?.endsWith(stagedSuffix) ?? false)
				);
			};

			const sentRows: { messageRowId: number; attachmentId: number }[] = [];
			const inFlightRows: { messageRowId: number; attachmentId: number }[] = [];
			for (const row of rows) {
				if (row.chatGuid !== input.chatGuid) continue;
				if (input.claimedRowIds.has(row.messageRowId) || input.claimedAttachmentIds.has(row.attachmentId))
					continue;
				if (!matchesName(row.filename, row.transferName)) continue;
				if (row.transferState === 5 && row.isSent === 1 && row.error === 0) {
					sentRows.push({ messageRowId: row.messageRowId, attachmentId: row.attachmentId });
				} else if (row.transferState !== 6 && row.error === 0) {
					inFlightRows.push({ messageRowId: row.messageRowId, attachmentId: row.attachmentId });
				}
			}

			const effectiveReserved = input.stagedName ? 0 : input.reservedUnclaimedCount;
			if (effectiveReserved > 0) {
				if (sentRows.length > effectiveReserved) {
					const match = sentRows[effectiveReserved];
					return {
						outcome: "sent",
						matchedRowId: match.messageRowId,
						matchedAttachmentId: match.attachmentId,
					};
				}
				if (sentRows.length > 0 || inFlightRows.length > 0) {
					return { outcome: "ambiguous", reason: "duplicate_attachment_overlap" };
				}
				return { outcome: "unsent" };
			}
			if (sentRows.length > 0) {
				return {
					outcome: "sent",
					matchedRowId: sentRows[0].messageRowId,
					matchedAttachmentId: sentRows[0].attachmentId,
				};
			}
			if (inFlightRows.length > 0) {
				return { outcome: "pending", reason: "attachment_transfer_in_progress" };
			}
			return { outcome: "unsent" };
		},
		close() {
			db.close();
		},
	};
}

// ── Public API ────────────────────────────────────────────────────────────────

export interface MessageSender {
	sendMessage(chatGuid: string, text: string, richText?: RichTextSettings): Promise<void>;
	sendAttachment(chatGuid: string, filePath: string): Promise<void>;
}

export function createMessageSender(
	options: { attachmentsRoot?: string; dbPath?: string } = {},
): MessageSender {
	const attachmentsRoot = options.attachmentsRoot ?? join(homedir(), "Library", "Messages", "Attachments");
	const dbPath = options.dbPath ?? CHAT_DB_PATH;
	return {
		async sendMessage(chatGuid: string, text: string, richText?: RichTextSettings): Promise<void> {
			const startTime = Date.now();
			const mode = richText?.enabled ? "rich" : "plain";
			console.log(`[send] start: ${chatGuid} mode=${mode} chars=${text.length}`);
			if (richText?.enabled) {
				await sendRichTextMessage(chatGuid, text, { markdown: richText.markdown });
				console.log(
					`[send] sent to ${chatGuid} mode=${mode} duration_ms=${Date.now() - startTime}: "${text.substring(0, 60)}"`,
				);
				return;
			}
			const script = buildSendScript(chatGuid, text);
			await execFileAsync("osascript", ["-e", script], { timeout: SCRIPT_TIMEOUT_MS });
			console.log(
				`[send] sent to ${chatGuid} mode=${mode} duration_ms=${Date.now() - startTime}: "${text.substring(0, 60)}"`,
			);
		},

		async sendAttachment(chatGuid: string, filePath: string): Promise<void> {
			const startTime = Date.now();
			const origName = basename(filePath);
			let stagedPath: string;
			let cleanup: () => Promise<void>;
			try {
				accessSync(filePath, constants.R_OK);
				console.log(`[send] start: ${chatGuid} mode=attachment file=${origName}`);
				({ stagedPath, cleanup } = await stageAttachment(filePath, attachmentsRoot));
			} catch (error) {
				throw tagDeliveryError(error, { kind: "pre_send", maxAttempts: 3 });
			}
			const staged = stagedPath !== filePath;
			const stagedName = basename(stagedPath);
			if (staged) {
				console.log(`[send] staged attachment for imagent: ${stagedName}`);
			}

			try {
				const script = buildSendAttachmentScript(chatGuid, stagedPath);
				try {
					await execFileAsync("osascript", ["-e", script], { timeout: SCRIPT_TIMEOUT_MS });
				} catch (error) {
					throw tagDeliveryError(error, { stagedName });
				}

				const status = await verifyAttachmentSent(stagedPath, ATTACHMENT_VERIFY_TIMEOUT_MS, dbPath);
				if (!status.ok) {
					const confirmedUnsent =
						status.transferState === 6 ||
						(status.error !== null && status.error !== 0 && status.isSent === 0);
					throw tagDeliveryError(new Error(`attachment send failed for ${origName}: ${status.detail}`), {
						kind: confirmedUnsent ? "pre_send" : "uncertain",
						stagedName,
						...(status.transferState === 6 ? { maxAttempts: 3 } : {}),
					});
				}
				console.log(
					`[send] sent attachment to ${chatGuid} duration_ms=${Date.now() - startTime}: "${origName}" (${status.detail})`,
				);
			} finally {
				if (staged) {
					// Give Messages a moment to fully ingest before removing the staged copy.
					setTimeout(() => {
						cleanup().catch(() => {});
					}, 60_000).unref();
				}
			}
		},
	};
}
