import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import { defineExtension, section } from "@earendil-works/pi-durable";
import { CODEMODE_TOOL_NAME, createCodemodeTool } from "@earendil-works/pi-durable/codemode";

const SUMMARY = [
	"Tools scripts can call (`await tools.<name>(args)`):",
	"- Every offered tool (except `codemode` and `tool_search`) takes the same arguments as its tool schema and resolves to `string`, except `tools.bash`, which resolves to `{ output: string; exitCode: number; truncated: boolean; fullOutputPath?: string }` even on nonzero exit.",
	"- Deferred tools are callable too; inspect names or signatures on demand with `await searchTools(query)` or `await describeTool(name)`.",
].join("\n");

/**
 * Durable code mode: the model writes a script that calls the conversation's tools; only the script's output enters
 * the context. One sandbox per process; closing it while a script runs is not an outcome, the script resumes with the
 * next process's sandbox. `models.*` stays off: scripts must not start model calls.
 */
export function createCodemode() {
	const sandbox = new CodemodeSandbox({ memoryLimitBytes: 256 * 1024 * 1024 });
	return {
		extension: defineExtension({
			name: CODEMODE_TOOL_NAME,
			sections: [
				section(CODEMODE_TOOL_NAME, (input) => (input.agent.callable.length > 0 ? SUMMARY : undefined)),
			],
			tools: [createCodemodeTool({ sandbox, models: false })],
		}),
		close: () => sandbox.close(),
	};
}
