// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// EDN-E6 — the group-mapping server actions' own decisions, with the database, the reads and the
// enterprise port stubbed: the gate (manage_members, the entitlement, an installed port), the
// link-team confirm that is refused once the preview is stale (Q11), the order in which deleting a
// mapping undoes what it gave, and the claim names that are refused. EDN-E6-UI (#8651): a team link
// comes off after the licence lapses and a role mapping does not (Q2), and every write that adds a row
// counts the org's rows against GROUP_MAPPING_LIST_CAP first (Q9). What the reconcile does for a
// member is the enterprise module's (ee/src/group-mapping/group-mapping.test.ts), and the whole path
// against Postgres is tests/integration/group-mapping-reconcile.test.ts.

import type { IdentityGroupsPort } from "@alethia/enterprise-api";
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => {
	/** What each awaited query resolves to, in the order the code awaits them. */
	const answers: unknown[][] = [];
	/** Each chain method the code called, in order, with the lifecycle calls interleaved. */
	const calls: string[] = [];
	const chain: Record<string, unknown> = {};
	for (const m of [
		"select",
		"from",
		"where",
		"limit",
		"innerJoin",
		"leftJoin",
		"orderBy",
		"insert",
		"values",
		"onConflictDoNothing",
		"onConflictDoUpdate",
		"returning",
		"update",
		"set",
		"delete",
		"count",
	]) {
		chain[m] = (..._args: unknown[]) => {
			calls.push(m);
			return chain;
		};
	}
	chain.then = (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) => {
		const next = answers.shift();
		if (next === undefined) return Promise.reject(new Error("no answer queued")).then(resolve, reject);
		return Promise.resolve(next).then(resolve, reject);
	};
	const state: { port: IdentityGroupsPort | null; entitled: boolean } = { port: null, entitled: true };
	return { answers, calls, chain, state };
});

vi.mock("server-only", () => ({}));
vi.mock("@/lib/db", () => ({ getServiceDb: () => h.chain }));
vi.mock("@/lib/authz/guard", () => ({
	authorizeQuiet: vi.fn(async () => ({ orgId: "00000000-0000-4000-8000-000000000001", userId: "admin-1" })),
}));
vi.mock("@/lib/authz/entitlements", () => ({ getEntitlements: () => ({ groupMapping: h.state.entitled }) }));
vi.mock("@/lib/enterprise", () => ({ getIdentityGroupsPort: () => h.state.port }));
vi.mock("@/lib/authz/activity", () => ({ recordActivity: vi.fn() }));
vi.mock("@/lib/observability/log", () => ({ log: { error: vi.fn() } }));
const lifecycle = vi.hoisted(() => ({
	removeTeamMember: vi.fn(async (input: { userId: string }) => {
		h.calls.push(`removeTeamMember:${input.userId}`);
		return { ok: true, value: { removed: true } };
	}),
}));
vi.mock("@/lib/authz/member-lifecycle", () => lifecycle);
const reads = vi.hoisted(() => ({
	computeLinkTeamPreview: vi.fn(),
	sourceInOrg: vi.fn(async () => true),
	teamRoster: vi.fn(),
}));
vi.mock("@/lib/rpc/procedures/sso-group-mapping", () => ({
	...reads,
	GROUP_MAPPING_UPSELL: "Identity-provider group mapping requires an Enterprise plan.",
	isOwnerMemberRole: (role: string | null) => role === "owner",
}));

import {
	createClaimGroup,
	createRoleMapping,
	deleteClaimGroup,
	deleteGroupMapping,
	linkTeamToGroup,
	reconcileGroupMappingsNow,
	renameClaimGroup,
	updateGroupMappingSettings,
} from "@/app/server/actions/sso-group-mapping";

const TEAM = "00000000-0000-4000-8000-0000000000a1";
const GROUP = "00000000-0000-4000-8000-0000000000b1";
const MAPPING = "00000000-0000-4000-8000-0000000000c1";
const PERSON_A = "00000000-0000-4000-8000-0000000000d1";
const PERSON_B = "00000000-0000-4000-8000-0000000000d2";
const OWNER = "00000000-0000-4000-8000-0000000000d3";

const reconcileGroups = vi.fn<IdentityGroupsPort["reconcileGroups"]>(async () => ({
	ok: true,
	value: { teamsAdded: [], teamsRemoved: [], roleSet: null },
}));

/** Queues the answers for the next awaited queries, in order. */
function answer(...rows: unknown[][]): void {
	h.answers.push(...rows);
}

beforeEach(() => {
	h.answers.length = 0;
	h.calls.length = 0;
	h.state.entitled = true;
	h.state.port = { reconcileGroups, isTeamManaged: async () => false };
	vi.clearAllMocks();
});

describe("the gate", () => {
	it("answers the upsell without the groupMapping entitlement, and writes nothing", async () => {
		h.state.entitled = false;
		const result = await renameClaimGroup({ id: GROUP, label: "Platform" });
		expect(result).toEqual({
			ok: false,
			error: { kind: "entitlement", message: expect.stringContaining("Enterprise"), feature: "groupMapping" },
		});
		expect(h.calls).toEqual([]);
	});

	it("after a lapse, still removes a team link (the one way out of a managed team), with no reconcile", async () => {
		h.state.entitled = false;
		answer([{ id: MAPPING, teamId: TEAM, memberRole: null }], []);
		reads.teamRoster
			.mockResolvedValueOnce([{ userId: PERSON_A, name: null, email: "a@example.test", role: "member" }])
			.mockResolvedValueOnce([]);
		const result = await deleteGroupMapping({ id: MAPPING });
		expect(result).toEqual({
			ok: true,
			data: { deleted: true, undone: { members: 1, teamsAdded: 0, teamsRemoved: 1, rolesSet: 0 } },
		});
		expect(h.calls).toContain(`removeTeamMember:${PERSON_A}`);
		expect(reconcileGroups).not.toHaveBeenCalled();
	});

	it("after a lapse, refuses a role mapping's removal: its undo is the reconcile, which needs the plan", async () => {
		h.state.entitled = false;
		answer([{ id: MAPPING, teamId: null, memberRole: "admin" }]);
		const result = await deleteGroupMapping({ id: MAPPING });
		expect(!result.ok && result.error.kind).toBe("entitlement");
		expect(h.calls).not.toContain("delete");
	});

	it("answers the upsell when no enterprise module provides the port", async () => {
		h.state.port = null;
		const result = await createRoleMapping({ source: { kind: "claim", claimGroupId: GROUP }, role: "admin" });
		expect(result.ok).toBe(false);
		expect(!result.ok && result.error.kind).toBe("entitlement");
	});
});

describe("mapping targets", () => {
	it("refuses the owner role as a mapping target", async () => {
		const result = await createRoleMapping({
			source: { kind: "claim", claimGroupId: GROUP },
			// @ts-expect-error — `owner` is not a mappable role, which is the point.
			role: "owner",
		});
		expect(!result.ok && result.error.kind).toBe("validation");
		expect(h.calls).toEqual([]);
	});

	it("refuses a group that is not the org's as not found", async () => {
		reads.sourceInOrg.mockResolvedValueOnce(false);
		const result = await createRoleMapping({ source: { kind: "scim", scimGroupId: GROUP }, role: "member" });
		expect(!result.ok && result.error.kind).toBe("not-found");
		expect(h.calls).not.toContain("insert");
	});
});

describe("linking a team (preview, then confirm)", () => {
	const preview = {
		teamId: TEAM,
		alreadyLinked: false,
		wouldRemove: [
			{ userId: PERSON_A, name: null, email: "a@example.test" },
			{ userId: PERSON_B, name: null, email: "b@example.test" },
		],
		wouldAdd: [],
	};

	it("is refused when the people who would be removed are not the ones the preview named", async () => {
		reads.computeLinkTeamPreview.mockResolvedValueOnce(preview);
		const result = await linkTeamToGroup({
			teamId: TEAM,
			source: { kind: "claim", claimGroupId: GROUP },
			confirmRemovals: [PERSON_A],
		});
		expect(result).toEqual({
			ok: false,
			error: { kind: "conflict", message: expect.stringContaining("Preview the link again"), code: "PREVIEW_STALE" },
		});
		expect(h.calls).toEqual([]);
	});

	it("is refused for a team that is already linked", async () => {
		reads.computeLinkTeamPreview.mockResolvedValueOnce({ ...preview, alreadyLinked: true });
		const result = await linkTeamToGroup({
			teamId: TEAM,
			source: { kind: "claim", claimGroupId: GROUP },
			confirmRemovals: [PERSON_A, PERSON_B],
		});
		expect(!result.ok && result.error.kind).toBe("conflict");
		expect(h.calls).toEqual([]);
	});

	it("on confirm writes the link, removes exactly the confirmed people, then reconciles every active member", async () => {
		reads.computeLinkTeamPreview.mockResolvedValueOnce(preview);
		reads.teamRoster.mockResolvedValueOnce([
			{ userId: PERSON_A, name: null, email: "a@example.test", role: "member" },
			{ userId: PERSON_B, name: null, email: "b@example.test", role: "member" },
			{ userId: OWNER, name: null, email: "o@example.test", role: "owner" },
		]);
		answer([{ n: 0 }], [{ id: MAPPING }], [{ userId: PERSON_A }, { userId: OWNER }]);
		const result = await linkTeamToGroup({
			teamId: TEAM,
			source: { kind: "claim", claimGroupId: GROUP },
			confirmRemovals: [PERSON_B, PERSON_A],
		});
		expect(result.ok).toBe(true);
		const insertAt = h.calls.indexOf("insert");
		expect(insertAt).toBeGreaterThanOrEqual(0);
		expect(h.calls.indexOf(`removeTeamMember:${PERSON_A}`)).toBeGreaterThan(insertAt);
		expect(h.calls).toContain(`removeTeamMember:${PERSON_B}`);
		expect(h.calls).not.toContain(`removeTeamMember:${OWNER}`);
		expect(reconcileGroups.mock.calls.map(([ref]) => ref.userId)).toEqual([PERSON_A, OWNER]);
	});
});

describe("deleting a mapping undoes what it gave", () => {
	it("a team link: members (never an owner) are taken off before the link goes, and again after", async () => {
		answer([{ id: MAPPING, teamId: TEAM, memberRole: null }], []);
		reads.teamRoster
			.mockResolvedValueOnce([
				{ userId: PERSON_A, name: null, email: "a@example.test", role: "member" },
				{ userId: OWNER, name: null, email: "o@example.test", role: "owner" },
			])
			.mockResolvedValueOnce([{ userId: PERSON_B, name: null, email: "b@example.test", role: "admin" }]);
		const result = await deleteGroupMapping({ id: MAPPING });
		expect(result).toEqual({
			ok: true,
			data: { deleted: true, undone: { members: 2, teamsAdded: 0, teamsRemoved: 2, rolesSet: 0 } },
		});
		const removeA = h.calls.indexOf(`removeTeamMember:${PERSON_A}`);
		const del = h.calls.indexOf("delete");
		const removeB = h.calls.indexOf(`removeTeamMember:${PERSON_B}`);
		expect(removeA).toBeGreaterThanOrEqual(0);
		expect(del).toBeGreaterThan(removeA);
		expect(removeB).toBeGreaterThan(del);
		expect(h.calls).not.toContain(`removeTeamMember:${OWNER}`);
	});

	it("a role mapping: the link goes, then every member whose role a mapping manages is reconciled", async () => {
		answer([{ id: MAPPING, teamId: null, memberRole: "admin" }], [{ userId: PERSON_A }], []);
		const result = await deleteGroupMapping({ id: MAPPING });
		expect(result.ok).toBe(true);
		expect(reconcileGroups).toHaveBeenCalledWith({
			organizationId: "00000000-0000-4000-8000-000000000001",
			userId: PERSON_A,
		});
		expect(h.calls.indexOf("delete")).toBeGreaterThanOrEqual(0);
	});

	it("another org's mapping is not found", async () => {
		answer([]);
		const result = await deleteGroupMapping({ id: MAPPING });
		expect(!result.ok && result.error.kind).toBe("not-found");
		expect(h.calls).not.toContain("delete");
	});
});

describe("settings", () => {
	it("refuses a group claim that names one of the user's own details", async () => {
		for (const groupClaim of ["email", "name", "id", "emailVerified"]) {
			const result = await updateGroupMappingSettings({ groupSource: "sso_claim", groupClaim });
			expect(!result.ok && result.error.kind).toBe("validation");
		}
		expect(h.calls).toEqual([]);
	});

	it("writes the claim into each SAML provider's attribute mapping while the source is sso_claim", async () => {
		answer(
			[], // the policy upsert
			[
				{ id: "p-saml", samlConfig: JSON.stringify({ cert: "c", mapping: { email: "mail" } }) },
				{ id: "p-oidc", samlConfig: null },
				{ id: "p-done", samlConfig: JSON.stringify({ mapping: { extraFields: { groups: "groups" } } }) },
			],
			[], // the one provider update
			[], // the active members
		);
		const result = await updateGroupMappingSettings({ groupSource: "sso_claim", groupClaim: "groups" });
		expect(result.ok && result.data.samlProvidersUpdated).toBe(1);
	});
});

describe("claim groups", () => {
	const PROVIDER = "00000000-0000-4000-8000-0000000000e1";

	it("adds a group of one of the org's providers, with its value exactly as given", async () => {
		answer([{ id: PROVIDER }], [{ n: 0 }], [{ id: GROUP }]);
		const result = await createClaimGroup({ ssoProviderId: PROVIDER, claimValue: "Eng-OID", label: " Engineering " });
		expect(result).toEqual({ ok: true, data: { id: GROUP } });
	});

	it("refuses a claim group past the organization's cap, before writing", async () => {
		answer([{ id: PROVIDER }], [{ n: 200 }]);
		const result = await createClaimGroup({ ssoProviderId: PROVIDER, claimValue: "Eng-OID", label: "Engineering" });
		expect(result).toEqual({
			ok: false,
			error: { kind: "conflict", message: "An organization can have at most 200 claim groups. Delete one to add another." },
		});
		expect(h.calls).not.toContain("insert");
	});

	it("refuses a value with surrounding spaces rather than changing it", async () => {
		const result = await createClaimGroup({ ssoProviderId: PROVIDER, claimValue: " Eng-OID", label: "Engineering" });
		expect(!result.ok && result.error.kind).toBe("validation");
		expect(h.calls).toEqual([]);
	});

	it("refuses another org's provider as not found, and a duplicate value as a conflict", async () => {
		answer([]);
		const missing = await createClaimGroup({ ssoProviderId: PROVIDER, claimValue: "x", label: "X" });
		expect(!missing.ok && missing.error.kind).toBe("not-found");
		answer([{ id: PROVIDER }], [{ n: 0 }], []);
		const duplicate = await createClaimGroup({ ssoProviderId: PROVIDER, claimValue: "x", label: "X" });
		expect(!duplicate.ok && duplicate.error.kind).toBe("conflict");
	});

	it("renames a group of the org, and answers not found for any other", async () => {
		answer([{ id: GROUP }]);
		expect(await renameClaimGroup({ id: GROUP, label: "Platform" })).toEqual({ ok: true, data: { renamed: true } });
		answer([]);
		const missing = await renameClaimGroup({ id: GROUP, label: "Platform" });
		expect(!missing.ok && missing.error.kind).toBe("not-found");
	});

	it("deletes a group only after deleting and undoing every mapping that reads it", async () => {
		answer(
			[{ id: GROUP, label: "Engineering" }], // the group
			[{ id: MAPPING, teamId: null }], // its one mapping, a role mapping
			[{ userId: PERSON_A }], // members whose role a mapping manages
			[], // the mapping delete
			[], // the group delete
		);
		const result = await deleteClaimGroup({ id: GROUP });
		expect(result).toEqual({ ok: true, data: { deleted: true, mappingsRemoved: 1 } });
		const deletes = h.calls.filter((c) => c === "delete");
		expect(deletes).toHaveLength(2);
		expect(reconcileGroups).toHaveBeenCalledTimes(1);
	});
});

describe("reconcile now", () => {
	it("re-applies the mappings to every active member, and answers the port's refusal", async () => {
		answer([{ userId: PERSON_A }, { userId: PERSON_B }]);
		reconcileGroups.mockResolvedValueOnce({
			ok: true,
			value: { teamsAdded: [TEAM], teamsRemoved: [], roleSet: "admin" },
		});
		expect(await reconcileGroupMappingsNow()).toEqual({
			ok: true,
			data: { reconciled: { members: 2, teamsAdded: 1, teamsRemoved: 0, rolesSet: 1 } },
		});
		answer([{ userId: PERSON_A }]);
		reconcileGroups.mockResolvedValueOnce({
			ok: false,
			refusal: { reason: "not-entitled", capability: "groupMapping", message: "Not on this plan." },
		});
		const refused = await reconcileGroupMappingsNow();
		expect(refused).toEqual({
			ok: false,
			error: { kind: "entitlement", message: "Not on this plan.", feature: "groupMapping" },
		});
	});
});
