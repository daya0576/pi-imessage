import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { expect, it, vi } from "vitest";
import { Chats } from "../src/agent/chats.ts";
import { webExtension } from "../src/extensions/web.ts";
import { loadWorkspaceExtensions } from "../src/extensions/workspace.ts";
import { startService } from "../src/main.ts";

// #33: native web boundaries, conversation-local cached results and errors; no live network or paid search.
it("searches and fetches through native tools without sharing cached results across chats", async () => {
	const directory = await mkdtemp(join(tmpdir(), "imessage-web-"));
	let agent: Awaited<ReturnType<typeof startService>> | undefined;
	try {
		const modules = join(directory, "extensions", "fixture");
		await mkdir(modules, { recursive: true });
		await writeFile(join(modules, "value.txt"), "private fixture v1");
		await writeFile(join(modules, "config.json"), JSON.stringify({ value: "config-v1" }));
		await writeFile(
			join(modules, "index.ts"),
			`
const { readFile } = require("node:fs/promises");
const { join } = require("node:path");
module.exports = async ({ workingDir, config, Type, defineExtension, defineTool, section, hook, GenerationTask }) => {
  const value = config.value + ":" + await readFile(join(workingDir, "extensions/fixture/value.txt"), "utf8");
  return defineExtension({ name: "personal-fixture", sections: [section("personal_fixture", () => value)], tools: [defineTool({
    name: "personal_echo", description: "Domain-neutral fixture", parameters: Type.Object({ text: Type.String() }), replay: "safe",
    async execute(args) { return { output: [{ type: "text", text: value + ":" + args.text }] }; }
  }), defineTool({
    name: "personal_upfront", description: "Upfront fixture", parameters: Type.Object({}), replay: "safe",
    async execute() { return { output: [{ type: "text", text: "upfront" }] }; }
  })], hooks: [hook(GenerationTask, { beforeRequest: (request) => ({ messages: request.messages.map((message) =>
    message.role === "user" && typeof message.content === "string" ? { ...message, content: message.content + " [trailer " + config.value + "]" } : message) }) })] });
};
`,
		);
		await writeFile(
			join(directory, "settings.json"),
			JSON.stringify({
				chatAllowlist: { whitelist: ["*"], blacklist: [] },
				offeredTools: ["personal_upfront"],
			}),
		);
		vi.spyOn(console, "warn").mockImplementation(() => {});
		vi.stubEnv("BRAVE_API_KEY", "fixture-key");
		const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async (url, options) => {
			if (String(url).startsWith("https://api.search.brave.com/")) {
				expect(options?.headers).toEqual({ "X-Subscription-Token": "fixture-key" });
				expect(new URL(String(url)).searchParams.get("q")).toBe("fixture query");
				return Response.json({
					web: {
						results: [
							{ title: "Fixture", url: "https://example.test/article", description: "source snippet" },
						],
					},
				});
			}
			expect(String(url)).toBe("https://example.test/article");
			expect(options?.headers).toMatchObject({
				"User-Agent": expect.stringContaining("Mozilla/5.0"),
				"Accept-Language": expect.stringContaining("zh-CN"),
			});
			return new Response(
				"<html><head><title>Fixture</title></head><body><article><h1>Fixture article</h1><p>Readable source text with enough content to be retained by the parser.</p></article></body></html>",
				{ headers: { "content-type": "text/html" } },
			);
		});
		vi.stubGlobal("fetch", fetch);
		const faux = fauxProvider();
		const models = createModels();
		models.setProvider(faux.provider);
		const model = faux.getModel();
		agent = await startService({
			workingDir: directory,
			agentDir: join(directory, "agent"),
			runtime: { models, defaults: { model: { provider: model.provider, modelId: model.id } } },
			send: vi.fn(),
			sendAttachment: vi.fn(),
		});
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("web_search", { query: "fixture query" }), { stopReason: "toolUse" }),
			fauxAssistantMessage(fauxToolCall("tool_search", { query: "get_search_results" }), {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage(fauxToolCall("get_search_results", { query: "fixture query" }), {
				stopReason: "toolUse",
			}),
			(context) => {
				expect(
					JSON.stringify(context.messages.findLast((message) => message.role === "toolResult")),
				).toContain("source snippet");
				return fauxAssistantMessage(fauxToolCall("fetch_content", { url: "https://example.test/article" }), {
					stopReason: "toolUse",
				});
			},
			(context) => {
				expect(JSON.stringify(context.messages)).toContain("Readable source text");
				return fauxAssistantMessage("Web answer");
			},
			fauxAssistantMessage(fauxToolCall("tool_search", { query: "get_search_results" }), {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage(fauxToolCall("get_search_results", { query: "fixture query" }), {
				stopReason: "toolUse",
			}),
			(context) => {
				expect(
					JSON.stringify(context.messages.findLast((message) => message.role === "toolResult")),
				).toContain("No saved result");
				return fauxAssistantMessage(fauxToolCall("fetch_content", { url: "file:///etc/passwd" }), {
					stopReason: "toolUse",
				});
			},
			(context) => {
				expect(context.messages.findLast((message) => message.role === "toolResult")).toMatchObject({
					isError: true,
				});
				return fauxAssistantMessage("Invalid URL rejected");
			},
		]);
		for (const chatGuid of ["first", "second"]) {
			const result = await (await agent.submit({ chatGuid, guid: "same-guid", text: "Use web tools" })).wait(
				BACKGROUND_CONTEXT,
			);
			expect(result.status).toBe("done");
		}
		expect(fetch).toHaveBeenCalledTimes(2);
		// Generic workspace code receives pinned primitives, not an SDK ExtensionAPI shim.
		for (const version of ["v1", "v2"]) {
			if (version === "v2") {
				await writeFile(join(modules, "value.txt"), "private fixture v2");
				await writeFile(join(modules, "config.json"), JSON.stringify({ value: "config-v2" }));
				const source = await readFile(join(modules, "index.ts"), "utf8");
				await writeFile(join(modules, "index.ts"), source.replace("args.text", "args.text.toUpperCase()"));
			}
			faux.setResponses([
				...(version === "v2"
					? [
							fauxAssistantMessage(fauxToolCall("tool_search", { query: "reload_extensions" }), {
								stopReason: "toolUse",
							}),
							fauxAssistantMessage(fauxToolCall("reload_extensions", {}), { stopReason: "toolUse" }),
						]
					: [
							fauxAssistantMessage(fauxToolCall("tool_search", { query: "personal_echo" }), {
								stopReason: "toolUse",
							}),
						]),
				fauxAssistantMessage(fauxToolCall("personal_echo", { text: "hello" }), { stopReason: "toolUse" }),
				(context) => {
					expect(
						JSON.stringify(context.messages.findLast((message) => message.role === "toolResult")),
					).toContain(`config-${version}:private fixture ${version}:${version === "v2" ? "HELLO" : "hello"}`);
					// A workspace generation hook rewrites the request only; the stored user entry stays as written.
					expect(context.messages.findLast((message) => message.role === "user")?.content).toBe(
						`Use fixture personal tool [trailer config-${version}]`,
					);
					return fauxAssistantMessage("Personal tool completed");
				},
			]);
			expect(
				(
					await (
						await agent.submit({
							chatGuid: "first",
							guid: `personal-${version}`,
							text: "Use fixture personal tool",
						})
					).wait(BACKGROUND_CONTEXT)
				).status,
			).toBe("done");
		}
		const validSource = await readFile(join(modules, "index.ts"), "utf8");
		await writeFile(join(modules, "index.ts"), "syntax error !");
		await expect(agent.command({ chatGuid: "first", guid: "bad-reload", text: "/reload" })).rejects.toThrow();
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("personal_echo", { text: "hello" }), { stopReason: "toolUse" }),
			(context) => {
				expect(
					JSON.stringify(context.messages.findLast((message) => message.role === "toolResult")),
				).toContain("config-v2:private fixture v2:HELLO");
				return fauxAssistantMessage("Old definition survived");
			},
		]);
		await (
			await agent.submit({ chatGuid: "first", guid: "after-bad-reload", text: "Use the old tool" })
		).wait(BACKGROUND_CONTEXT);
		await writeFile(join(modules, "index.ts"), validSource);
		const duplicate = join(directory, "extensions", "duplicate");
		await mkdir(duplicate);
		await writeFile(join(duplicate, "index.ts"), validSource);
		await writeFile(join(duplicate, "config.json"), "{}");
		await expect(loadWorkspaceExtensions(directory)).rejects.toThrow("Duplicate");
		await rm(duplicate, { recursive: true });
		const loadedChat = (await agent.harness.snapshot(Chats, BACKGROUND_CONTEXT))?.items.find(
			(item) => item.chatGuid === "first",
		);
		const loadedAgent = loadedChat
			? await (await agent.harness.conversation(loadedChat.conversationId, BACKGROUND_CONTEXT))?.agent(
					BACKGROUND_CONTEXT,
				)
			: undefined;
		expect(loadedAgent?.tools.map((tool) => tool.name)).toContain("personal_upfront");
		await rm(modules, { recursive: true });
		await agent.command({ chatGuid: "first", guid: "remove-personal", text: "/reload" });
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("personal_echo", { text: "hello" }), { stopReason: "toolUse" }),
			(context) => {
				expect(context.messages.findLast((message) => message.role === "toolResult")).toMatchObject({
					isError: true,
				});
				return fauxAssistantMessage("Removed tool is unavailable");
			},
		]);
		await (await agent.submit({ chatGuid: "first", guid: "after-remove", text: "Check removed tool" })).wait(
			BACKGROUND_CONTEXT,
		);
		await agent.command({ chatGuid: "first", guid: "reset-loaded-tools", text: "/new" });
		const firstChat = (await agent.harness.snapshot(Chats, BACKGROUND_CONTEXT))?.items.find(
			(item) => item.chatGuid === "first",
		);
		if (!firstChat) throw new Error("Missing first chat");
		const resetAgent = await (
			await agent.harness.conversation(firstChat.conversationId, BACKGROUND_CONTEXT)
		)?.agent(BACKGROUND_CONTEXT);
		expect(resetAgent?.tools.map((tool) => tool.name)).not.toContain("get_search_results");
		expect(resetAgent?.tools.map((tool) => tool.name)).not.toContain("reload_extensions");

		const rawSearchTool = webExtension("paced-token", 25).tools?.find((tool) => tool.name === "web_search");
		if (!rawSearchTool) throw new Error("Missing web_search tool");
		const execSearch = rawSearchTool.execute as unknown as (
			args: { query: string; count?: number },
			api: { conversationId: number; commit: () => Promise<void> },
			context: typeof BACKGROUND_CONTEXT,
		) => Promise<{ output: unknown }>;
		const noopApi = { conversationId: 1, commit: async () => undefined };
		const callTimestamps: number[] = [];
		let transientCount = 0;
		fetch.mockImplementation(async (url) => {
			callTimestamps.push(Date.now());
			const q = new URL(String(url)).searchParams.get("q");
			if (q === "rate-limited" && transientCount++ === 0) {
				return new Response(
					JSON.stringify({ error: { code: "RATE_LIMITED", detail: "Rate limit exceeded" } }),
					{ status: 429, headers: { "content-type": "application/json", "retry-after": "0" } },
				);
			}
			if (q === "quota-exhausted") {
				return new Response(
					JSON.stringify({
						error: { code: "QUOTA_LIMITED", detail: "Request quota limit exceeded for plan." },
					}),
					{ status: 429, headers: { "content-type": "application/json" } },
				);
			}
			return Response.json({
				web: { results: [{ title: String(q), url: "https://example.test/ok", description: "ok" }] },
			});
		});
		const [firstBurst, secondBurst] = await Promise.all([
			execSearch({ query: "rate-limited" }, noopApi, BACKGROUND_CONTEXT),
			execSearch({ query: "paced-second" }, noopApi, BACKGROUND_CONTEXT),
		]);
		expect(JSON.stringify(firstBurst.output)).toContain("rate-limited");
		expect(JSON.stringify(secondBurst.output)).toContain("paced-second");
		expect(callTimestamps).toHaveLength(3);
		expect(callTimestamps[2] - callTimestamps[1]).toBeGreaterThanOrEqual(15);

		const beforeQuotaCalls = callTimestamps.length;
		await expect(execSearch({ query: "quota-exhausted" }, noopApi, BACKGROUND_CONTEXT)).rejects.toThrow(
			"HTTP 429 (QUOTA_LIMITED: Request quota limit exceeded for plan.)",
		);
		expect(callTimestamps.length - beforeQuotaCalls).toBe(1);
	} finally {
		await agent?.close();
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		vi.unstubAllGlobals();
		await rm(directory, { recursive: true, force: true });
	}
});
