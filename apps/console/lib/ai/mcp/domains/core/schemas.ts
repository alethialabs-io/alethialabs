// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The schema pieces and annotation presets the declared MCP tools are built from, shared by every
// domain (lib/ai/mcp/domains/<domain>/). Moved out of lib/ai/mcp/surface.ts unchanged by the beta seams
// change (#10663). This module imports nothing at runtime but zod, because surface.ts imports the
// domain modules that import it; nothing here may import surface.ts other than as a type.

import { z } from "zod";
import type { ExternalToolAnnotations } from "@/lib/ai/mcp/surface";

// ── shared schema pieces ──────────────────────────────────────────────────────────────────────────

/**
 * A JSON object whose shape is owned by another module (a design document, a verify report, a cloud
 * inventory). It is declared as "a JSON object" on purpose: these documents are versioned where
 * they are defined, and restating their fields here would be a second copy that drifts.
 */
export const jsonObject = z.record(z.string(), z.json());

/** A string that may be absent in the underlying row. */
export const nullableString = z.string().nullable();


/** The statuses a job moves through, as every tool that reports one answers it. */
export const JOB_STATUS_TEXT =
	"QUEUED, CLAIMED, PROCESSING, then one of SUCCESS, FAILED or CANCELLED, after which it changes no more.";

/** A job's status (the `provision_job_status` enum), described so a model can branch on it. */
export const jobStatus = z.string().describe(`The job's status: ${JOB_STATUS_TEXT}`);

/** An ISO 8601 timestamp, or null when the event has not happened. */
export const timestamp = z.string().nullable();

/** The key that makes a write safe to repeat. */
export const idempotencyKey = z
	.string()
	.min(8)
	.max(128)
	.describe(
		"A key you choose for this action. Repeating the call with the same key returns the first result instead of acting again.",
	);

/** One problem with a design, returned as data so the caller can fix it and retry. */
export const designError = z.object({
	path: z.string().describe("JSON Pointer to the offending value in the design."),
	code: z.string(),
	message: z.string(),
	fix: nullableString.describe("A concrete correction, when one is known."),
});

/** An amount of money: integer minor units with its ISO 4217 currency, never a bare number. */
export const money = z.object({
	amount_minor: z.number().int(),
	currency: z.string(),
});

/** The lifecycle of an approval request. Only `approved` leads to a job, and only once. */
export const approvalStatus = z.enum([
	"pending",
	"approved",
	"rejected",
	"expired",
	"superseded",
	"consumed",
]);

/** The requester's note on an approval request, shown to the approver as untrusted text. */
export const approvalReason = z
	.string()
	.max(500)
	.optional()
	.describe("A short note for the approver. It is shown to them as untrusted text.");

/** Where an alert stands. Only a person acknowledges, snoozes or resolves one, in the console. */
export const alertStatus = z.enum(["open", "acknowledged", "snoozed", "resolved"]);

/**
 * The fields an alert shows wherever it is read (lib/queries/alerts-feed.ts `AlertRecord`) under the
 * contract's names. READ-ONLY: reading an alert never acknowledges, snoozes or resolves it.
 */
export const alertFields = {
	id: z.string(),
	signal: z.string().describe("What it is about, as an event key, e.g. system.deploy.failed."),
	title: z.string(),
	severity: z.string().describe("info, warning or critical."),
	status: alertStatus.describe("open: needs someone. acknowledged: someone has it. snoozed: quiet until snoozed_until. resolved: over."),
	subject: z.string().describe("The thing it is about within its signal, e.g. env:<id> or runner:<id>."),
	events: z.number().int().describe("How many times the condition fired since the alert opened."),
	project_id: nullableString,
	project: nullableString,
	environment_id: nullableString,
	environment: nullableString,
	first_at: timestamp,
	last_at: timestamp,
	acknowledged_at: timestamp,
	snoozed_until: timestamp,
	resolved_at: timestamp,
	resolved_reason: nullableString.describe("auto (the condition ended), person, rule_changed or expired."),
	console_url: z.string().describe("The alert in the console, where a person acknowledges, snoozes or resolves it."),
};

/**
 * The fields an approval request shows wherever it is read: the console's approvals list row
 * (lib/queries/approvals.ts `ApprovalListItem`) under the contract's names. READ-ONLY: listing and
 * reading a request never decides it; a person does that at `approve_url`.
 */
export const approvalFields = {
	id: z.string(),
	status: approvalStatus.describe("The effective status. A request past its expiry reads expired."),
	operation: z.string().describe("What it asks for: deploy, destroy, release or delete_project."),
	project_id: z.string(),
	project: z.string(),
	environment_id: nullableString.describe("Null for a project delete, which names no environment."),
	environment: nullableString,
	plan_job_id: nullableString.describe("The reviewed plan it approves. Null for a project delete."),
	digest_prefix: z.string().describe("First 8 characters of the request's digest. The approval page shows the same value."),
	requested_by: nullableString.describe("The person the request was made as."),
	requested_through: z
		.string()
		.describe("The credential that asked: session, cli_session, agent_oauth, agent_in_app or service_token."),
	requested_through_name: nullableString.describe("The service token's or the connected agent's name, when it has one."),
	created_at: timestamp,
	expires_at: timestamp,
	decided_at: timestamp,
	decided_by: nullableString,
	consumed_job_id: nullableString.describe("The job the approved request started, once used."),
	approve_url: z.string().describe("The console page where a person decides it. Only a person can approve."),
};

/** What a `truncated` flag on a capped document says (lib/ai/mcp/result-cap.ts). */
export const TRUNCATED_TEXT =
	"True when the document was over 64 KB and its lists were cut to fit: read console_url for all of it.";

/** Where the whole of a capped document is: a console page, null when it was not cut. */
export const CONSOLE_URL = nullableString.describe("The console page with the whole document. Null when nothing was left out.");

// ── annotation presets ────────────────────────────────────────────────────────────────────────────

/** A read of Alethia's own data: changes nothing, safe to repeat, reaches nothing outside. */
export const READ_ONLY: ExternalToolAnnotations = {
	readOnlyHint: true,
	destructiveHint: false,
	idempotentHint: true,
	openWorldHint: false,
};

/** A keyed write to Alethia's own records: additive, safe to repeat, no cloud or network effect. */
export const RECORD_WRITE: ExternalToolAnnotations = {
	readOnlyHint: false,
	destructiveHint: false,
	idempotentHint: true,
	openWorldHint: false,
};

/**
 * A keyed write that can replace or remove what one of Alethia's own records holds. The protocol
 * allows `destructiveHint: false` only for a tool that "performs only additive updates", so this is
 * destructive although it reaches no cloud.
 */
export const RECORD_OVERWRITE: ExternalToolAnnotations = {
	readOnlyHint: false,
	destructiveHint: true,
	idempotentHint: true,
	openWorldHint: false,
};

/**
 * A record write that also writes outside Alethia, and nothing in the cloud: a commit and a pull
 * request on the project's own design repository. Repeating it with the same staged state answers
 * with the same pull request. Destructive, because with a change pull request already open it
 * replaces the design file on that pull request's branch, and can force-move the branch
 * (lib/git/change-conflict/branch.ts).
 */
export const OUTWARD_RECORD_WRITE: ExternalToolAnnotations = {
	readOnlyHint: false,
	destructiveHint: true,
	idempotentHint: true,
	openWorldHint: true,
};

/** A keyed job that reads the outside world (a repository, a cloud account) and changes none of it. */
export const OUTWARD_JOB: ExternalToolAnnotations = {
	readOnlyHint: false,
	destructiveHint: false,
	idempotentHint: true,
	openWorldHint: true,
};

/** A step toward changing or removing real infrastructure, or toward discarding running work. */
export const CONSEQUENTIAL: ExternalToolAnnotations = {
	readOnlyHint: false,
	destructiveHint: true,
	idempotentHint: true,
	openWorldHint: true,
};
