// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The CLI wire contract for audit-log streaming destinations (#8660): the JSON the
// `/api/cli/audit-stream` routes answer and the `alethia audit-stream` commands decode, and the
// request bodies those routes validate.
//
// `lib/validations/cli-contract.ts` re-exports this module and spreads the two maps below into its
// own, so this feature's schemas live here and the shared contract file is not edited. A route
// imports its response schema from `@/lib/validations/cli-contract` (the OpenAPI drift test counts an
// answer as contracted only through that specifier). Import nothing at runtime from cli-contract.ts:
// it imports this module, and the cycle would leave this module's imports undefined while it loads.
//
// THE SECRET. A destination's secret (a webhook's HMAC signing key, a Splunk HEC token, a Datadog API
// key) is WRITE-ONLY. It is in the create and update REQUEST bodies below, because a person at the
// CLI types or pipes it in; no ANSWER carries it. A destination says only `credential_stored`: whether
// one is stored. The MCP tools (lib/ai/mcp/identity/audit-stream.ts) declare their outputs from the
// answer schemas here and never from a request body, so no secret can reach an agent either way.
//
// The bodies are the wire's shape. Their values are checked again by the console's own schemas
// (lib/validations/audit-stream.ts), which the server actions run, so the CLI and the console refuse
// the same input with the same sentence.

import { z } from "zod";
import type { AuditStreamDestinationView } from "@/lib/audit-stream/destinations";
import { AUDIT_STREAM_KINDS, AUDIT_STREAM_STATES } from "@/lib/db/schema/enterprise-identity";
import type { AuditStreamBootstrap } from "@/lib/rpc/procedures/audit-stream";
import {
	auditStreamConfigSchema,
	auditStreamIdInput,
	createAuditStreamInput,
	setAuditStreamEnabledInput,
	updateAuditStreamInput,
} from "@/lib/validations/audit-stream";
import type { AuditStreamConfig } from "@/types/jsonb.types";

/** The published egress addresses deliveries leave from. `published` is false until a set is published. */
export const auditStreamEgressWire = z.object({
	/** Whether this instance publishes a fixed set. Always false on a self-managed instance. */
	published: z.boolean(),
	/** IPv4 and IPv6 addresses and CIDR ranges; empty when not published. */
	addresses: z.array(z.string()),
});

/** Whether the organization can stream, whether the caller may change destinations, and the instance's settings. */
export const auditStreamStatusWire = z.object({
	/** Whether the organization's plan or licence includes audit-log streaming. */
	entitled: z.boolean(),
	/** Whether the caller may create, change, pause and delete destinations (`member:manage_members`). */
	can_manage: z.boolean(),
	/** At most this many destinations per organization. */
	max_destinations: z.number().int(),
	/** Whether this self-managed instance allows destinations on private addresses. */
	non_public_addresses_allowed: z.boolean(),
	egress: auditStreamEgressWire,
});

/**
 * A destination's non-secret settings, one object per kind. Every field of every kind is named, so
 * the answer is a closed shape (the MCP contract refuses an open one).
 */
export const auditStreamConfigWire = z.discriminatedUnion("kind", [
	z.object({ kind: z.literal("webhook"), url: z.string(), format: z.enum(["json_array", "ndjson"]) }),
	z.object({
		kind: z.literal("splunk_hec"),
		url: z.string(),
		index: z.string().optional(),
		sourcetype: z.string().optional(),
		source: z.string().optional(),
	}),
	z.object({
		kind: z.literal("datadog"),
		site: z.string(),
		service: z.string().optional(),
		tags: z.array(z.string()).optional(),
	}),
	z.object({
		kind: z.literal("s3"),
		bucket: z.string(),
		region: z.string(),
		prefix: z.string().optional(),
		role_arn: z.string(),
	}),
]);

/** One destination with its delivery state. Never its secret: only whether one is stored. */
export const auditStreamDestinationWire = z.object({
	id: z.string(),
	name: z.string(),
	kind: z.enum(AUDIT_STREAM_KINDS),
	config: auditStreamConfigWire,
	/** Whether a secret is stored. Always false for S3, which assumes a role and stores none. */
	credential_stored: z.boolean(),
	/** False while an owner has paused it. */
	enabled: z.boolean(),
	/** `active`, `failing` (retrying) or `invalid` (stopped until an owner edits or re-validates it). */
	state: z.enum(AUDIT_STREAM_STATES),
	consecutive_failures: z.number().int(),
	/** The last delivery error, redacted, at most 500 characters. */
	last_error: z.string().nullable(),
	/** Nothing written before this instant is streamed. */
	starts_at: z.string(),
	last_attempt_at: z.string().nullable(),
	last_success_at: z.string().nullable(),
	next_attempt_at: z.string().nullable(),
	state_changed_at: z.string().nullable(),
	created_at: z.string(),
	updated_at: z.string(),
});

/** GET /api/cli/audit-stream result. */
export const cliAuditStreamStatusResponse = z.object({ audit_stream: auditStreamStatusWire });

/** GET /api/cli/audit-stream/destinations result. */
export const cliAuditStreamDestinationsResponse = z.object({ destinations: z.array(auditStreamDestinationWire) });

/** The result of every write that leaves a destination in place: create, update, re-validate, pause, resume. */
export const cliAuditStreamDestinationResponse = z.object({ destination: auditStreamDestinationWire });

/** DELETE /api/cli/audit-stream/destinations/:id result. */
export const cliAuditStreamDestinationDeletedResponse = z.object({ deleted: z.literal(true) });

// ── the console's views as the wire ────────────────────────────────────────────────────────────
//
// One mapping per view, shared by the routes and the MCP tools, so the CLI and an agent read the same
// thing.

/** The bootstrap as the wire carries it. */
export function auditStreamStatusWireOf(b: AuditStreamBootstrap): z.input<typeof auditStreamStatusWire> {
	return {
		entitled: b.entitled,
		can_manage: b.canManage,
		max_destinations: b.maxDestinations,
		non_public_addresses_allowed: b.privateDestinationsAllowed,
		egress: { published: b.egress.published, addresses: b.egress.addresses },
	};
}

/** A stored config as the wire carries it: the kind's own fields, and nothing else. */
export function auditStreamConfigWireOf(config: AuditStreamConfig): z.input<typeof auditStreamConfigWire> {
	switch (config.kind) {
		case "webhook":
			return { kind: "webhook", url: config.url, format: config.format };
		case "splunk_hec":
			return { kind: "splunk_hec", url: config.url, index: config.index, sourcetype: config.sourcetype, source: config.source };
		case "datadog":
			return { kind: "datadog", site: config.site, service: config.service, tags: config.tags };
		case "s3":
			return { kind: "s3", bucket: config.bucket, region: config.region, prefix: config.prefix, role_arn: config.role_arn };
	}
}

/** A destination view as the wire carries it. Built field by field, so nothing the view gains leaks. */
export function auditStreamDestinationWireOf(d: AuditStreamDestinationView): z.input<typeof auditStreamDestinationWire> {
	return {
		id: d.id,
		name: d.name,
		kind: d.kind,
		config: auditStreamConfigWireOf(d.config),
		credential_stored: d.hasSecret,
		enabled: d.enabled,
		state: d.state,
		consecutive_failures: d.consecutiveFailures,
		last_error: d.lastError,
		starts_at: d.startsAt,
		last_attempt_at: d.lastAttemptAt,
		last_success_at: d.lastSuccessAt,
		next_attempt_at: d.nextAttemptAt,
		state_changed_at: d.stateChangedAt,
		created_at: d.createdAt,
		updated_at: d.updatedAt,
	};
}

// ── request bodies ──────────────────────────────────────────────────────────────────────────────

/** The secret a person sends with a create or an update. Write-only: no answer carries it. */
const secretBody = z.string().optional().describe("The destination's secret. Write-only: it is stored sealed and never returned.");

/** POST /api/cli/audit-stream/destinations body: a name, the kind's settings, and its secret (none for S3). */
export const auditStreamCreateBody = z.object({
	name: z.string(),
	config: auditStreamConfigSchema,
	secret: secretBody,
});

/** PATCH /api/cli/audit-stream/destinations/:id body: what changes. A field left out is kept, the secret too. */
export const auditStreamUpdateBody = z.object({
	name: z.string().optional(),
	config: auditStreamConfigSchema.optional(),
	secret: secretBody,
});

/** PUT /api/cli/audit-stream/destinations/:id/enabled body: pause (false) or resume (true). */
export const auditStreamEnabledBody = z.object({ enabled: z.boolean() });

// ── the access-change input ─────────────────────────────────────────────────────────────────────
//
// What approving an agent's change request runs (lib/approvals/access-change/families/audit-stream.ts)
// takes exactly this, and the MCP tool checks a change against it before recording one. It is here,
// beside the wire, because that family module is server-only and the MCP surface must not load it.
//
// NO CHANGE CARRIES A SECRET: the only destination it can create is S3 (keyless), an edit never
// carries one (the stored one is kept), and an edit never changes a Splunk HEC destination's settings,
// because Splunk receives the stored token at the URL in them. Every object is strict.

const [webhookConfig, , datadogConfig, s3Config] = auditStreamConfigSchema.options;

/** The settings an approved edit may write: every kind's but Splunk HEC's, whose token goes to its URL. */
const editableConfig = z.discriminatedUnion("kind", [webhookConfig, datadogConfig, s3Config]);

/** One audit-stream change, by its action, in the input the console's write for it takes. */
export const auditStreamChangeSchema = z.discriminatedUnion("action", [
	z.strictObject({ action: z.literal("create_s3"), name: createAuditStreamInput.shape.name, config: s3Config }),
	z.strictObject({
		action: z.literal("update"),
		id: updateAuditStreamInput.shape.id,
		name: updateAuditStreamInput.shape.name,
		config: editableConfig.optional(),
	}),
	z.strictObject({ action: z.literal("revalidate"), ...auditStreamIdInput.shape }),
	z.strictObject({ action: z.literal("set_enabled"), ...setAuditStreamEnabledInput.shape }),
	z.strictObject({ action: z.literal("delete"), ...auditStreamIdInput.shape }),
]);

/** An audit-stream change as a request records it. */
export type AuditStreamChange = z.input<typeof auditStreamChangeSchema>;

/** This feature's entries in `cliContract`, keyed by the Go struct name each one mirrors. */
export const auditStreamCliContract = {
	AuditStreamStatusResponse: cliAuditStreamStatusResponse,
	AuditStreamDestinationsResponse: cliAuditStreamDestinationsResponse,
	AuditStreamDestinationResponse: cliAuditStreamDestinationResponse,
	AuditStreamDestinationDeletedResponse: cliAuditStreamDestinationDeletedResponse,
} as const;

/** The fixture file in packages/core/api/testdata/ that each entry above is generated into. */
export const auditStreamCliFixtures: Record<keyof typeof auditStreamCliContract, string> = {
	AuditStreamStatusResponse: "audit_stream_status.json",
	AuditStreamDestinationsResponse: "audit_stream_destinations.json",
	AuditStreamDestinationResponse: "audit_stream_destination.json",
	AuditStreamDestinationDeletedResponse: "audit_stream_destination_deleted.json",
};
