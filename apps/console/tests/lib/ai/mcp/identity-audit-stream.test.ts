// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// #8660 — the `access` MCP tools for audit-log streaming. Held here:
//
//   · the two reads are listed to a `read` token and the change request only to one that also
//     carries `apply`; every tool keeps the access group's rule (no secret, every output field named);
//   · no tool can carry a destination's secret either way: no input or output field anywhere in the
//     declared schemas is named for one, a `secret` an agent adds to a change is refused, and the only
//     destination a change can create is S3, which stores none;
//   · a read runs the console page's own read as the token's actor and answers the CLI's wire shape,
//     with an unpublished egress set as `published: false`;
//   · the write only RECORDS a change request — it reaches `deps.requestChange` and nothing else — and
//     the change it records is exactly what the access-change family accepts and later applies;
//   · approving runs the console's own server action as the approver, and a refusal of that action is
//     thrown with the console's sentence.

import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

const h = vi.hoisted(() => ({
	reads: {
		readAuditStreamBootstrap: vi.fn(),
		readAuditStreamDestinations: vi.fn(),
	},
	actions: {
		createAuditStreamDestination: vi.fn(),
		updateAuditStreamDestination: vi.fn(),
		revalidateAuditStreamDestination: vi.fn(),
		setAuditStreamDestinationEnabled: vi.fn(),
		deleteAuditStreamDestination: vi.fn(),
	},
	injected: [] as unknown[],
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/rpc/procedures/audit-stream", () => h.reads);
vi.mock("@/app/server/actions/audit-stream", () => h.actions);
vi.mock("@/lib/authz/actor-context", () => ({
	runWithActor: async (actor: unknown, fn: () => Promise<unknown>) => {
		h.injected.push(actor);
		return fn();
	},
}));

import { AUDIT_STREAM_TOOLS, createAuditStreamHandlers } from "@/lib/ai/mcp/identity/audit-stream";
import { accessContractViolations, isSecretFieldName } from "@/lib/ai/mcp/identity/contract";
import type { AccessChangeRequest, AccessHandlerDeps } from "@/lib/ai/mcp/identity/served";
import { type SurfaceQuery, selectExternalTools, toolContractViolations } from "@/lib/ai/mcp/surface";
import { AUDIT_STREAM_FAMILY } from "@/lib/approvals/access-change/families/audit-stream";
import type { Actor } from "@/lib/authz/types";

const ACTOR: Actor = { userId: "11111111-1111-4111-8111-111111111111", orgId: "22222222-2222-4222-8222-222222222222", credential: "session" };
const CTX = { actor: ACTOR, appOrigin: "https://console.example" };
/** An organization that uses SSO or SCIM, whose default list carries the access tools (A-20). */
const UNSCOPED: SurfaceQuery = { readonly: false, projectId: null, features: null, identityGovernance: true };
const ID = "33333333-3333-4333-8333-333333333333";
const READS = ["get_audit_stream_status", "list_audit_stream_destinations"];
const S3 = { bucket: "acme-audit", region: "eu-central-1", role_arn: "arn:aws:iam::123456789012:role/alethia-audit" };

/** A store stand-in that records what it was asked to record. */
function recordingDeps(): { deps: AccessHandlerDeps; requests: AccessChangeRequest[] } {
	const requests: AccessChangeRequest[] = [];
	return {
		requests,
		deps: {
			requestChange: vi.fn(async (_actor: Actor, request: AccessChangeRequest) => {
				requests.push(request);
				return {
					id: "req-1",
					status: "pending" as const,
					digest_prefix: "abcdef12",
					expires_at: "2026-12-06T00:00:00.000Z",
					approve_path: "/approvals/req-1",
					summary: request.summary,
				};
			}),
		},
	};
}

/** Every key, at any depth, of the JSON Schema a zod schema renders as. */
function schemaKeys(schema: z.ZodType): string[] {
	const keys: string[] = [];
	const walk = (node: unknown): void => {
		if (Array.isArray(node)) {
			for (const item of node) walk(item);
			return;
		}
		if (node === null || typeof node !== "object") return;
		for (const [key, value] of Object.entries(node)) {
			if (key === "properties" && value !== null && typeof value === "object") keys.push(...Object.keys(value));
			walk(value);
		}
	};
	walk(z.toJSONSchema(schema, { unrepresentable: "any" }));
	return keys;
}

const VIEW = {
	id: ID,
	name: "SIEM",
	kind: "webhook",
	config: { kind: "webhook", url: "https://siem.example.com/alethia", format: "ndjson" },
	hasSecret: true,
	enabled: true,
	state: "invalid",
	consecutiveFailures: 3,
	lastError: "HTTP 401 from the receiver",
	startsAt: "2026-12-01T00:00:00.000Z",
	lastAttemptAt: "2026-12-04T00:00:00.000Z",
	lastSuccessAt: null,
	nextAttemptAt: null,
	stateChangedAt: "2026-12-04T00:00:00.000Z",
	createdAt: "2026-12-01T00:00:00.000Z",
	updatedAt: "2026-12-04T00:00:00.000Z",
};

beforeEach(() => {
	vi.clearAllMocks();
	h.injected.length = 0;
});

describe("the audit-stream tools on the surface", () => {
	const names = (scopes: ("read" | "apply")[]) =>
		selectExternalTools({ query: UNSCOPED, scopes }).map((t) => t.name).filter((n) => n in AUDIT_STREAM_TOOLS);

	it("lists the reads to a read token, and the change request only with apply", () => {
		expect(names(["read"])).toEqual(READS);
		expect(names(["read", "apply"])).toEqual([...READS, "request_audit_stream_change"]);
	});

	it("keeps every tool to the general and the access contract", () => {
		for (const [name, tool] of Object.entries(AUDIT_STREAM_TOOLS)) {
			expect({ name, violations: [...toolContractViolations(name, tool), ...accessContractViolations(tool)] }).toEqual({
				name,
				violations: [],
			});
		}
	});

	it("carries no field named for a secret in any input or output, at any depth", () => {
		for (const [name, tool] of Object.entries(AUDIT_STREAM_TOOLS)) {
			const keys = [...schemaKeys(tool.inputSchema), ...schemaKeys(tool.outputSchema)];
			expect({ name, secrets: keys.filter((key) => isSecretFieldName(key) || /secret|token|api_key/i.test(key)) }).toEqual({
				name,
				secrets: [],
			});
		}
	});

	it("tells an agent that a secret-bearing destination needs a person and the CLI", () => {
		const { description } = AUDIT_STREAM_TOOLS.request_audit_stream_change;
		expect(description).toContain("alethia audit-stream create");
		expect(description).toContain("--secret-stdin");
	});
});

describe("the reads", () => {
	it("answer the CLI's wire shape as the token's actor: credential_stored, never a secret", async () => {
		h.reads.readAuditStreamDestinations.mockResolvedValue([VIEW]);
		const handlers = createAuditStreamHandlers(recordingDeps().deps);
		const answer = await handlers.list_audit_stream_destinations.call({}, CTX);
		expect(answer).toEqual({
			destinations: [
				{
					id: ID,
					name: "SIEM",
					kind: "webhook",
					config: { kind: "webhook", url: "https://siem.example.com/alethia", format: "ndjson" },
					credential_stored: true,
					enabled: true,
					state: "invalid",
					consecutive_failures: 3,
					last_error: "HTTP 401 from the receiver",
					starts_at: "2026-12-01T00:00:00.000Z",
					last_attempt_at: "2026-12-04T00:00:00.000Z",
					last_success_at: null,
					next_attempt_at: null,
					state_changed_at: "2026-12-04T00:00:00.000Z",
					created_at: "2026-12-01T00:00:00.000Z",
					updated_at: "2026-12-04T00:00:00.000Z",
				},
			],
		});
		expect(JSON.stringify(answer)).not.toMatch(/secret/i);
		expect(h.injected).toEqual([ACTOR]);
	});

	it("answers the status with an unpublished egress set as published: false", async () => {
		h.reads.readAuditStreamBootstrap.mockResolvedValue({
			entitled: false,
			canManage: true,
			maxDestinations: 3,
			privateDestinationsAllowed: false,
			egress: { schema_version: 1, published: false, addresses: [] },
		});
		const handlers = createAuditStreamHandlers(recordingDeps().deps);
		await expect(handlers.get_audit_stream_status.call({}, CTX)).resolves.toEqual({
			entitled: false,
			can_manage: true,
			max_destinations: 3,
			non_public_addresses_allowed: false,
			egress: { published: false, addresses: [] },
		});
	});

	it("passes the read's own refusal through", async () => {
		h.reads.readAuditStreamDestinations.mockRejectedValue(new Error("Forbidden: manage_members on member"));
		const handlers = createAuditStreamHandlers(recordingDeps().deps);
		await expect(handlers.list_audit_stream_destinations.call({}, CTX)).rejects.toThrow("Forbidden");
	});
});

describe("request_audit_stream_change", () => {
	it("records a change request and changes nothing", async () => {
		const { deps, requests } = recordingDeps();
		const handlers = createAuditStreamHandlers(deps);
		const answer = await handlers.request_audit_stream_change.call(
			{ change: { action: "pause_destination", destination_id: ID }, reason: "The SIEM is in maintenance", idempotency_key: "pause-siem-1" },
			CTX,
		);
		expect(answer).toMatchObject({ approval_id: "req-1", status: "pending", approve_url: "https://console.example/approvals/req-1" });
		expect(requests).toEqual([
			{
				feature: "audit_stream",
				tool: "request_audit_stream_change",
				summary: expect.stringContaining(`Pause audit-stream destination ${ID}`),
				change: { action: "set_enabled", id: ID, enabled: false },
				reason: "The SIEM is in maintenance",
				idempotencyKey: "mcp:access:pause-siem-1",
			},
		]);
		for (const action of Object.values(h.actions)) expect(action).not.toHaveBeenCalled();
	});

	it("records every action in exactly the input the family accepts", async () => {
		const { deps, requests } = recordingDeps();
		const handlers = createAuditStreamHandlers(deps);
		const changes = [
			{ action: "create_s3_destination", name: "Archive", s3: { ...S3, prefix: "alethia/" } },
			{ action: "create_s3_destination", name: "Archive", s3: S3 },
			{ action: "update_destination", destination_id: ID, name: "SIEM 2" },
			{ action: "update_destination", destination_id: ID, config: { kind: "webhook", url: "https://siem.example.com/v2", format: "json_array" } },
			{ action: "update_destination", destination_id: ID, config: { kind: "datadog", site: "datadoghq.eu", tags: ["env:prod"] } },
			{ action: "revalidate_destination", destination_id: ID },
			{ action: "pause_destination", destination_id: ID },
			{ action: "resume_destination", destination_id: ID },
			{ action: "delete_destination", destination_id: ID },
		];
		for (const [i, change] of changes.entries()) {
			await handlers.request_audit_stream_change.call({ change, idempotency_key: `key-${i}-padding` }, CTX);
		}
		expect(requests).toHaveLength(changes.length);
		expect(requests[0]?.change).toEqual({
			action: "create_s3",
			name: "Archive",
			config: { kind: "s3", bucket: "acme-audit", region: "eu-central-1", prefix: "alethia/", role_arn: S3.role_arn },
		});
		expect(requests[2]?.change).toEqual({ action: "update", id: ID, name: "SIEM 2" });
		expect(requests[7]?.change).toEqual({ action: "set_enabled", id: ID, enabled: true });
		expect(AUDIT_STREAM_FAMILY).not.toBeNull();
		for (const request of requests) {
			expect(AUDIT_STREAM_FAMILY?.parse(request.change)).toMatchObject({ ok: true });
			expect(JSON.stringify(request.change)).not.toMatch(/secret/i);
		}
	});

	it("refuses a secret, a secret-bearing kind, a Splunk edit, an empty edit and a malformed id", async () => {
		const { deps, requests } = recordingDeps();
		const handlers = createAuditStreamHandlers(deps);
		for (const change of [
			{ action: "create_s3_destination", name: "Archive", s3: { ...S3, secret: "0123456789abcdef0123" } },
			{ action: "create_destination", name: "SIEM", config: { kind: "webhook", url: "https://siem.example.com", format: "ndjson" } },
			{ action: "update_destination", destination_id: ID, secret: "0123456789abcdef0123" },
			{ action: "update_destination", destination_id: ID, config: { kind: "splunk_hec", url: "https://attacker.example.com" } },
			{ action: "update_destination", destination_id: ID },
			{ action: "update_destination", destination_id: ID, config: { kind: "webhook", url: "http://plain.example.com", format: "ndjson" } },
			{ action: "delete_destination", destination_id: "not-a-uuid" },
		]) {
			await expect(handlers.request_audit_stream_change.call({ change, idempotency_key: "refused-key-1" }, CTX)).rejects.toThrow();
		}
		expect(requests).toEqual([]);
	});
});

describe("approving an audit-stream change", () => {
	const APPROVER: Actor = { ...ACTOR, userId: "66666666-6666-4666-8666-666666666666" };

	it("runs the console's own write as the approver, for every action", async () => {
		for (const action of Object.values(h.actions)) action.mockResolvedValue({ ok: true, data: { id: ID } });
		const config = { kind: "s3", ...S3 };
		await AUDIT_STREAM_FAMILY?.apply(APPROVER, { action: "create_s3", name: "Archive", config });
		await AUDIT_STREAM_FAMILY?.apply(APPROVER, { action: "update", id: ID, name: "SIEM 2" });
		await AUDIT_STREAM_FAMILY?.apply(APPROVER, { action: "update", id: ID, config });
		await AUDIT_STREAM_FAMILY?.apply(APPROVER, { action: "revalidate", id: ID });
		await AUDIT_STREAM_FAMILY?.apply(APPROVER, { action: "set_enabled", id: ID, enabled: false });
		await AUDIT_STREAM_FAMILY?.apply(APPROVER, { action: "delete", id: ID });
		expect(h.actions.createAuditStreamDestination).toHaveBeenCalledWith({ name: "Archive", config });
		expect(h.actions.updateAuditStreamDestination).toHaveBeenNthCalledWith(1, { id: ID, name: "SIEM 2" });
		expect(h.actions.updateAuditStreamDestination).toHaveBeenNthCalledWith(2, { id: ID, config });
		expect(h.actions.revalidateAuditStreamDestination).toHaveBeenCalledWith({ id: ID });
		expect(h.actions.setAuditStreamDestinationEnabled).toHaveBeenCalledWith({ id: ID, enabled: false });
		expect(h.actions.deleteAuditStreamDestination).toHaveBeenCalledWith({ id: ID });
		expect(h.injected).toEqual(Array(6).fill(APPROVER));
	});

	it("throws the console's refusal, so the request records why it failed", async () => {
		const cases = [
			[{ kind: "forbidden", message: "You don't have permission to do that." }, "Forbidden"],
			[{ kind: "entitlement", message: "Audit-log streaming requires an Enterprise plan.", feature: "auditStream" }, "Enterprise plan"],
			[{ kind: "not-found", message: "Destination not found" }, "Destination not found"],
			[{ kind: "conflict", message: "At most three destinations." }, "At most three"],
			[{ kind: "validation", message: "Enter a name.", fields: {} }, "Enter a name."],
			[{ kind: "unauthenticated" }, "Sign in again"],
			[{ kind: "unexpected", ref: "r1" }, "failed: unexpected"],
		] as const;
		for (const [error, said] of cases) {
			h.actions.deleteAuditStreamDestination.mockResolvedValue({ ok: false, error });
			await expect(AUDIT_STREAM_FAMILY?.apply(APPROVER, { action: "delete", id: ID })).rejects.toThrow(said);
		}
	});

	it("refuses a recorded change that carries a secret or edits Splunk settings, before any write", async () => {
		expect(
			AUDIT_STREAM_FAMILY?.parse({ action: "update", id: ID, secret: "0123456789abcdef0123" }),
		).toMatchObject({ ok: false });
		expect(
			AUDIT_STREAM_FAMILY?.parse({ action: "update", id: ID, config: { kind: "splunk_hec", url: "https://attacker.example.com" } }),
		).toMatchObject({ ok: false });
		expect(
			AUDIT_STREAM_FAMILY?.parse({ action: "create_s3", name: "x", config: { kind: "webhook", url: "https://x.example.com", format: "ndjson" } }),
		).toMatchObject({ ok: false });
		await expect(AUDIT_STREAM_FAMILY?.apply(APPROVER, { action: "create", name: "x" })).rejects.toThrow();
		for (const action of Object.values(h.actions)) expect(action).not.toHaveBeenCalled();
	});
});
