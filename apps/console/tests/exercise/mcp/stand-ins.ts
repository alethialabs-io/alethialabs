// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Stood-in tool handlers for the MCP matrix (PX-L4, #9382): one per declared tool, under the tool's own
// scope, validating its input and its output with the tool's own zod schemas exactly as `served`
// (lib/ai/mcp/served.ts) does. What each handler does instead of the real work is record that it was
// REACHED, and with what — so a refusal is told apart from a call that ran, which is the whole
// question the matrix asks. The module-level state is shared with the test file that imports it,
// because `vi.mock` factories load this same module instance.

import { type HandledTool, McpToolRefusal } from "@/lib/ai/mcp/served";
import { listExternalTools } from "@/lib/ai/mcp/surface";

/** One call that reached a handler: the tool and its parsed input. */
export interface ReachedCall {
	tool: string;
	input: unknown;
}

/** Every call that reached a handler, in order. Cleared by the tests. */
export const reached: ReachedCall[] = [];

/** The output each tool's handler answers in `answer` mode, set by the test before it calls. */
export const plannedOutputs = new Map<string, Record<string, unknown>>();

/** The refusal code a handler answers in `refuse` mode: proof the call got past every check. */
export const REACHED_CODE = "px_reached";

/**
 * A handler for every declared tool. `answer`: return the planned output (validated by the tool's
 * output schema first). `refuse`: throw {@link REACHED_CODE}, so the call is recorded as an error the
 * test can recognise as "it got this far".
 */
export function matrixHandlers(mode: "answer" | "refuse"): Record<string, HandledTool> {
	return Object.fromEntries(
		listExternalTools().map((tool): [string, HandledTool] => [
			tool.name,
			{
				scope: tool.scope,
				call: async (rawInput) => {
					const input = tool.inputSchema.parse(rawInput);
					reached.push({ tool: tool.name, input });
					if (mode === "refuse") throw new McpToolRefusal(REACHED_CODE, "The matrix stand-in was reached.");
					const output = plannedOutputs.get(tool.name);
					if (output === undefined) throw new McpToolRefusal("px_no_output", `No planned output for ${tool.name}.`);
					tool.outputSchema.parse(output);
					return output;
				},
			},
		]),
	);
}
