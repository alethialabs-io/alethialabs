// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// #8661 — the `access` MCP tools for the sign-in policy. Held here:
//
//   · the read is listed to a `read` token and the change request only to one that also carries
//     `apply`; both keep the access group's rule (no secret, every output field named);
//   · the read runs the console settings' own read as the token's actor and answers the CLI's wire
//     shape;
//   · the write only RECORDS a change request — it reaches `deps.requestChange` and nothing else — and
//     the change it records is exactly what the access-change family accepts and later applies; a
//     change the console's schema refuses is never recorded;
//   · approving asks the PDP as the approver and runs the console's one write path as them, and a
//     refusal of either is thrown with its sentence.

import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
	readSignInPolicy: vi.fn(),
	updateSignInPolicyAs: vi.fn(),
	authorizeQuiet: vi.fn(),
	injected: [] as unknown[],
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/rpc/procedures/sign-in-policy", () => ({ readSignInPolicy: h.readSignInPolicy }));
vi.mock("@/lib/sign-in-policy/write", () => ({
	updateSignInPolicyAs: h.updateSignInPolicyAs,
	// The real door's shape: the PDP check for the actor in context, then the write as its answer.
	authorizeAndUpdateSignInPolicy: async (input: unknown) => {
		const actor = await h.authorizeQuiet("manage_members", { type: "member" });
		return h.updateSignInPolicyAs(actor, input);
	},
}));
vi.mock("@/lib/authz/guard", () => ({ authorizeQuiet: h.authorizeQuiet }));
vi.mock("@/lib/authz/actor-context", () => ({
	runWithActor: async (actor: unknown, fn: () => Promise<unknown>) => {
		h.injected.push(actor);
		return fn();
	},
}));

import { accessContractViolations } from "@/lib/ai/mcp/identity/contract";
import type { AccessChangeRequest, AccessHandlerDeps } from "@/lib/ai/mcp/identity/served";
import { createSignInPolicyHandlers, SIGN_IN_POLICY_TOOLS } from "@/lib/ai/mcp/identity/sign-in-policy";
import { type SurfaceQuery, selectExternalTools, toolContractViolations } from "@/lib/ai/mcp/surface";
import { registeredFamilies } from "@/lib/approvals/access-change/families";
import { SIGN_IN_POLICY_FAMILY } from "@/lib/approvals/access-change/families/sign-in-policy";
import { ActionRefusal } from "@/lib/actions/result";
import { type Actor, ForbiddenError } from "@/lib/authz/types";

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

describe("the sign-in policy tools on the surface", () => {
	const names = (scopes: ("read" | "apply")[]) =>
		selectExternalTools({ query: UNSCOPED, scopes })
			.map((t) => t.name)
			.filter((n) => n in SIGN_IN_POLICY_TOOLS);

	it("lists the read to a read token, and the change request only with apply", () => {
		expect(names(["read"])).toEqual(["get_sign_in_policy"]);
		expect(names(["read", "apply"])).toEqual(["get_sign_in_policy", "request_sign_in_policy_change"]);
	});

	it("keeps every tool to the general and the access contract", () => {
		for (const [name, tool] of Object.entries(SIGN_IN_POLICY_TOOLS)) {
			expect({ name, violations: [...toolContractViolations(name, tool), ...accessContractViolations(tool)] }).toEqual({
				name,
				violations: [],
			});
		}
	});
});

describe("get_sign_in_policy", () => {
	it("runs the console settings' read as the token's actor and answers the wire shape", async () => {
		h.readSignInPolicy.mockResolvedValue({
			organizationId: ACTOR.orgId,
			policy: {
				requireSecondFactor: true,
				secondFactorPhishingResistantOnly: true,
				requireIdpMfaClaim: false,
				sessionMaxAgeMinutes: null,
				sessionIdleMinutes: 30,
			},
			entitlements: { requireSecondFactor: true, sessionPolicy: false },
			canEdit: false,
			wouldStepUp: null,
		});
		const handlers = createSignInPolicyHandlers(recordingDeps().deps);
		await expect(handlers.get_sign_in_policy.call({}, CTX)).resolves.toEqual({
			require_second_factor: true,
			second_factor_phishing_resistant_only: true,
			require_idp_mfa_claim: false,
			session_max_age_minutes: null,
			session_idle_minutes: 30,
			second_factor_entitled: true,
			session_policy_entitled: false,
			can_edit: false,
			would_step_up: null,
		});
		expect(h.injected).toEqual([ACTOR]);
	});

	it("counts and names who it would step up, without their emails or ids (#8848)", async () => {
		h.readSignInPolicy.mockResolvedValue({
			organizationId: ACTOR.orgId,
			policy: {
				requireSecondFactor: false,
				secondFactorPhishingResistantOnly: true,
				requireIdpMfaClaim: false,
				sessionMaxAgeMinutes: null,
				sessionIdleMinutes: null,
			},
			entitlements: { requireSecondFactor: true, sessionPolicy: false },
			canEdit: true,
			wouldStepUp: {
				count: 51,
				members: [
					{ userId: "u-1", name: "Ana", email: "ana@acme.test", reason: "not_phishing_resistant" },
					{ userId: "u-2", name: null, email: "bo@acme.test", reason: "no_second_factor" },
				],
			},
		});
		const handlers = createSignInPolicyHandlers(recordingDeps().deps);
		const answer = await handlers.get_sign_in_policy.call({}, CTX);
		expect(answer).toMatchObject({
			would_step_up: {
				count: 51,
				members: [
					{ name: "Ana", reason: "not_phishing_resistant" },
					{ name: null, reason: "no_second_factor" },
				],
			},
		});
		expect(JSON.stringify(answer)).not.toMatch(/acme\.test|u-1|u-2/);
	});

	it("counts under a proposed passkeys-only setting when the agent passes one, as the CLI does (#8656 Q11)", async () => {
		h.readSignInPolicy.mockResolvedValue({
			organizationId: ACTOR.orgId,
			policy: {
				requireSecondFactor: true,
				secondFactorPhishingResistantOnly: false,
				requireIdpMfaClaim: false,
				sessionMaxAgeMinutes: null,
				sessionIdleMinutes: null,
			},
			entitlements: { requireSecondFactor: true, sessionPolicy: false },
			canEdit: true,
			wouldStepUp: { count: 0, members: [] },
			instanceSessionMaxAgeMinutes: 10080,
		});
		const handlers = createSignInPolicyHandlers(recordingDeps().deps);
		await handlers.get_sign_in_policy.call({ proposed_phishing_resistant_only: true }, CTX);
		expect(h.readSignInPolicy).toHaveBeenLastCalledWith({ proposedPhishingResistantOnly: true });
		await handlers.get_sign_in_policy.call({}, CTX);
		expect(h.readSignInPolicy).toHaveBeenLastCalledWith({});
	});

	it("passes the read's own refusal through", async () => {
		h.readSignInPolicy.mockRejectedValue(new Error("Forbidden: view on member"));
		const handlers = createSignInPolicyHandlers(recordingDeps().deps);
		await expect(handlers.get_sign_in_policy.call({}, CTX)).rejects.toThrow("Forbidden");
	});
});

describe("request_sign_in_policy_change", () => {
	it("records a change request, warns the approver that members are stepped up, and changes nothing", async () => {
		const { deps, requests } = recordingDeps();
		const handlers = createSignInPolicyHandlers(deps);
		const answer = await handlers.request_sign_in_policy_change.call(
			{
				change: { require_second_factor: true, session_max_age_minutes: 720, session_idle_minutes: null },
				reason: "Audit asks for 2FA",
				idempotency_key: "require-2fa-1",
			},
			CTX,
		);
		expect(answer).toMatchObject({ approval_id: "req-1", status: "pending", approve_url: "https://console.example/approvals/req-1" });
		expect(requests).toEqual([
			{
				feature: "sign_in_policy",
				tool: "request_sign_in_policy_change",
				summary:
					"Change the sign-in policy: require a second factor, set the session lifetime to 720 minutes, set the idle timeout to none. Members whose session does not meet it are asked to sign in again or prove a compliant second factor at their next request.",
				change: { requireSecondFactor: true, sessionMaxAgeMinutes: 720, sessionIdleMinutes: null },
				reason: "Audit asks for 2FA",
				idempotencyKey: "mcp:access:require-2fa-1",
			},
		]);
		expect(h.updateSignInPolicyAs).not.toHaveBeenCalled();
	});

	it("says a relaxing change without the step-up warning, and records it in exactly the input the family accepts", async () => {
		const { deps, requests } = recordingDeps();
		const handlers = createSignInPolicyHandlers(deps);
		await handlers.request_sign_in_policy_change.call(
			{
				change: {
					require_second_factor: false,
					second_factor_phishing_resistant_only: false,
					require_idp_mfa_claim: false,
					session_max_age_minutes: null,
				},
				idempotency_key: "relax-policy-1",
			},
			CTX,
		);
		await handlers.request_sign_in_policy_change.call(
			{ change: { second_factor_phishing_resistant_only: true, require_idp_mfa_claim: true, session_idle_minutes: 60 }, idempotency_key: "tighten-policy-2" },
			CTX,
		);
		expect(requests[0]?.summary).toBe(
			"Change the sign-in policy: stop requiring a second factor, stop requiring a passkey or security key as the second factor, stop requiring MFA at the identity provider, set the session lifetime to the default.",
		);
		expect(requests[1]?.summary).toMatch(/require a passkey or security key.*require MFA at the identity provider.*idle timeout to 60 minutes.*asked to sign in again/);
		expect(SIGN_IN_POLICY_FAMILY).not.toBeNull();
		for (const request of requests) {
			expect(SIGN_IN_POLICY_FAMILY?.parse(request.change)).toEqual({ ok: true, value: request.change });
		}
	});

	it("refuses a change the console would refuse, and records nothing", async () => {
		const { deps, requests } = recordingDeps();
		const handlers = createSignInPolicyHandlers(deps);
		await expect(handlers.request_sign_in_policy_change.call({ change: {}, idempotency_key: "empty-change-1" }, CTX)).rejects.toThrow(
			"Change at least one setting.",
		);
		await expect(
			handlers.request_sign_in_policy_change.call({ change: { session_idle_minutes: 5 }, idempotency_key: "short-idle-1" }, CTX),
		).rejects.toThrow("at least 15 minutes");
		await expect(
			handlers.request_sign_in_policy_change.call({ change: { require_second_factor: "yes" }, idempotency_key: "bad-switch-1" }, CTX),
		).rejects.toThrow();
		expect(requests).toEqual([]);
	});
});

describe("approving a sign-in policy change", () => {
	const APPROVER: Actor = { ...ACTOR, userId: "66666666-6666-4666-8666-666666666666" };

	it("is the family registered for sign_in_policy", () => {
		expect(registeredFamilies("sign_in_policy")).toBe(SIGN_IN_POLICY_FAMILY);
	});

	it("asks the PDP as the approver and runs the one write path as them", async () => {
		h.authorizeQuiet.mockResolvedValue(APPROVER);
		h.updateSignInPolicyAs.mockResolvedValue({ policy: {}, changed: true });
		await SIGN_IN_POLICY_FAMILY?.apply(APPROVER, { requireSecondFactor: true, sessionIdleMinutes: null });
		expect(h.authorizeQuiet).toHaveBeenCalledWith("manage_members", { type: "member" });
		expect(h.updateSignInPolicyAs).toHaveBeenCalledWith(APPROVER, { requireSecondFactor: true, sessionIdleMinutes: null });
		expect(h.injected).toEqual([APPROVER]);
	});

	it("throws what the PDP or the write refused, so the request records why it failed", async () => {
		h.authorizeQuiet.mockRejectedValueOnce(new ForbiddenError("manage_members", { type: "member" }));
		await expect(SIGN_IN_POLICY_FAMILY?.apply(APPROVER, { requireSecondFactor: true })).rejects.toBeInstanceOf(ForbiddenError);
		expect(h.updateSignInPolicyAs).not.toHaveBeenCalled();

		h.authorizeQuiet.mockResolvedValue(APPROVER);
		for (const refusal of [
			new ActionRefusal("conflict", "Only an owner of this organization can change its sign-in policy.", undefined, "NOT_AN_OWNER"),
			new ActionRefusal("entitlement", "Your plan does not include this setting.", "sessionPolicy"),
			new ActionRefusal("conflict", "Set up a second factor for your own account before you require one.", undefined, "OWNER_NEEDS_SECOND_FACTOR"),
		]) {
			h.updateSignInPolicyAs.mockRejectedValueOnce(refusal);
			await expect(SIGN_IN_POLICY_FAMILY?.apply(APPROVER, { requireSecondFactor: true })).rejects.toThrow(refusal.message);
		}
	});

	it("refuses a recorded change that is no longer valid", () => {
		expect(SIGN_IN_POLICY_FAMILY?.parse({ sessionMaxAgeMinutes: 30 })).toMatchObject({ ok: false });
		expect(SIGN_IN_POLICY_FAMILY?.parse({ organizationId: "someone-else", requireSecondFactor: true })).toMatchObject({ ok: false });
	});
});
