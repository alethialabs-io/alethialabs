// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// #8659 — the `access` MCP tools for SCIM provisioning. Held here:
//
//   · the three reads are listed to a `read` token and the change request only to one that also
//     carries `apply`; every tool keeps the access group's rule (no secret, every output field named);
//   · no tool can carry a credential's token either way: no input or output field anywhere in the
//     declared schemas is `token`, and no tool or change action issues a credential;
//   · a read runs the console page's own read as the token's actor and answers the CLI's metadata
//     wire shape;
//   · the write only RECORDS a change request — it reaches `deps.requestChange` and nothing else — and
//     the change it records is exactly what the access-change family accepts and later applies;
//   · approving runs the console's own server action as the approver; a refusal of that action is
//     thrown with the console's sentence; and the family refuses an issuing change outright.

import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

const h = vi.hoisted(() => ({
	reads: {
		readScimBootstrap: vi.fn(),
		readScimConnections: vi.fn(),
		readScimConnectionEvents: vi.fn(),
	},
	actions: {
		createScimConnection: vi.fn(),
		issueScimCredential: vi.fn(),
		revokeScimCredential: vi.fn(),
		decommissionScimConnection: vi.fn(),
	},
	injected: [] as unknown[],
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/rpc/procedures/scim", () => h.reads);
vi.mock("@/app/server/actions/scim", () => h.actions);
vi.mock("@/lib/authz/actor-context", () => ({
	runWithActor: async (actor: unknown, fn: () => Promise<unknown>) => {
		h.injected.push(actor);
		return fn();
	},
}));

import { accessContractViolations } from "@/lib/ai/mcp/identity/contract";
import { createScimHandlers, SCIM_TOOLS } from "@/lib/ai/mcp/identity/scim";
import type { AccessChangeRequest, AccessHandlerDeps } from "@/lib/ai/mcp/identity/served";
import { type SurfaceQuery, selectExternalTools, toolContractViolations } from "@/lib/ai/mcp/surface";
import { SCIM_FAMILY } from "@/lib/approvals/access-change/families/scim";
import type { Actor } from "@/lib/authz/types";

const ACTOR: Actor = { userId: "11111111-1111-4111-8111-111111111111", orgId: "22222222-2222-4222-8222-222222222222", credential: "session" };
const CTX = { actor: ACTOR, appOrigin: "https://console.example" };
/** An organization that uses SSO or SCIM, whose default list carries the access tools (A-20). */
const UNSCOPED: SurfaceQuery = { readonly: false, projectId: null, features: null, identityGovernance: true };
const CONNECTION = "ba_scim_connection_abc123";
const CREDENTIAL = "ba_scim_credential_def456";
const READS = ["get_scim_status", "list_scim_connections", "list_scim_connection_events"];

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
					expires_at: "2026-12-05T00:00:00.000Z",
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

beforeEach(() => {
	vi.clearAllMocks();
	h.injected.length = 0;
});

describe("the SCIM tools on the surface", () => {
	const names = (scopes: ("read" | "apply")[]) =>
		selectExternalTools({ query: UNSCOPED, scopes }).map((t) => t.name).filter((n) => n in SCIM_TOOLS);

	it("lists the reads to a read token, and the change request only with apply", () => {
		expect(names(["read"])).toEqual(READS);
		expect(names(["read", "apply"])).toEqual([...READS, "request_scim_change"]);
	});

	it("keeps every tool to the general and the access contract", () => {
		for (const [name, tool] of Object.entries(SCIM_TOOLS)) {
			expect({ name, violations: [...toolContractViolations(name, tool), ...accessContractViolations(tool)] }).toEqual({
				name,
				violations: [],
			});
		}
	});

	it("carries no token in any input or output, at any depth", () => {
		for (const [name, tool] of Object.entries(SCIM_TOOLS)) {
			const keys = [...schemaKeys(tool.inputSchema), ...schemaKeys(tool.outputSchema)];
			expect({ name, token: keys.filter((key) => key === "token" || key.endsWith("_token") || key.includes("secret")) }).toEqual({
				name,
				token: [],
			});
		}
	});

	it("offers no tool that issues a credential: the reads and the one change request are all there is", () => {
		expect(Object.keys(SCIM_TOOLS)).toEqual([...READS, "request_scim_change"]);
	});
});

describe("the reads", () => {
	it("run the console page's reads as the token's actor and answer the metadata wire shape", async () => {
		h.reads.readScimConnections.mockResolvedValue([
			{
				connectionId: CONNECTION,
				name: "Okta",
				authMode: "bearer",
				status: "active",
				createdAt: "2026-12-01T00:00:00.000Z",
				createdByName: "Maya Petrova",
				provisionedMembers: 214,
				decommissionedAt: null,
				credentials: [
					{
						credentialId: CREDENTIAL,
						status: "active",
						live: true,
						scopes: ["scim.users.read"],
						expiresAt: "2027-12-01T00:00:00.000Z",
						createdAt: "2026-12-01T00:00:00.000Z",
						lastUsedAt: null,
						revokedAt: null,
					},
				],
			},
		]);
		const handlers = createScimHandlers(recordingDeps().deps);
		const answer = await handlers.list_scim_connections.call({}, CTX);
		expect(answer).toEqual({
			connections: [
				{
					connection_id: CONNECTION,
					// The name, mode, who connected it and how many members it added (#8652): metadata,
					// the same the CLI reads.
					name: "Okta",
					auth_mode: "bearer",
					status: "active",
					created_at: "2026-12-01T00:00:00.000Z",
					created_by_name: "Maya Petrova",
					provisioned_members: 214,
					decommissioned_at: null,
					credentials: [
						{
							credential_id: CREDENTIAL,
							status: "active",
							live: true,
							scopes: ["scim.users.read"],
							expires_at: "2027-12-01T00:00:00.000Z",
							created_at: "2026-12-01T00:00:00.000Z",
							last_used_at: null,
							revoked_at: null,
						},
					],
				},
			],
		});
		expect(JSON.stringify(answer)).not.toContain("token");
		expect(h.injected).toEqual([ACTOR]);
	});

	it("answers the status with the URLs, and a connection's events by its id", async () => {
		h.reads.readScimBootstrap.mockResolvedValue({
			scim: true,
			available: true,
			canManage: false,
			endpoints: { baseUrl: "https://c.example/api/auth/scim/v2", tokenUrl: "https://c.example/api/auth/scim/oauth/token" },
		});
		h.reads.readScimConnectionEvents.mockResolvedValue([
			{ sequence: 2, type: "credential.revoked", actorId: "u1", actorName: null, credentialId: CREDENTIAL, createdAt: "2026-12-02T00:00:00.000Z" },
		]);
		const handlers = createScimHandlers(recordingDeps().deps);
		await expect(handlers.get_scim_status.call({}, CTX)).resolves.toEqual({
			entitled: true,
			available: true,
			can_manage: false,
			base_url: "https://c.example/api/auth/scim/v2",
			token_url: "https://c.example/api/auth/scim/oauth/token",
		});
		await expect(handlers.list_scim_connection_events.call({ connection_id: CONNECTION }, CTX)).resolves.toEqual({
			events: [
				{
					sequence: 2,
					type: "credential.revoked",
					actor_id: "u1",
					actor_name: null,
					credential_id: CREDENTIAL,
					created_at: "2026-12-02T00:00:00.000Z",
				},
			],
		});
		expect(h.reads.readScimConnectionEvents).toHaveBeenCalledWith(CONNECTION);
	});

	it("passes the read's own refusal through", async () => {
		h.reads.readScimBootstrap.mockRejectedValue(new Error("Forbidden: view on member"));
		const handlers = createScimHandlers(recordingDeps().deps);
		await expect(handlers.get_scim_status.call({}, CTX)).rejects.toThrow("Forbidden");
	});
});

describe("request_scim_change", () => {
	it("records a change request and changes nothing", async () => {
		const { deps, requests } = recordingDeps();
		const handlers = createScimHandlers(deps);
		const answer = await handlers.request_scim_change.call(
			{
				change: { action: "revoke_credential", connection_id: CONNECTION, credential_id: CREDENTIAL },
				reason: "Rotated last week; the old credential is unused",
				idempotency_key: "revoke-old-cred-1",
			},
			CTX,
		);
		expect(answer).toMatchObject({ approval_id: "req-1", status: "pending", approve_url: "https://console.example/approvals/req-1" });
		expect(requests).toEqual([
			{
				feature: "scim",
				tool: "request_scim_change",
				summary: expect.stringContaining(`Revoke SCIM credential ${CREDENTIAL}`),
				change: { action: "revoke_credential", connectionId: CONNECTION, credentialId: CREDENTIAL },
				reason: "Rotated last week; the old credential is unused",
				idempotencyKey: "mcp:access:revoke-old-cred-1",
			},
		]);
		for (const action of Object.values(h.actions)) expect(action).not.toHaveBeenCalled();
	});

	it("records every action in exactly the input the family accepts", async () => {
		const { deps, requests } = recordingDeps();
		const handlers = createScimHandlers(deps);
		const changes = [
			{ action: "revoke_credential", connection_id: CONNECTION, credential_id: CREDENTIAL },
			{ action: "decommission_connection", connection_id: CONNECTION },
		];
		for (const [i, change] of changes.entries()) {
			await handlers.request_scim_change.call({ change, idempotency_key: `key-${i}-padding` }, CTX);
		}
		expect(requests).toHaveLength(changes.length);
		expect(SCIM_FAMILY).not.toBeNull();
		for (const request of requests) {
			expect(SCIM_FAMILY?.parse(request.change)).toMatchObject({ ok: true });
		}
	});

	it("refuses an issuing change, a malformed id, and a token passed in", async () => {
		const handlers = createScimHandlers(recordingDeps().deps);
		for (const change of [
			{ action: "issue_credential", connection_id: CONNECTION },
			{ action: "create_connection" },
			{ action: "revoke_credential", connection_id: "not-a-connection", credential_id: CREDENTIAL },
			{ action: "decommission_connection", connection_id: CONNECTION, token: "scim_live_secret" },
		]) {
			await expect(handlers.request_scim_change.call({ change, idempotency_key: "refused-key-1" }, CTX)).rejects.toThrow();
		}
	});
});

describe("approving a SCIM change", () => {
	const APPROVER: Actor = { ...ACTOR, userId: "66666666-6666-4666-8666-666666666666" };

	it("runs the console's own write as the approver", async () => {
		h.actions.revokeScimCredential.mockResolvedValue({ ok: true, data: { revoked: true } });
		h.actions.decommissionScimConnection.mockResolvedValue({ ok: true, data: { decommissioned: true } });
		await SCIM_FAMILY?.apply(APPROVER, { action: "revoke_credential", connectionId: CONNECTION, credentialId: CREDENTIAL });
		await SCIM_FAMILY?.apply(APPROVER, { action: "decommission_connection", connectionId: CONNECTION });
		expect(h.actions.revokeScimCredential).toHaveBeenCalledWith({ connectionId: CONNECTION, credentialId: CREDENTIAL });
		expect(h.actions.decommissionScimConnection).toHaveBeenCalledWith({ connectionId: CONNECTION });
		expect(h.injected).toEqual([APPROVER, APPROVER]);
	});

	it("throws the console's refusal, so the request records why it failed", async () => {
		h.actions.revokeScimCredential.mockResolvedValue({ ok: false, error: { kind: "not-found", message: "That SCIM connection was not found." } });
		await expect(
			SCIM_FAMILY?.apply(APPROVER, { action: "revoke_credential", connectionId: CONNECTION, credentialId: CREDENTIAL }),
		).rejects.toThrow("That SCIM connection was not found.");
		h.actions.decommissionScimConnection.mockResolvedValue({ ok: false, error: { kind: "forbidden", message: "You don't have permission to do that." } });
		await expect(SCIM_FAMILY?.apply(APPROVER, { action: "decommission_connection", connectionId: CONNECTION })).rejects.toThrow("Forbidden");
	});

	it("never mints a credential: an issuing change is refused before any write", async () => {
		expect(SCIM_FAMILY?.parse({ action: "issue_credential", connectionId: CONNECTION })).toMatchObject({ ok: false });
		await expect(SCIM_FAMILY?.apply(APPROVER, { action: "create_connection" })).rejects.toThrow();
		expect(h.actions.createScimConnection).not.toHaveBeenCalled();
		expect(h.actions.issueScimCredential).not.toHaveBeenCalled();
	});
});
