// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The `access` MCP tools for audit-log streaming (#8660): the status and the published egress
// addresses, the destinations with their delivery state (never a secret), and a change request to
// create an S3 destination, edit, re-validate, pause, resume or delete one.
//
// `lib/ai/mcp/surface.ts` spreads AUDIT_STREAM_TOOLS into the declared surface and
// `lib/ai/mcp/identity/index.ts` dispatches createAuditStreamHandlers below. Every tool follows the
// scope rule in ./contract.ts:
//
//   - a read is declared with `kind: "read"`, `scope: ACCESS_READ_SCOPE`, `annotations: ACCESS_READ`,
//     and served with `served` over the same server-side reads the console's audit-stream page uses
//     (lib/rpc/procedures/audit-stream.ts), run as the token's actor, so they ask the PDP what the
//     page asks: `member:view` for the status, `member:manage_members` for the destinations;
//   - the one write, `request_audit_stream_change`, is a change request: served with
//     `servedAccessChange`, it records the change for a person to approve and calls nothing that
//     changes the setting. Its `change` is checked here against, and recorded in, exactly the input
//     the access-change family (lib/approvals/access-change/families/audit-stream.ts) runs through
//     the console's own write when the person approves, so a change the family would refuse is never
//     recorded;
//   - no field of either is named for a secret, and every output names its fields.
//
// NO SECRET CROSSES. A destination's secret (a webhook signing key, a Splunk HEC token, a Datadog API
// key) is write-only everywhere, and here it is absent: the outputs are built from the CLI's answer
// schemas, which say only `credential_stored`; no input takes one; and every change object is strict,
// so a `secret` an agent adds is refused rather than dropped. Creating a webhook, Splunk HEC or
// Datadog destination, or replacing a secret, therefore needs a person, at the console or with
// `alethia audit-stream create` / `update --secret-stdin` — `request_audit_stream_change` says so. An
// S3 destination assumes an IAM role and stores no secret, so an agent may ask for one.
//
// Import nothing from surface.ts except types: it imports this module.

import { z } from "zod";
import type { ExternalToolContract } from "@/lib/ai/mcp/surface";
import { type HandledTool, served } from "@/lib/ai/mcp/served";
import { runWithActor } from "@/lib/authz/actor-context";
import { auditStreamConfigSchema } from "@/lib/validations/audit-stream";
import {
	type AuditStreamChange,
	auditStreamChangeSchema,
	auditStreamDestinationWire,
	auditStreamDestinationWireOf,
	auditStreamStatusWire,
	auditStreamStatusWireOf,
} from "@/lib/validations/cli-audit-stream";
import {
	ACCESS_CHANGE_REQUEST,
	ACCESS_CHANGE_SCOPE,
	ACCESS_GROUP,
	ACCESS_READ,
	ACCESS_READ_SCOPE,
	accessChangeInput,
	accessChangeRequestOutput,
} from "./contract";
import { type AccessHandlerDeps, type DescribedChange, servedAccessChange } from "./served";

/** A destination id, as list_audit_stream_destinations answers it. */
const destinationId = z.uuid().describe("The destination's id, from list_audit_stream_destinations.");

const [webhookConfig, , datadogConfig, s3Config] = auditStreamConfigSchema.options;

/** The S3 settings an agent may ask for: a bucket, its region, a key prefix and the role to assume. */
const s3Input = z.strictObject({
	bucket: s3Config.shape.bucket.describe("The S3 bucket the events are written to."),
	region: s3Config.shape.region.describe("The bucket's AWS region, such as eu-central-1."),
	prefix: s3Config.shape.prefix.describe("A key prefix ending in /, such as alethia/. Optional."),
	role_arn: s3Config.shape.role_arn.describe(
		"The IAM role Alethia assumes through its OIDC issuer to write to the bucket. Its trust policy must name this organization's stream.",
	),
});

/**
 * The settings an edit may write, by kind. A Splunk HEC destination's settings cannot be edited here:
 * Splunk receives the stored token at the URL in them, so an edit could send it somewhere new.
 */
const editableConfigInput = z
	.discriminatedUnion("kind", [z.strictObject(webhookConfig.shape), z.strictObject(datadogConfig.shape), z.strictObject(s3Config.shape)])
	.describe("The destination's new settings, of its own kind. Webhook, Datadog or S3 only.");

/**
 * The changes `request_audit_stream_change` can ask for, one per action. None of them carries a
 * secret, and each is STRICT: a key it does not name is refused, not silently dropped.
 */
const auditStreamChangeInput = z.discriminatedUnion("action", [
	z
		.strictObject({
			action: z.literal("create_s3_destination"),
			name: z.string().describe("The destination's display name."),
			s3: s3Input,
		})
		.describe("Create an S3 destination. It needs no secret: Alethia assumes the role. Streaming starts when it is created, with no backfill."),
	z
		.strictObject({
			action: z.literal("update_destination"),
			destination_id: destinationId,
			name: z.string().optional().describe("A new display name."),
			config: editableConfigInput.optional(),
		})
		.describe("Rename a destination or change its settings; its stored secret is kept. The edit re-validates it, so a failing or invalid destination is tried again at once."),
	z
		.strictObject({ action: z.literal("revalidate_destination"), destination_id: destinationId })
		.describe("Check a failing or invalid destination's settings again and try it at once, from where it stopped."),
	z
		.strictObject({ action: z.literal("pause_destination"), destination_id: destinationId })
		.describe("Stop sending to a destination. Events written while it is paused are sent when it resumes."),
	z
		.strictObject({ action: z.literal("resume_destination"), destination_id: destinationId })
		.describe("Start sending to a paused destination again, from where it stopped."),
	z
		.strictObject({ action: z.literal("delete_destination"), destination_id: destinationId })
		.describe("Delete a destination and its stored secret. Nothing more is sent to it."),
]);

/** The declared tools of this feature, in listing order. */
export const AUDIT_STREAM_TOOLS = {
	get_audit_stream_status: {
		title: "Read the audit-stream status",
		description:
			"Read whether the organization's plan includes audit-log streaming, whether the caller may change destinations, the destination limit, whether this instance allows private addresses, and the egress addresses deliveries leave from. egress.published is false until a fixed set is published; a self-managed instance never publishes one.",
		kind: "read",
		scope: ACCESS_READ_SCOPE,
		group: ACCESS_GROUP,
		annotations: ACCESS_READ,
		inputSchema: z.object({}),
		outputSchema: auditStreamStatusWire,
		replaces: [],
	},
	list_audit_stream_destinations: {
		title: "List audit-stream destinations",
		description:
			"List the organization's audit-log streaming destinations, oldest first: each one's kind and settings, whether it is enabled, its state (active, failing or invalid), its consecutive failures, its last error and its last attempt and success. No destination's secret is ever returned; credential_stored says only whether one is stored. Needs a caller who may manage members, because a URL can carry a token.",
		kind: "read",
		scope: ACCESS_READ_SCOPE,
		group: ACCESS_GROUP,
		annotations: ACCESS_READ,
		inputSchema: z.object({}),
		outputSchema: z.object({ destinations: z.array(auditStreamDestinationWire) }),
		replaces: [],
	},
	request_audit_stream_change: {
		title: "Request an audit-stream change",
		description:
			"Ask a person to approve a change to the organization's audit-log streaming: create an S3 destination, rename or edit a destination, re-validate, pause, resume or delete one. Nothing changes until a person approves it in the console; give them approve_url. This tool cannot create a webhook, Splunk HEC or Datadog destination, replace a destination's secret, or edit a Splunk HEC destination's settings: those involve a secret that only a person may handle, so ask a person to run `alethia audit-stream create` or `alethia audit-stream update --secret-stdin`, or use the console's audit-stream settings.",
		kind: "write",
		scope: ACCESS_CHANGE_SCOPE,
		group: ACCESS_GROUP,
		annotations: ACCESS_CHANGE_REQUEST,
		inputSchema: accessChangeInput({ change: auditStreamChangeInput }),
		outputSchema: accessChangeRequestOutput,
		replaces: [],
	},
} satisfies Record<string, ExternalToolContract>;

/** The name of one of this feature's tools. */
export type AuditStreamToolName = keyof typeof AUDIT_STREAM_TOOLS;

/** The reads behind the tools, loaded when a tool is called so the declarations stay light. */
const reads = () => import("@/lib/rpc/procedures/audit-stream");

/** The change in the family's input, and the sentence the approval page shows for it. */
function familyChangeOf(change: z.output<typeof auditStreamChangeInput>): { summary: string; change: AuditStreamChange } {
	switch (change.action) {
		case "create_s3_destination": {
			const { bucket, region, prefix, role_arn } = change.s3;
			return {
				summary: `Create the S3 audit-stream destination "${change.name}": write every activity-log event to s3://${bucket}/${prefix ?? ""} in ${region}, as the role ${role_arn}.`,
				change: {
					action: "create_s3",
					name: change.name,
					config: { kind: "s3", bucket, region, ...(prefix === undefined ? {} : { prefix }), role_arn },
				},
			};
		}
		case "update_destination": {
			if (change.name === undefined && change.config === undefined) {
				throw new Error("Name a new name or new settings; to try a destination again unchanged, ask for revalidate_destination.");
			}
			const parts = [
				...(change.name === undefined ? [] : [`rename it to "${change.name}"`]),
				...(change.config === undefined ? [] : [`set its ${change.config.kind} settings to ${JSON.stringify(change.config)}`]),
			];
			return {
				summary: `Edit audit-stream destination ${change.destination_id}: ${parts.join(" and ")}. Its stored secret is kept, and it is tried again at once.`,
				change: {
					action: "update",
					id: change.destination_id,
					...(change.name === undefined ? {} : { name: change.name }),
					...(change.config === undefined ? {} : { config: change.config }),
				},
			};
		}
		case "revalidate_destination":
			return {
				summary: `Re-validate audit-stream destination ${change.destination_id}: check its settings again and try it at once, from where it stopped.`,
				change: { action: "revalidate", id: change.destination_id },
			};
		case "pause_destination":
			return {
				summary: `Pause audit-stream destination ${change.destination_id}: nothing is sent to it until it is resumed.`,
				change: { action: "set_enabled", id: change.destination_id, enabled: false },
			};
		case "resume_destination":
			return {
				summary: `Resume audit-stream destination ${change.destination_id}, from where it stopped.`,
				change: { action: "set_enabled", id: change.destination_id, enabled: true },
			};
		case "delete_destination":
			return {
				summary: `Delete audit-stream destination ${change.destination_id} and its stored secret. Nothing more is sent to it.`,
				change: { action: "delete", id: change.destination_id },
			};
	}
}

/**
 * The change a person is asked to approve: checked against the family's own schema here, so a change
 * the console would refuse is never recorded, and the sentence the approval page shows for it.
 */
function describeAuditStreamChange(change: z.output<typeof auditStreamChangeInput>): DescribedChange {
	const described = familyChangeOf(change);
	const parsed = auditStreamChangeSchema.safeParse(described.change);
	if (!parsed.success) throw new Error(parsed.error.issues[0]?.message ?? "The change is not valid.");
	return { summary: described.summary, change: z.json().parse(parsed.data) };
}

/** The handler of each of this feature's tools, over `deps`. */
export function createAuditStreamHandlers(deps: AccessHandlerDeps): Record<AuditStreamToolName, HandledTool> {
	const tools = AUDIT_STREAM_TOOLS;
	return {
		get_audit_stream_status: served(tools.get_audit_stream_status, async (_input, ctx) =>
			auditStreamStatusWireOf(await runWithActor(ctx.actor, async () => (await reads()).readAuditStreamBootstrap())),
		),
		list_audit_stream_destinations: served(tools.list_audit_stream_destinations, async (_input, ctx) => ({
			destinations: (await runWithActor(ctx.actor, async () => (await reads()).readAuditStreamDestinations())).map(
				auditStreamDestinationWireOf,
			),
		})),
		request_audit_stream_change: servedAccessChange(
			"audit_stream",
			"request_audit_stream_change",
			tools.request_audit_stream_change,
			deps,
			(input) => describeAuditStreamChange(input.change),
		),
	};
}
