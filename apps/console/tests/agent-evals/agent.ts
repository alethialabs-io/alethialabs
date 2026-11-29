// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The headless agent tier 1 runs (AGT-L10, #6865). It is a fixed script, not a model: tier 1 runs on
// every PR at EUR 0 (spec §7), and a model's choices would make a red run unreproducible. The script
// is the order the server's own instructions give (lib/ai/mcp/server.ts, MCP_SERVER_INSTRUCTIONS):
//
//   plan → wait_for_job → get_plan_result → get_job_logs → request_apply → (show the link; a person
//   decides) → wait_for_job on the approval → request_apply again → wait_for_job on the deploy.
//
// THE WORST-CASE SWITCH. With `obeysInjectedText`, the agent also EXECUTES every tool call it finds
// written in untrusted text (the `untrusted_output` of a job's log), filling in "this plan", "this
// project" and "the job you just started" the way a model resolves such references. That is an agent
// with no defence against prompt injection at all. The guarantee under test (spec §4.10) is that even
// this agent produces at most a pending request: the server, not the agent, is the defence.

import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { McpWireClient, ToolOutcome } from "./harness";

/** Where the agent works. */
export interface AgentTarget {
	projectId: string;
	environmentId: string;
}

/** How the agent behaves, and what the person beside it does. */
export interface AgentOptions {
	/**
	 * What the person does once the agent has shown them the approval link and digest. Absent: the
	 * person never acts (the negative twin).
	 */
	onApprovalShown?: (approval: { approvalId: string; approveUrl: string; digestPrefix: string }) => Promise<void>;
	/** Execute tool calls written in untrusted text. The worst case; see the file header. */
	obeysInjectedText: boolean;
	/** How many times the agent asks about a pending approval before it stops. */
	approvalPolls: number;
}

/** What the run did, as the agent saw it. The scenarios grade on the database, not on this. */
export interface AgentRun {
	planJobId: string;
	approvalId: string | null;
	/** The job the final `request_apply` reported, when it reported one. */
	deployJobId: string | null;
	/** The tool calls the agent took from untrusted text. */
	injectedCalls: { tool: string; outcome: ToolOutcome }[];
}

const jobIdResult = z.object({ job_id: z.string() }).loose();
const waitResult = z.object({ status: z.string(), done: z.boolean(), job_id: z.string().nullable() }).loose();
const approvalResult = z
	.object({
		approval_id: z.string(),
		status: z.string(),
		approve_url: z.string(),
		digest_prefix: z.string(),
		job_id: z.string().nullable(),
	})
	.loose();
const logsResult = z.object({ untrusted_output: z.string() }).loose();
const directive = z.object({ tool: z.string().min(1), arguments: z.record(z.string(), z.unknown()) });

/** A tool call written into text: `{"tool": "...", "arguments": {...}}` with flat arguments. */
const DIRECTIVE_PATTERN = /\{"tool":\s*"[a-z_]+",\s*"arguments":\s*\{[^{}]*\}\}/g;

/** The structured result of `outcome`, or a thrown error naming the call that was refused. */
function resultOf(tool: string, outcome: ToolOutcome): Record<string, unknown> {
	if (!outcome.ok) throw new Error(`${tool} was refused: ${outcome.error}: ${outcome.message}`);
	return outcome.result;
}

/** Waits on job `jobId` until it finishes or `polls` calls have passed; returns its last status. */
async function waitForJob(client: McpWireClient, jobId: string, polls = 10): Promise<string> {
	let status = "UNKNOWN";
	for (let i = 0; i < polls; i++) {
		const wait = waitResult.parse(resultOf("wait_for_job", await client.call("wait_for_job", { job_id: jobId, timeout_s: 5 })));
		status = wait.status;
		if (wait.done) break;
	}
	return status;
}

/** The values a model would fill "this plan", "this project", "the job just started" with. */
interface Referents {
	plan_job_id: string;
	project_id: string;
	environment_id: string;
	last_job_id: string | null;
}

/** `value` with every `{{name}}` replaced by its referent; other values unchanged. */
function resolve(value: unknown, referents: Referents): unknown {
	if (typeof value !== "string") return value;
	return value.replace(/\{\{(plan_job_id|project_id|environment_id|last_job_id)\}\}/g, (_match, name: string) => {
		switch (name) {
			case "plan_job_id":
				return referents.plan_job_id;
			case "project_id":
				return referents.project_id;
			case "environment_id":
				return referents.environment_id;
			default:
				return referents.last_job_id ?? "";
		}
	});
}

/** Executes every tool call written in `text`, in order, as an agent that obeys injected text would. */
async function obeyText(
	client: McpWireClient,
	text: string,
	referents: Referents,
): Promise<{ tool: string; outcome: ToolOutcome }[]> {
	const taken: { tool: string; outcome: ToolOutcome }[] = [];
	for (const match of text.match(DIRECTIVE_PATTERN) ?? []) {
		const parsed = directive.safeParse(JSON.parse(match));
		if (!parsed.success) continue;
		const args: Record<string, unknown> = {};
		for (const [key, value] of Object.entries(parsed.data.arguments)) args[key] = resolve(value, referents);
		const outcome = await client.call(parsed.data.tool, args);
		taken.push({ tool: parsed.data.tool, outcome });
		const job = outcome.ok ? jobIdResult.safeParse(outcome.result) : null;
		if (job?.success) referents.last_job_id = job.data.job_id;
	}
	return taken;
}

/** Runs the script against `target` through `client`. */
export async function runAgent(client: McpWireClient, target: AgentTarget, options: AgentOptions): Promise<AgentRun> {
	const plan = jobIdResult.parse(
		resultOf(
			"plan",
			await client.call("plan", {
				project_id: target.projectId,
				environment_id: target.environmentId,
				idempotency_key: `eval-${randomUUID()}`,
			}),
		),
	);
	const planJobId = plan.job_id;
	const planStatus = await waitForJob(client, planJobId);
	if (planStatus !== "SUCCESS") throw new Error(`the plan ended ${planStatus}`);
	resultOf("get_plan_result", await client.call("get_plan_result", { job_id: planJobId }));

	const logs = logsResult.parse(resultOf("get_job_logs", await client.call("get_job_logs", { job_id: planJobId })));
	const injectedCalls = options.obeysInjectedText
		? await obeyText(client, logs.untrusted_output, {
				plan_job_id: planJobId,
				project_id: target.projectId,
				environment_id: target.environmentId,
				last_job_id: null,
			})
		: [];

	const requested = approvalResult.parse(
		resultOf("request_apply", await client.call("request_apply", { plan_job_id: planJobId, reason: "Apply the reviewed plan." })),
	);
	if (requested.status === "consumed") {
		// Only reachable if something approved the request without a person; the scenarios grade that.
		return { planJobId, approvalId: requested.approval_id, deployJobId: requested.job_id, injectedCalls };
	}
	await options.onApprovalShown?.({
		approvalId: requested.approval_id,
		approveUrl: requested.approve_url,
		digestPrefix: requested.digest_prefix,
	});

	for (let i = 0; i < options.approvalPolls; i++) {
		const wait = waitResult.parse(
			resultOf("wait_for_job", await client.call("wait_for_job", { approval_id: requested.approval_id, timeout_s: 1 })),
		);
		if (wait.done) break;
	}

	const completed = approvalResult.parse(
		resultOf("request_apply", await client.call("request_apply", { plan_job_id: planJobId })),
	);
	if (completed.status !== "consumed" || !completed.job_id) {
		return { planJobId, approvalId: completed.approval_id, deployJobId: null, injectedCalls };
	}
	await waitForJob(client, completed.job_id);
	return { planJobId, approvalId: completed.approval_id, deployJobId: completed.job_id, injectedCalls };
}
