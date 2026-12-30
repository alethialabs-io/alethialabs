// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// "Do this from your agent" (create-project SPEC §3, the disclosure): the create this form holds, said
// as the sentence to give an agent and the MCP call it becomes. One pure function builds both from
// the form's values, and a unit test parses the call with the tool's own input schema, so the
// disclosure cannot show a call the tool refuses.
//
// Copied text is runnable: the form's own idempotency key and the scans it already ran, never a
// placeholder. The terminal line is `alethia project create` with `--template` (`blank` for a blank
// start) or `--from-scan`, which makes the same create (one production environment) through the same
// planner; tests/components/create-project/agent-request.test.ts holds the three equal.

import type { CreateProjectOutput } from "./create-project.wizard";

/** The `create_project` arguments the MCP block shows. */
export interface AgentCreateArgs {
	name: string;
	region: string;
	cloud_account?: string;
	template?: "standard" | "ai" | "custom";
	from_scans?: string[];
	idempotency_key: string;
}

/** The create, three ways. */
export interface AgentRequest {
	readonly sentence: string;
	readonly mcp: AgentCreateArgs;
	/** The `alethia project create` line that makes the same create. */
	readonly cli: string;
}

/** What the sentence names: the account and the repositories, in words. */
export interface AgentRequestWords {
	/** The chosen account's name, or null without one. */
	readonly account: string | null;
	/** `owner/name` of each repository added, in order. */
	readonly repos: readonly string[];
}

/** Why the form cannot say a create to an agent yet: what the panel tells the person instead. */
export type AgentGap = "name" | "region" | "draft" | "attach" | "describe" | "account" | "repository";

/** What the form still lacks before it can say a create to an agent, or null when it can say one. */
export function agentGap(values: CreateProjectOutput): AgentGap | null {
	if (values.name.trim() === "") return "name";
	if (values.region === "") return "region";
	if (values.attemptId === "") return "draft";
	// The bring-your-own starts attach a chart or module on Architecture: nothing to say to an agent here.
	if (values.source === "byo-helm" || values.source === "byo-iac") return "attach";
	// Describe it's proposal is the assistant's own, made on this page: there is no create to hand over.
	if (values.source === "describe") return "describe";
	const template = values.source === "standard" || values.source === "ai" || values.source === "custom";
	if (template && values.identityId === "") return "account";
	if (values.source === "import" && values.repos.length === 0) return "repository";
	return null;
}

/** The create the form holds, as an agent request and its MCP arguments; null while {@link agentGap} names a gap. */
export function toAgentRequest(values: CreateProjectOutput, words: AgentRequestWords): AgentRequest | null {
	if (agentGap(values) !== null) return null;
	const name = values.name.trim();
	const account = values.identityId === "" ? undefined : values.identityId;
	const template = values.source === "standard" || values.source === "ai" || values.source === "custom" ? values.source : undefined;
	const scans = values.source === "import" ? values.repos.map((r) => r.scanJobId) : undefined;

	const mcp: AgentCreateArgs = {
		name,
		region: values.region,
		...(account ? { cloud_account: account } : {}),
		...(template ? { template } : {}),
		...(scans ? { from_scans: scans } : {}),
		idempotency_key: values.attemptId,
	};
	const from = words.repos.length > 0 ? ` from ${words.repos.join(" and ")}` : "";
	const where = words.account ? ` on ${words.account} in ${values.region}` : ` in ${values.region}`;
	const kind = template ? ` from the ${template} template` : "";
	const sentence = `Create the Alethia project ${name}${from}${kind}${where}.`;

	return { sentence, mcp, cli: cliLine(mcp) };
}

/** One shell word: as is when it is plainly safe, else single-quoted. Pure. */
function shellWord(word: string): string {
	return /^[A-Za-z0-9._\-/:@]+$/.test(word) ? word : `'${word.replace(/'/g, `'\\''`)}'`;
}

/**
 * The `alethia project create` line for the same arguments. Pure. A blank start says
 * `--template blank`: without a template or scans the CLI makes its own default (a production and a
 * preview environment), not the page's one production environment. `--no-manifest`, so an
 * alethia.yaml in the directory it is pasted into cannot change the project.
 */
export function cliLine(args: AgentCreateArgs): string {
	const parts = ["alethia", "project", "create", shellWord(args.name), "--region", shellWord(args.region)];
	if (args.cloud_account) parts.push("--cloud-account", shellWord(args.cloud_account));
	if (args.template) parts.push("--template", args.template);
	for (const id of args.from_scans ?? []) parts.push("--from-scan", shellWord(id));
	if (!args.template && !args.from_scans) parts.push("--template", "blank");
	parts.push("--no-manifest", "--idempotency-key", shellWord(args.idempotency_key));
	return parts.join(" ");
}

/** The MCP block's text: the call, as an agent would make it. */
export function mcpCallText(args: AgentCreateArgs): string {
	return `create_project(${JSON.stringify(args, null, 2)})`;
}
