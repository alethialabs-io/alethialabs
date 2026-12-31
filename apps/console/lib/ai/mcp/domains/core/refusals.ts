// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// THE REFUSAL CODES THE MCP SURFACE ANSWERS, each with the next step an agent can take (A-23, STD-05
// M5/M6). An agent must never be left stuck: every refused call answers a stable snake_case `error`,
// a `next_step` (a tool to call, a field to fix, or what to ask the user), and, where only a person can
// act, a `console_url` to the page where they do (tool-error.ts, server.ts).
//
// HOW IT IS READ. A refusal that knows its own next step (`McpToolRefusal`'s guidance) says it; else
// the step for its code here; else the step for its family (an `ActionRefusal`'s kind: `not_found`,
// `forbidden`, `conflict`, …); else `refused`'s. So no refusal goes out without a next step, and a new
// domain code is answered sensibly before anyone lists it.
//
// WHAT ENFORCES IT. scripts/beta-checks/refusal-next-action.mjs reads this table and every code the
// MCP modules raise (`new McpToolRefusal("<code>"`, and the tables of codes they raise from), and fails
// on a raised code missing here, a code that is not snake_case, an entry with no next step, and an
// entry that says a person must act without naming the console page. Each entry stays on the lines
// the check reads: `<code>: {` then `nextStep:` then, for a person, `page:`.
//
// RULINGS THE WORDING HOLDS TO. A person approves every cloud change; no tool approves. An agent or a
// token never changes an environment's release rule and never uses the emergency rollback.
//
// Pure data: no imports at runtime, so the route, the server and the check can all read it.

/** A console page a person acts on, as a path under the organization (`/<org>/~/<page>`). */
export const CONSOLE_PAGES = {
	connectors: "connectors",
	agent_settings: "settings/agents",
	members: "settings/members",
	billing: "settings/billing",
	usage: "usage",
} as const;

/** One console page a refusal can send a person to. */
export type ConsolePage = keyof typeof CONSOLE_PAGES;

/** What an agent is told to do about one refusal code. */
export interface RefusalGuidanceEntry {
	/** One sentence for the agent: the tool to call, the field to fix, or what to ask the user. */
	nextStep: string;
	/** Set when only a person can clear it: the console page they do it on. */
	page?: ConsolePage;
}

/** Every refusal code the surface is known to answer, with its next step. Keep one entry per code. */
export const REFUSALS = {
	// ── families: an ActionRefusal's kind, and the generic answers ────────────────────────────────
	invalid_input: {
		nextStep: "Fix the arguments the message names and call again; the tool's input schema lists every allowed key.",
	},
	validation: {
		nextStep: "Fix the fields the message names and call again.",
	},
	not_found: {
		nextStep:
			"Read the id again from the tool that produces it (list_resources, create_project, scan_repo or plan); ids are the UUIDs those tools return, never names.",
	},
	forbidden: {
		nextStep:
			"The person this connection acts for lacks that permission. Tell the user; an organization owner or admin can grant it at console_url.",
		page: "members",
	},
	conflict: {
		nextStep: "Read the item again for its current state, then retry against what you read.",
	},
	duplicate_key: {
		nextStep: "Send each change once per call, then call again for the rest.",
	},
	entitlement: {
		nextStep: "The organization's plan does not include this. Tell the user; an owner can change the plan at console_url.",
		page: "billing",
	},
	unauthenticated: {
		nextStep: "Tell the user to connect this MCP server again in their client.",
	},
	rate_limited: {
		nextStep: "Wait until retry_at (or a minute when it is null), then call again with the same arguments.",
	},
	insufficient_scope: {
		nextStep:
			"Tell the user to disconnect this MCP server in their client, connect it again and grant the scope the message names; console_url lists their agent connections.",
		page: "connectors",
	},
	feature_not_selected: {
		nextStep:
			"This connection's URL names its tool groups, and only a person can change it. Do the task with the tools you are listed, or tell the user to add the group the message names to ?features= in the connector URL (or use ?features=all) and reconnect; console_url lists their agent connections.",
		page: "connectors",
	},
	unexpected: {
		nextStep: "Try again once. If it fails again, tell the user and call send_feedback with what you called.",
	},
	network: {
		nextStep: "Try again once with the same arguments.",
	},
	stale_client: {
		nextStep: "Try again once with the same arguments.",
	},
	internal_error: {
		nextStep: "Try again once. If it fails again, tell the user and call send_feedback with what you called.",
	},
	refused: {
		nextStep: "Show the user the message: it says what to change. Change it, then call again.",
	},

	// ── the golden path: queueing a plan or a deploy ─────────────────────────────────────────────
	job_refused: {
		nextStep:
			"Show the user the message: it names what to change. Change it with apply_design_patch when it is in the design, then call plan again.",
	},
	no_cloud_account: {
		nextStep:
			"Only a person can connect a cloud account: give the user console_url. Then call list_resources with kind cloud_identity for its id, link it with apply_design_patch (replace /project/cloud_identity_id), and call plan again.",
		page: "connectors",
	},
	cloud_not_verified: {
		nextStep:
			"Only a person can verify a cloud account: give the user console_url. Once list_resources with kind cloud_identity shows it verified, call plan again.",
		page: "connectors",
	},
	agent_access_disabled: {
		nextStep: "Agent access is off for this organization. Tell the user; an owner can turn it on at console_url.",
		page: "agent_settings",
	},
	agents_not_on_production: {
		nextStep:
			"This organization keeps agents off production. Work in a development or staging environment (create_environment), or ask a person to deploy production from the console.",
		page: "agent_settings",
	},

	// ── approvals: requesting one, and what consumes it (lib/approvals/refusal.ts) ───────────────
	approval_required: {
		nextStep: "Call the request tool (request_apply or request_destroy), give the user its approve_url and digest, then wait_for_job with the approval_id.",
	},
	approval_invalid: {
		nextStep: "The approval no longer matches what would run. Call plan again, then request_apply with the new plan_job_id.",
	},
	plan_not_approvable: {
		nextStep:
			"Read get_plan_result for the plan's status and verify verdict, fix what failed with apply_design_patch, call plan again and request approval of the new plan.",
	},
	not_pending: {
		nextStep: "Call wait_for_job with the approval_id to read how it was decided; request a new approval if it expired or was rejected.",
	},
	not_permitted: {
		nextStep:
			"The organization's agent policy refuses this here, for example agents kept off production. Work in another environment, or tell the user; an owner sets the policy at console_url.",
		page: "agent_settings",
	},
	policy_refused: {
		nextStep: "The organization's agent policy changed since the request. Tell the user; an owner sets the policy at console_url.",
		page: "agent_settings",
	},
	not_a_person: {
		nextStep: "Only a person signed in to the console decides an approval. Give the user the approve_url.",
	},
	reauthentication_required: {
		nextStep: "The person must sign in to the console again before deciding. Give the user the approve_url again.",
	},
	self_approval: {
		nextStep: "The organization requires another person to approve. Ask the user to send the approve_url to a teammate.",
	},
	confirmation_mismatch: {
		nextStep: "The person typed the wrong environment name on the approval page. Ask them to open the approve_url again.",
	},
	full_review_required: {
		nextStep: "This change is approved only in the full review. Give the user the approve_url; it opens there.",
	},
	delete_blocked: {
		nextStep:
			"Something in it still runs. Call list_delete_blockers (listed with ?features=operations) and resolve each row with request_destroy or request_release, then call again.",
	},

	// ── scans and prices ─────────────────────────────────────────────────────────────────────────
	scan_not_ready: {
		nextStep: "Call wait_for_job with the scan's job id, then call compare_providers again.",
	},
	scan_failed: {
		nextStep: "Call scan_repo again with a new idempotency_key; get_job_logs on the failed scan says why it failed.",
	},

	// ── the organization's AI allowance (budget-refusal.ts sets each one's own step) ─────────────
	ai_session_budget_exhausted: {
		nextStep: "Call again with the same idempotency_key at retry_at, or ask an organization admin to raise the limit.",
	},
	ai_weekly_budget_exhausted: {
		nextStep: "Call again with the same idempotency_key at retry_at, or ask an organization admin to raise the limit.",
	},
	ai_credits_exhausted: {
		nextStep: "Do not retry in a loop. Tell the user; an organization admin can add AI credits at console_url.",
		page: "usage",
	},
	ai_paused: {
		nextStep: "Do not retry in a loop. Tell the user; an organization admin can resume AI at console_url.",
		page: "usage",
	},
	ai_not_enabled: {
		nextStep: "Tell the user; an organization admin can turn on AI for the organization at console_url.",
		page: "billing",
	},
} as const satisfies Record<string, RefusalGuidanceEntry>;

/** One code {@link REFUSALS} lists. */
export type RefusalCode = keyof typeof REFUSALS;

/** True when `code` is listed in {@link REFUSALS}. */
export function isListedRefusal(code: string): code is RefusalCode {
	return Object.hasOwn(REFUSALS, code);
}

/** What to tell the agent for `code`, falling back to `family` and then to `refused`. */
export function refusalGuidance(code: string, family?: string): RefusalGuidanceEntry {
	if (isListedRefusal(code)) return REFUSALS[code];
	if (family !== undefined && isListedRefusal(family)) return REFUSALS[family];
	return REFUSALS.refused;
}

/** The path of a console page in organization `orgSlug`. */
export function consolePagePath(orgSlug: string, page: ConsolePage): string {
	// Encoded, so no address can turn the path into another origin's (`//host`) once resolved.
	return `/${encodeURIComponent(orgSlug)}/~/${CONSOLE_PAGES[page]}`;
}
