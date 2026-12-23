import { join } from "node:path";
import {
	type AssistantMessage,
	lazyStream,
	type Models,
	type ModelsSimpleStreamOptions,
} from "@earendil-works/pi-ai";
import { ModelRuntime, SettingsManager } from "@earendil-works/pi-coding-agent";
import type { HarnessSettings } from "@earendil-works/pi-durable";
import type { Settings } from "../config/settings.ts";
import type { AgentDefaults } from "./chats.ts";

export function openModels(agentDir: string) {
	return ModelRuntime.create({
		authPath: join(agentDir, "auth.json"),
		modelsPath: join(agentDir, "models.json"),
	});
}

/** Read defaults and use only an explicitly configured, available fallback. */
export async function readDefaults(
	runtime: ModelRuntime,
	workingDir: string,
	agentDir: string,
	policy: Settings["modelPolicy"] = {},
): Promise<AgentDefaults> {
	const settings = SettingsManager.create(workingDir, agentDir);
	const provider = settings.getDefaultProvider();
	const modelId = settings.getDefaultModel();
	const thinkingLevel = settings.getDefaultThinkingLevel();
	await runtime.refresh();
	if (provider && modelId && runtime.getModel(provider, modelId) && runtime.hasConfiguredAuth(provider))
		return { model: { provider, modelId }, thinkingLevel };
	const fallback = policy.fallback;
	if (
		!fallback ||
		!runtime.getModel(fallback.provider, fallback.modelId) ||
		!runtime.hasConfiguredAuth(fallback.provider)
	)
		throw new Error(`Default model ${provider}/${modelId} is unavailable; no available configured fallback`);
	console.warn(
		`Default model ${provider}/${modelId} unavailable; using ${fallback.provider}/${fallback.modelId}`,
	);
	return { model: { ...fallback }, thinkingLevel };
}

/** Match Pi's experimental Durable request policy; execution and retries remain native. */
export function requestSettings(settings: SettingsManager): Pick<HarnessSettings, "stream" | "retry"> {
	return {
		get stream() {
			const provider = settings.getProviderRetrySettings();
			const idle = settings.getHttpIdleTimeoutMs();
			return {
				timeoutMs: provider.timeoutMs ?? (idle === 0 ? 2_147_483_647 : idle),
				maxRetryDelayMs: provider.maxRetryDelayMs,
				...(provider.maxRetries === undefined ? {} : { maxRetries: provider.maxRetries }),
			};
		},
		get retry() {
			return settings.getRetrySettings();
		},
	};
}

// SDK timeouts can end at the response headers. Body bytes alone do not imply model progress.
function guardStream(models: Models, ...[model, context, options]: Parameters<Models["streamSimple"]>) {
	const timeoutMs = options?.timeoutMs;
	if (!timeoutMs || timeoutMs < 0 || timeoutMs >= 2_147_483_647)
		return models.streamSimple(model, context, options);

	const timestamp = Date.now();
	const controller = new AbortController();
	const parent = options.signal;
	if (parent?.aborted)
		return lazyStream(
			model,
			async () => {
				throw new Error("Model request aborted");
			},
			undefined,
			parent,
		);
	const source = models.streamSimple(model, context, { ...options, signal: controller.signal });
	let responseId: string | undefined;
	const timer = setTimeout(finish, timeoutMs);
	// Pi's incremental parser reuses the last argument snapshot for trailing junk. Track each call
	// separately so interleaved calls cannot keep each other alive by repeating unchanged snapshots.
	const argumentsByIndex = new Map<number, unknown>();
	const stream = lazyStream(model, async () => source, {
		onEvent(event) {
			if (controller.signal.aborted || event.type === "done" || event.type === "error") return;
			responseId = event.partial.responseId;
			if ("delta" in event && !event.delta.trim()) return;
			if (event.type === "toolcall_start" || event.type === "toolcall_delta") {
				const block = event.partial.content[event.contentIndex];
				if (block?.type !== "toolCall" || argumentsByIndex.get(event.contentIndex) === block.arguments)
					return;
				argumentsByIndex.set(event.contentIndex, block.arguments);
			}
			timer.refresh();
		},
	});

	function finish() {
		const reason = parent?.aborted ? "aborted" : "error";
		const error: AssistantMessage = {
			role: "assistant",
			api: model.api,
			model: model.id,
			provider: model.provider,
			...(responseId ? { responseId } : {}),
			timestamp,
			content: [],
			stopReason: reason,
			errorMessage:
				reason === "aborted"
					? "Model request aborted"
					: `Model stream timed out after ${timeoutMs}ms without progress`,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
		};
		// Settle even if the provider ignores abort. A late tool call cannot replace the terminal error.
		stream.push({ type: "error", reason, error });
		stream.end(error);
		controller.abort(parent?.reason);
	}
	if (parent?.aborted) finish();
	else parent?.addEventListener("abort", finish, { once: true });
	void stream.result().then(() => {
		clearTimeout(timer);
		parent?.removeEventListener("abort", finish);
	});
	return stream;
}

/** A live configuration getter applies tier changes to subsequent requests only. */
export function withModelPolicy(models: Models, policy: () => Settings["modelPolicy"]): Models {
	return new Proxy(models, {
		get(target, key) {
			if (key === "streamSimple") {
				const streamSimple: Models["streamSimple"] = (model, context, options) => {
					const tier = policy().codexServiceTier;
					if (!tier || model.provider !== "openai-codex" || !/^gpt-/.test(model.id))
						return guardStream(target, model, context, options);
					const configured: ModelsSimpleStreamOptions = {
						...options,
						async onPayload(payload, payloadModel) {
							const current = (await options?.onPayload?.(payload, payloadModel)) ?? payload;
							if (typeof current !== "object" || current === null || Array.isArray(current)) return current;
							return { ...current, service_tier: tier };
						},
					};
					return guardStream(target, model, context, configured);
				};
				return streamSimple;
			}
			// Durable uses completeSimple for compaction. Keep its existing tier policy.
			if (key === "completeSimple") {
				const complete: Models["completeSimple"] = (...args) => guardStream(target, ...args).result();
				return complete;
			}
			const value: unknown = Reflect.get(target, key, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}
