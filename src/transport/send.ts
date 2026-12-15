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
import type { Settings } from "../config/settings.ts";
import {
	type DeliveryFailureKind,
	readDeliveryErrorMeta,
	sendRichTextMessage,
	tagDeliveryError,
} from "./rich-text.ts";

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
function sanitizedAttachmentName(filePath: string): string {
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
		`${Date.now()}-${randomUUID()}-${sanitizedAttachmentName(sourcePath)}`,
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
	chatGuid: string,
	timeoutMs: number,
	dbPath: string,
): Promise<AttachmentStatus & { ok: boolean; detail: string }> {
	const stagedBase = basename(stagedPath);
	// filename in chat.db can be stored as absolute path or "~/Library/Messages/Attachments/...",
	// so match on the unique basename we generated (Date.now() + UUID prefix).
	const suffix = `/${stagedBase}`.replaceAll("'", "''");
	const sql = `SELECT a.ROWID AS attachment_id, a.transfer_state, m.is_sent, m.error
 FROM attachment a JOIN message_attachment_join j ON j.attachment_id=a.ROWID
 JOIN message m ON m.ROWID=j.message_id JOIN chat_message_join cm ON cm.message_id=m.ROWID
 JOIN chat c ON c.ROWID=cm.chat_id
 WHERE m.is_from_me=1 AND c.guid='${chatGuid.replaceAll("'", "''")}'
 AND substr(a.filename,-length('${suffix}'))='${suffix}' ORDER BY a.ROWID DESC LIMIT 2;`;

	const deadline = Date.now() + timeoutMs;
	let last: AttachmentStatus = { attachmentId: null, transferState: null, isSent: null, error: null };

	while (Date.now() < deadline) {
		try {
			const { stdout } = await execFileAsync("sqlite3", ["-json", dbPath, sql], { timeout: 5_000 });
			const rows = stdout.trim() ? (JSON.parse(stdout) as Array<Record<string, number | null>>) : [];
			const row = rows.length === 1 ? rows[0] : undefined;
			if (row) {
				last = {
					attachmentId: (row.attachment_id as number) ?? null,
					transferState: (row.transfer_state as number) ?? null,
					isSent: (row.is_sent as number) ?? null,
					error: (row.error as number) ?? null,
				};
				// transfer_state: 5 = transferred, 6 = failed, other = in-progress/pending
				if (last.transferState === 5 && last.isSent === 1 && last.error === 0) {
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

// A failed execFile message includes the full script and user-controlled body.
// Only the subprocess's own diagnostic can identify a launch failure.
const SPAWN_ERRORS = new Set(["ENOENT", "EACCES", "EAGAIN", "ENOMEM", "EMFILE", "ENFILE"]);
export function classifySendError(error: unknown): {
	kind: DeliveryFailureKind;
	maxAttempts?: number;
	stagedName?: string;
} {
	const meta = readDeliveryErrorMeta(error);
	if (meta?.kind) return { ...meta, kind: meta.kind };
	return { kind: "uncertain" };
}

async function sendScript(script: string, stagedName?: string) {
	try {
		await execFileAsync("osascript", ["-e", script], { timeout: SCRIPT_TIMEOUT_MS });
	} catch (error) {
		const result = error as NodeJS.ErrnoException & { stderr?: string; killed?: boolean; signal?: string };
		const spawnFailed = result?.syscall === "spawn osascript" && SPAWN_ERRORS.has(result.code ?? "");
		const launchFailed =
			typeof result?.stderr === "string" &&
			/\(-(10827|10810|10811|10813|10814|10822|10823|1743)\)\s*$/.test(result.stderr);
		const safe = !result?.killed && !result?.signal && (spawnFailed || launchFailed);
		throw tagDeliveryError(error, {
			kind: safe ? "pre_send" : "uncertain",
			...(stagedName ? { stagedName } : {}),
		});
	}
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
			await sendScript(script);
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
				await sendScript(script, stagedName);

				const status = await verifyAttachmentSent(stagedPath, chatGuid, ATTACHMENT_VERIFY_TIMEOUT_MS, dbPath);
				if (!status.ok) {
					// A timeout, a missing row or a message error alone never authorizes a resend.
					// State 6 is a terminal rejection only for this attempt's unique staged copy.
					const confirmedUnsent =
						staged && status.attachmentId !== null && status.transferState === 6 && status.isSent === 0;
					throw tagDeliveryError(new Error(`attachment send failed for ${origName}: ${status.detail}`), {
						kind: confirmedUnsent ? "pre_send" : "uncertain",
						stagedName,
						...(confirmedUnsent ? { maxAttempts: 3 } : {}),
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
