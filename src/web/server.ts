import { randomUUID } from "node:crypto";
import { open, readdir, readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join } from "node:path";
import { promisify } from "node:util";
import { gzip } from "node:zlib";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
	type ConversationId,
	type Cursor,
	type Harness,
	LiveDoc,
	type TaskId,
} from "@earendil-works/pi-durable";
import { Chats, interimEnabled, progressEnabled } from "../agent/chats.ts";
import { DirectSends } from "../agent/direct-send.ts";
import { Sessions } from "../agent/health.ts";
import { readPromptSources } from "../agent/prompt.ts";
import { Deliveries } from "../agent/replies.ts";
import { Schedules } from "../agent/scheduling.ts";
import { isReplyEnabled, readSettings } from "../config/settings.ts";
import { displayHistory, historyActivity } from "./history.ts";
import { memoryPage, parseMemoryFile } from "./memory.ts";
import { renderPage } from "./page.ts";
import { readSchedules } from "./schedules.ts";
import { readTaskTree } from "./tasks.ts";

export interface WebAgent {
	harness: Harness;
	health(): Promise<{ ok: boolean; model: string; latencyMs: number; checkedAt: string }>;
}
function readCursor(value: string | null): Cursor | undefined {
	if (!value) return;
	if (value.length > 2048) throw new Error("Invalid cursor");
	const parsed: unknown = JSON.parse(Buffer.from(value, "base64url").toString());
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Invalid cursor");
	return parsed as Cursor;
}
function redact(value: unknown, compact = false, truncateStrings = true): string {
	return JSON.stringify(
		value,
		(key, item) =>
			/^(authorization|password|api[_-]?key|(?:(?:access|refresh)[_-]?)?token|secret|credentials?)$/i.test(
				key,
			)
				? "[redacted]"
				: truncateStrings && typeof item === "string" && item.length > 50000
					? `${item.slice(0, 50000)}\n[truncated]`
					: item,
		compact ? undefined : 2,
	)
		.replace(/\b(?:sk-[\w-]{8,}|gh[pousr]_[\w]{8,})\b/g, "[redacted]")
		.replace(/Bearer\s+[A-Za-z0-9._-]+/gi, "Bearer [redacted]");
}
const compress = promisify(gzip);
async function send(response: ServerResponse, status: number, contentType: string, text: string) {
	const encodings = new Map(
		(response.req.headers["accept-encoding"] ?? "").split(",").map((item) => {
			const [name, ...parameters] = item.trim().toLowerCase().split(";");
			const quality = parameters
				.map((parameter) => parameter.trim())
				.find((parameter) => parameter.startsWith("q="));
			return [name.trim(), quality ? Number(quality.slice(2)) : 1] as const;
		}),
	);
	const body = Buffer.from(text);
	const useGzip = body.length >= 1024 && (encodings.get("gzip") ?? encodings.get("*") ?? 0) > 0;
	const payload = useGzip ? await compress(body) : body;
	response.writeHead(status, {
		"Content-Type": contentType,
		"Cache-Control": "no-store",
		"X-Content-Type-Options": "nosniff",
		Vary: "Accept-Encoding",
		"Content-Length": payload.length,
		...(useGzip ? { "Content-Encoding": "gzip" } : {}),
	});
	response.end(payload);
}
function json(
	response: ServerResponse,
	status: number,
	value: unknown,
	compact = false,
	truncateStrings = true,
) {
	return send(response, status, "application/json; charset=utf-8", redact(value, compact, truncateStrings));
}

/** Read-only pages and an explicit model health check. Viewing pages never starts work. */
export async function startWeb(options: {
	workingDir: string;
	agentDir?: string;
	agent: WebAgent;
	host?: string;
	port?: number;
}) {
	const streams = new Map<ServerResponse, () => void>();
	let revision = 0;
	const instance = randomUUID();
	function viewRevision() {
		return `${instance}:${revision}`;
	}
	function settings() {
		return readSettings(options.workingDir);
	}
	async function history(id: ConversationId, cursor?: Cursor) {
		const conversation = await options.agent.harness.conversation(id, BACKGROUND_CONTEXT);
		if (!conversation) throw new Error("Conversation not found");
		return conversation.entries({}, 100, cursor, BACKGROUND_CONTEXT);
	}
	function delivery(id: ConversationId) {
		return options.agent.harness.snapshot(Deliveries, id, BACKGROUND_CONTEXT);
	}
	async function overview() {
		const [chats, configuration] = await Promise.all([
			options.agent.harness.snapshot(Chats, BACKGROUND_CONTEXT),
			settings(),
		]);
		const conversations = await Promise.all(
			(chats?.items ?? []).map(async (chat) => {
				try {
					const [entries, receipt] = await Promise.all([
						history(chat.conversationId),
						delivery(chat.conversationId),
					]);
					const { items, groupName } = displayHistory(entries, 15);
					return {
						...chat,
						updatedAt: historyActivity(entries),
						history: { items, groupName },
						delivery: {
							answers: Object.fromEntries(items.map((entry) => [entry.id, receipt?.answers[entry.id]])),
							drafts: Object.fromEntries(items.map((entry) => [entry.id, receipt?.drafts?.[entry.id]])),
						},
					};
				} catch (error) {
					return { ...chat, error: error instanceof Error ? error.message : String(error) };
				}
			}),
		);
		return {
			conversations,
			revision: viewRevision(),
			settings: { chatAllowlist: configuration.chatAllowlist },
		};
	}
	/** One row per chat: reply eligibility, the /verbose and /interim choices and the conversation's agent settings. */
	async function chatSettings() {
		const [chats, configuration] = await Promise.all([
			options.agent.harness.snapshot(Chats, BACKGROUND_CONTEXT),
			settings(),
		]);
		const records = chats?.items ?? [];
		const rows = await Promise.all(
			records.map(async (chat) => {
				const conversation = await options.agent.harness.conversation(
					chat.conversationId,
					BACKGROUND_CONTEXT,
				);
				const [agent, entries] = conversation
					? await Promise.all([conversation.agent(BACKGROUND_CONTEXT), history(chat.conversationId)])
					: [undefined, undefined];
				return {
					chatGuid: chat.chatGuid,
					conversationId: chat.conversationId,
					groupName: entries ? displayHistory(entries, 15).groupName : undefined,
					updatedAt: entries ? historyActivity(entries) : undefined,
					replies: isReplyEnabled(configuration, chat.chatGuid),
					verbose: { chat: chat.progress, effective: progressEnabled(configuration, records, chat.chatGuid) },
					interim: { chat: chat.interim, effective: interimEnabled(configuration, records, chat.chatGuid) },
					model: agent?.model ? `${agent.model.provider}/${agent.model.modelId}` : undefined,
					thinking: agent?.thinkingLevel,
				};
			}),
		);
		rows.sort(
			(a, b) =>
				(b.updatedAt ?? 0) - (a.updatedAt ?? 0) || Number(b.conversationId) - Number(a.conversationId),
		);
		return {
			chats: rows,
			defaults: {
				progressMessages: configuration.progressMessages,
				interimMessages: configuration.interimMessages,
			},
			revision: viewRevision(),
		};
	}
	const server = createServer((request, response) => {
		void handle(request, response).catch((error) => {
			if (!response.headersSent)
				void json(response, 400, {
					ok: false,
					error: error instanceof Error ? error.message : String(error),
				}).catch(() => response.destroy());
			else response.end();
		});
	});
	async function handle(request: IncomingMessage, response: ServerResponse) {
		const url = new URL(request.url ?? "/", "http://localhost");
		if (request.method === "GET" && url.pathname === "/favicon.ico") {
			response.writeHead(204);
			response.end();
			return;
		}
		if (
			request.headers["sec-fetch-site"] === "cross-site" ||
			(request.headers.origin && new URL(request.headers.origin).host !== request.headers.host)
		) {
			await json(response, 403, { error: "Cross-origin requests are not allowed" });
			return;
		}
		if (request.method === "GET" && url.pathname === "/health/model") {
			try {
				await json(response, 200, await options.agent.health());
			} catch (error) {
				await json(response, 503, {
					ok: false,
					error: error instanceof Error ? error.message : String(error),
				});
			}
			return;
		}
		if (request.method !== "GET") {
			await json(response, 404, { error: "Not found" });
			return;
		}
		if (url.pathname === "/events") {
			response.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store" });
			response.write(`event: ready\ndata: ${JSON.stringify({ revision: viewRevision() })}\n\n`);
			const observation = options.agent.harness.observeCommits({
				advance() {
					if (!response.write('data: {"updated":true}\n\n')) {
						observation.detach();
						response.destroy();
					}
				},
				end() {
					response.end();
				},
			});
			const unsubscribe = () => observation.detach();
			streams.set(response, unsubscribe);
			response.on("error", () => {
				unsubscribe();
				streams.delete(response);
			});
			response.on("close", () => {
				unsubscribe();
				streams.delete(response);
			});
			return;
		}
		const asset =
			url.pathname === "/assets/style.css"
				? "style.css"
				: url.pathname === "/assets/app.js"
					? "app.js"
					: undefined;
		if (asset) {
			const path = new URL(asset, import.meta.url);
			await send(
				response,
				200,
				asset.endsWith(".css") ? "text/css; charset=utf-8" : "text/javascript; charset=utf-8",
				await readFile(path, "utf8"),
			);
			return;
		}
		let value: unknown;
		let compact = false;
		const page = url.pathname.replace(/\/data$/, "");
		if (page === "/" || page === "/chat") {
			const id = url.searchParams.get("conversationId");
			if (id) {
				if (!/^\d+$/.test(id)) throw new Error("Invalid conversation ID");
				const conversation = await options.agent.harness.conversation(
					Number(id) as ConversationId,
					BACKGROUND_CONTEXT,
				);
				if (!conversation) {
					await json(response, 404, { error: "Conversation not found" });
					return;
				}
				const cursor = readCursor(url.searchParams.get("cursor"));
				const [entries, receipt, live] = await Promise.all([
					history(conversation.id, cursor),
					delivery(conversation.id),
					options.agent.harness.snapshot(LiveDoc, conversation.id, BACKGROUND_CONTEXT),
				]);
				const detail = {
					history: entries,
					delivery: receipt,
					live,
					revision: viewRevision(),
				};
				if (!url.pathname.endsWith("/data") || url.searchParams.get("view") === "display") {
					const [chats, configuration] = await Promise.all([
						options.agent.harness.snapshot(Chats, BACKGROUND_CONTEXT),
						settings(),
					]);
					value = {
						history: displayHistory(detail.history),
						delivery: detail.delivery,
						chat: chats?.items.find((chat) => chat.conversationId === conversation.id),
						settings: { chatAllowlist: configuration.chatAllowlist },
						revision: detail.revision,
					};
					compact = true;
				} else
					value = {
						history: detail.history,
						delivery: detail.delivery,
						live: detail.live,
						agent: await conversation.agent(BACKGROUND_CONTEXT),
					};
			} else if (!url.pathname.endsWith("/data") || url.searchParams.get("view") === "overview") {
				value = await overview();
				compact = true;
			} else
				value = {
					chats: await options.agent.harness.snapshot(Chats, BACKGROUND_CONTEXT),
					sessions: await options.agent.harness.snapshot(Sessions, BACKGROUND_CONTEXT),
					tasks: await options.agent.harness.commit((tx) => tx.scanTasks({}, 100), BACKGROUND_CONTEXT),
					sends: await options.agent.harness.snapshot(DirectSends, BACKGROUND_CONTEXT),
					inspection: await options.agent.harness.inspect(BACKGROUND_CONTEXT),
				};
		} else if (page === "/scheduled") {
			value = await readSchedules(options.agent.harness);
			compact = true;
		} else if (page === "/chats") {
			value = await chatSettings();
			compact = true;
		} else if (page === "/tasks") {
			const [tree, schedules, chats, sessions] = await Promise.all([
				readTaskTree(
					options.agent.harness,
					url.searchParams.has("conversationId")
						? (() => {
								const id = url.searchParams.get("conversationId") ?? "";
								if (!/^\d+$/.test(id) || !Number.isSafeInteger(Number(id)))
									throw new Error("Invalid conversation ID");
								return Number(id) as ConversationId;
							})()
						: undefined,
				),
				options.agent.harness.snapshot(Schedules, BACKGROUND_CONTEXT),
				options.agent.harness.snapshot(Chats, BACKGROUND_CONTEXT),
				options.agent.harness.snapshot(Sessions, BACKGROUND_CONTEXT),
			]);
			value = {
				...tree,
				schedules,
				chats,
				sessions,
				revision: viewRevision(),
			};
			compact = true;
		} else if (url.pathname === "/tasks/task/data") {
			const id = url.searchParams.get("taskId");
			if (!id || !/^\d+$/.test(id) || !Number.isSafeInteger(Number(id))) throw new Error("Invalid task ID");
			value = await options.agent.harness.getTask(Number(id) as TaskId, BACKGROUND_CONTEXT);
			if (!value) {
				await json(response, 404, { error: "Task not found" });
				return;
			}
		} else if (page === "/settings") value = await settings();
		else if (page === "/logs") {
			const cursor = readCursor(url.searchParams.get("cursor"));
			const tasks = await options.agent.harness.commit(
				(tx) => tx.scanTasks(cursor ? {} : { order: "descending" }, 100, cursor),
				BACKGROUND_CONTEXT,
			);
			let hostLog = "";
			try {
				const file = await open(join(options.workingDir, "service.log"), "r");
				try {
					const size = (await file.stat()).size;
					const buffer = Buffer.alloc(Math.min(size, 50000));
					const read = await file.read(buffer, 0, buffer.length, Math.max(0, size - buffer.length));
					hostLog = buffer.subarray(0, read.bytesRead).toString();
				} finally {
					await file.close();
				}
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			}
			value = { tasks, hostLog };
		} else if (page === "/memory") {
			const root = join(options.workingDir, "skills", "file-memory", "namespaces");
			const files = await readdir(root, { recursive: true }).catch((error) => {
				if (error.code === "ENOENT") return [];
				throw error;
			});
			const namespaces = files.filter((file) => file.endsWith(".jsonl")).sort();
			const tab = url.searchParams.get("tab");
			const sources =
				url.searchParams.get("view") === "sources" ||
				(!url.pathname.endsWith("/data") && (tab === "agents" || tab === "prompt"));
			if (sources) {
				if (!options.agentDir) throw new Error("agentDir is required");
				value = await readPromptSources(options.workingDir, options.agentDir);
			} else if (!url.pathname.endsWith("/data") || url.searchParams.get("view") === "records") {
				const records = await Promise.all(
					namespaces.map(async (file) =>
						parseMemoryFile(await readFile(join(root, file), "utf8"), file.slice(0, -6)),
					),
				);
				value = memoryPage(records, url.searchParams);
				compact = true;
			} else {
				// Keep the raw namespace API shape, but never cut a JSONL record in half.
				value = await Promise.all(
					namespaces.map(async (file) => ({
						namespace: file.slice(0, -6),
						records: await readFile(join(root, file), "utf8"),
					})),
				);
			}
		} else {
			await json(response, 404, { error: "Not found" });
			return;
		}
		if (url.pathname.endsWith("/data")) {
			await json(response, 200, value, compact, page !== "/memory");
			return;
		}
		await send(
			response,
			200,
			"text/html; charset=utf-8",
			renderPage(page, redact(value, compact, page !== "/memory")),
		);
	}
	const revisionObservation = options.agent.harness.observeCommits({
		advance(publication) {
			if (publication.changes.length) revision++;
		},
		end() {},
	});
	const unsubscribeRevision = () => revisionObservation.detach();
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(options.port ?? 7750, options.host ?? "localhost", () => {
			server.off("error", reject);
			resolve();
		});
	}).catch((error) => {
		unsubscribeRevision();
		throw error;
	});
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("Missing web server address");
	return {
		address,
		async close() {
			unsubscribeRevision();
			for (const [stream, unsubscribe] of streams) {
				unsubscribe();
				stream.end();
			}
			server.closeAllConnections();
			await new Promise<void>((resolve, reject) =>
				server.close((error) => (error ? reject(error) : resolve())),
			);
		},
	};
}
