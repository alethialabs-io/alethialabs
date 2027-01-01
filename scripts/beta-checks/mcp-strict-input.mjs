// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
//
// Every MCP tool input refuses unknown keys, and says so (SL-D16, E6; issue #10670).
//
// zod's `z.object` strips a key it does not name, so before this an agent that misspelt an argument
// (`jobid`) was answered as if it had sent nothing, and the advertised input schemas never said
// otherwise. The server now refuses such a key, naming the allowed ones (lib/ai/mcp/served.ts and
// portable-schema.ts `advertisedInputSchema`), and advertises every input object closed. This check
// reads the served definitions (the golden the snapshot test pins to `tools/list`) and fails on any
// input object node that names its properties without `additionalProperties: false`.
//
// What it does not see: an object with no `properties` (a record, or the free-form `design`, whose
// unknown keys the design validator refuses itself; lib/ai/mcp/design.ts `validateDesign`), and the
// refusal at call time, which tests/lib/ai/mcp/server.test.ts and the schema fuzz assert.

import { readServedTools, subschemas } from "./_mcp-golden.mjs";

export const title = "Every MCP tool input schema is closed: an unknown key is refused, not dropped";

/**
 * @param {{ root: string }} input
 * @returns {Promise<string[]>}
 */
export default async function check({ root }) {
	const served = readServedTools(root);
	if (!served.ok) return [served.finding];
	const findings = [];
	let objects = 0;
	for (const [name, tool] of served.tools) {
		const input = tool.inputSchema;
		if (input === null || typeof input !== "object") {
			findings.push(`${name}: no input schema`);
			continue;
		}
		for (const { node, path } of subschemas(input)) {
			if (node.properties === undefined || typeof node.properties !== "object") continue;
			objects++;
			if (node.additionalProperties !== false) {
				findings.push(`${name}: the input object at ${path} names its keys but does not refuse others (additionalProperties: false)`);
			}
		}
	}
	if (objects === 0) findings.push("no input object with properties was found: nothing was measured");
	return findings;
}
