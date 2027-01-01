// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
//
// Every id an MCP tool needs is produced by a tool on the same list (Z-2, A-23; issue #10670).
//
// An agent stuck on "where do I get a project_id?" is an agent left stuck. For each list a connection
// can be served (the default list, and every tool under `?features=all`), this reads every top-level
// input that names an id (`*_id`, `*_ids`, `id`, a cursor, and the two shorthand ids `cloud_account`
// and `from_scans`) and fails unless some tool ON THAT LIST outputs it: under the same name (or its
// singular or plural), or under the producer named in PRODUCERS below, which is itself verified
// against the served output schemas so a renamed output cannot leave a stale alias passing.
//
// Read from the served definitions: the golden the snapshot test pins to `tools/list`.

import { propertyNames, readServedTools } from "./_mcp-golden.mjs";

export const title = "Every id an MCP tool takes is produced by another tool on the same list";

/** The inputs that carry an id under a name no output shares, and the tool and output key that produce it. */
const PRODUCERS = {
	cloud_account: [{ tool: "list_resources", key: "id", why: "a cloud account is listed with kind cloud_identity" }],
	from_scans: [{ tool: "scan_repo", key: "job_id", why: "each scan is a job scan_repo queues" }],
	scan_job_id: [{ tool: "scan_repo", key: "job_id", why: "the scan's job" }],
	claim_group_id: [{ tool: "list_claim_groups", key: "id", why: "each claim group's id" }],
	scim_group_id: [{ tool: "list_group_mapping_scim_groups", key: "id", why: "each SCIM group's id" }],
	cursor: [
		{ tool: "list_resources", key: "next_cursor", why: "a page's cursor is the previous page's next_cursor" },
		{ tool: "get_job_logs", key: "next_cursor", why: "a page's cursor is the previous page's next_cursor" },
	],
};

/** True for an input name that carries an id. */
function isIdInput(key) {
	return /(^|_)ids?$/.test(key) || key === "cursor" || Object.hasOwn(PRODUCERS, key);
}

/**
 * @param {{ root: string }} input
 * @returns {Promise<string[]>}
 */
export default async function check({ root }) {
	const served = readServedTools(root);
	if (!served.ok) return [served.finding];
	const findings = [];
	const outputsOf = (name) => propertyNames(served.tools.get(name)?.outputSchema);

	// Every alias names a served tool and an output key that tool really has.
	for (const [input, producers] of Object.entries(PRODUCERS)) {
		for (const { tool, key } of producers) {
			if (!served.tools.has(tool)) findings.push(`PRODUCERS.${input}: ${tool} is not a served tool`);
			else if (!outputsOf(tool).has(key)) findings.push(`PRODUCERS.${input}: ${tool} outputs no ${key}`);
		}
	}

	let measured = 0;
	for (const [label, list] of [["default list", served.lists.byDefault], ["?features=all", served.lists.all]]) {
		const listed = new Set(list);
		const outputs = new Set(list.flatMap((name) => [...outputsOf(name)]));
		for (const name of list) {
			const inputs = Object.keys(served.tools.get(name)?.inputSchema?.properties ?? {});
			for (const key of inputs.filter(isIdInput)) {
				measured++;
				const sameName = outputs.has(key) || outputs.has(key.replace(/_ids$/, "_id")) || outputs.has(`${key}s`);
				const aliased = (PRODUCERS[key] ?? []).some(({ tool, key: out }) => listed.has(tool) && outputsOf(tool).has(out));
				if (!sameName && !aliased) findings.push(`${label}: ${name}.${key} is produced by no tool on this list`);
			}
		}
	}
	if (measured === 0) findings.push("no id input was found on any list: nothing was measured");
	return findings;
}
