// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// #8657 — the `access` MCP tools for the enforced SSO policy. Held here:
//
//   · the read is listed to a `read` token and the change request only to one that also carries
//     `apply`; both keep the access group's rule (no secret, every output field named);
//   · the read runs the console settings' own read as the token's actor and answers the CLI's wire
//     shape;
//   · the write only RECORDS a change request — it reaches `deps.requestChange` and nothing else — and
//     the change it records is exactly what the access-change family accepts and later applies;
//   · approving runs the console's own switch as the approver, and a refusal of it is thrown with the
//     console's sentence.

import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
	readSsoEnforcement: vi.fn(),
	setSsoEnforcement: vi.fn(),
	injected: [] as unknown[],
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/rpc/procedures/sso-enforcement", () => ({ readSsoEnforcement: h.readSsoEnforcement }));
vi.mock("@/app/server/actions/sso-enforcement", () => ({ setSsoEnforcement: h.setSsoEnforcement }));
vi.mock("@/lib/authz/actor-context", () => ({
	runWithActor: async (actor: unknown, fn: () => Promise<unknown>) => {
		h.injected.push(actor);
		return fn();
	},
}));

import { accessContractViolations } from "@/lib/ai/mcp/identity/contract";
import type { AccessChangeRequest, AccessHandlerDeps } from "@/lib/ai/mcp/identity/served";
import { createSsoPolicyHandlers, SSO_POLICY_TOOLS } from "@/lib/ai/mcp/identity/sso-policy";
import { type SurfaceQuery, selectExternalTools, toolContractViolations } from "@/lib/ai/mcp/surface";
import { registeredFamilies } from "@/lib/approvals/access-change/families";
import { SSO_POLICY_FAMILY } from "@/lib/approvals/access-change/families/sso-policy";
import type { Actor } from "@/lib/authz/types";

const ACTOR: Actor = { userId: "11111111-1111-4111-8111-111111111111", orgId: "22222222-2222-4222-8222-222222222222", credential: "session" };
const CTX = { actor: ACTOR, appOrigin: "https://console.example" };
/** An organization that uses SSO or SCIM, whose default list carries the access tools (A-20). */
const UNSCOPED: SurfaceQuery = { readonly: false, projectId: null, features: null, identityGovernance: true };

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

beforeEach(() => {
	vi.clearAllMocks();
	h.injected.length = 0;
});

describe("the enforced SSO tools on the surface", () => {
	const names = (scopes: ("read" | "apply")[]) =>
		selectExternalTools({ query: UNSCOPED, scopes }).map((t) => t.name).filter((n) => n in SSO_POLICY_TOOLS);

	it("lists the read to a read token, and the change request only with apply", () => {
		expect(names(["read"])).toEqual(["get_sso_policy"]);
		expect(names(["read", "apply"])).toEqual(["get_sso_policy", "request_sso_policy_change"]);
	});

	it("keeps every tool to the general and the access contract", () => {
		for (const [name, tool] of Object.entries(SSO_POLICY_TOOLS)) {
			expect({ name, violations: [...toolContractViolations(name, tool), ...accessContractViolations(tool)] }).toEqual({
				name,
				violations: [],
			});
		}
	});
});

describe("get_sso_policy", () => {
	it("runs the console settings' read as the token's actor and answers the wire shape", async () => {
		h.readSsoEnforcement.mockResolvedValue({
			entitled: false,
			enforced: true,
			readOnly: true,
			canManage: false,
			ownerEmailCodeBypass: true,
			verifiedProviders: 1,
			verifiedDomains: ["acme.test"],
			wouldLockOut: null,
		});
		const handlers = createSsoPolicyHandlers(recordingDeps().deps);
		await expect(handlers.get_sso_policy.call({}, CTX)).resolves.toEqual({
			entitled: false,
			enforced: true,
			read_only: true,
			can_manage: false,
			owner_email_code_bypass: true,
			verified_providers: 1,
			verified_domains: ["acme.test"],
			would_lock_out: null,
		});
		expect(h.injected).toEqual([ACTOR]);
	});

	it("counts and names who it would lock out, without their emails or ids (#8835)", async () => {
		h.readSsoEnforcement.mockResolvedValue({
			entitled: true,
			enforced: false,
			readOnly: false,
			canManage: true,
			ownerEmailCodeBypass: true,
			verifiedProviders: 1,
			verifiedDomains: ["acme.test"],
			wouldLockOut: {
				count: 51,
				byReason: { outside_verified_domains: 30, no_sso_identity: 21 },
				members: [
					{ userId: "u-1", name: "Ana", email: "ana@gmail.test", reason: "outside_verified_domains" },
					{ userId: "u-2", name: null, email: "bo@acme.test", reason: "no_sso_identity" },
				],
			},
		});
		const handlers = createSsoPolicyHandlers(recordingDeps().deps);
		const answer = await handlers.get_sso_policy.call({}, CTX);
		expect(answer).toMatchObject({
			would_lock_out: {
				count: 51,
				by_reason: { outside_verified_domains: 30, no_sso_identity: 21 },
				members: [
					{ name: "Ana", reason: "outside_verified_domains" },
					{ name: null, reason: "no_sso_identity" },
				],
			},
		});
		expect(JSON.stringify(answer)).not.toMatch(/gmail\.test|bo@acme|u-1|u-2/);
	});

	it("passes the read's own refusal through", async () => {
		h.readSsoEnforcement.mockRejectedValue(new Error("Forbidden: view on member"));
		const handlers = createSsoPolicyHandlers(recordingDeps().deps);
		await expect(handlers.get_sso_policy.call({}, CTX)).rejects.toThrow("Forbidden");
	});
});

describe("request_sso_policy_change", () => {
	it("records a change request, warns the approver of the lock-out, and changes nothing", async () => {
		const { deps, requests } = recordingDeps();
		const handlers = createSsoPolicyHandlers(deps);
		const answer = await handlers.request_sso_policy_change.call(
			{ change: { enforced: true }, reason: "Audit asks for SSO only", idempotency_key: "enforce-sso-1" },
			CTX,
		);
		expect(answer).toMatchObject({ approval_id: "req-1", status: "pending", approve_url: "https://console.example/approvals/req-1" });
		expect(requests).toEqual([
			{
				feature: "sso_policy",
				tool: "request_sso_policy_change",
				summary: expect.stringContaining("locked out"),
				change: { enforced: true, ownerEmailCodeBypass: true },
				reason: "Audit asks for SSO only",
				idempotencyKey: "mcp:access:enforce-sso-1",
			},
		]);
		expect(h.setSsoEnforcement).not.toHaveBeenCalled();
	});

	it("records both positions in exactly the input the family accepts", async () => {
		const { deps, requests } = recordingDeps();
		const handlers = createSsoPolicyHandlers(deps);
		for (const enforced of [true, false]) {
			await handlers.request_sso_policy_change.call({ change: { enforced }, idempotency_key: `switch-${enforced}-key` }, CTX);
		}
		expect(requests.map((r) => r.summary)).toEqual([expect.stringMatching(/^Turn enforced single sign-on on/), expect.stringMatching(/^Turn enforced single sign-on off/)]);
		expect(SSO_POLICY_FAMILY).not.toBeNull();
		for (const request of requests) {
			expect(SSO_POLICY_FAMILY?.parse(request.change)).toEqual({ ok: true, value: request.change });
		}
	});

	it("refuses a change that is not the switch", async () => {
		const handlers = createSsoPolicyHandlers(recordingDeps().deps);
		await expect(handlers.request_sso_policy_change.call({ change: { enforced: "yes" }, idempotency_key: "bad-switch-1" }, CTX)).rejects.toThrow();
	});
});

describe("approving an enforced SSO change", () => {
	const APPROVER: Actor = { ...ACTOR, userId: "66666666-6666-4666-8666-666666666666" };

	it("is the family registered for sso_policy", () => {
		expect(registeredFamilies("sso_policy")).toBe(SSO_POLICY_FAMILY);
	});

	it("runs the console's own switch as the approver", async () => {
		h.setSsoEnforcement.mockResolvedValue({ ok: true, data: { enforced: true, changed: true } });
		await SSO_POLICY_FAMILY?.apply(APPROVER, { enforced: true, ownerEmailCodeBypass: true });
		expect(h.setSsoEnforcement).toHaveBeenCalledWith({ enforced: true, ownerEmailCodeBypass: true });
		expect(h.injected).toEqual([APPROVER]);
	});

	it("throws each refusal of the console's switch, so the request records why it failed", async () => {
		const refusals: [unknown, string][] = [
			[{ kind: "forbidden", message: "Only an owner of this organization can change enforced single sign-on." }, "Only an owner"],
			[{ kind: "entitlement", message: "Enforced single sign-on requires an Enterprise plan.", feature: "enforcedSso" }, "Enterprise plan"],
			[{ kind: "conflict", message: "Connect an identity provider and verify its domain before enforcing single sign-on." }, "verify its domain"],
			[{ kind: "not-found", message: "Gone." }, "Gone."],
			[{ kind: "validation", message: "Owners always keep signing in with an email code.", fields: {} }, "email code"],
			[{ kind: "unauthenticated" }, "Sign in again"],
			[{ kind: "unexpected", ref: "r1" }, "unexpected"],
		];
		for (const [error, text] of refusals) {
			h.setSsoEnforcement.mockResolvedValueOnce({ ok: false, error });
			await expect(SSO_POLICY_FAMILY?.apply(APPROVER, { enforced: true })).rejects.toThrow(text);
		}
	});

	it("refuses a recorded change that turns the owners' email-code route off", () => {
		expect(SSO_POLICY_FAMILY?.parse({ enforced: true, ownerEmailCodeBypass: false })).toMatchObject({ ok: false });
	});
});
