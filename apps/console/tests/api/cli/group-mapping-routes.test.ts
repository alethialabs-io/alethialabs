// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// #8658 — the `/api/cli/group-mapping` routes behind `alethia sso groups`. They are thin: the CLI
// token's PDP check (`authorizeCli`), the body, then the console's OWN read or server action
// (lib/rpc/procedures/sso-group-mapping.ts, app/server/actions/sso-group-mapping.ts, held by their
// own tests) run as the token's actor. What is held here is the route's half, for every command:
//
//   · success: the console function is called with the body translated field for field, as the
//     token's actor, and the answer is the wire contract;
//   · a caller who is not an owner or admin: the PDP refusal returns before anything is called;
//   · an organization without the plan (a missing capability, or a lapsed licence): every write is
//     refused 402 with the console's sentence, while the reads keep answering — read-only;
//   · each other refusal of the console's becomes its HTTP status and its sentence, the link-team
//     confirm's stale preview with its code.
//
// EDN-E6-UI (#8651) adds three reads: the source-switch preview (Q1, `member:manage_members`), the
// missing-groups-claim count (Q6, `member:view`) and the claim values seen (Q7,
// `member:manage_members`).

import { beforeEach, describe, expect, it, vi } from "vitest";

const ACTOR = { userId: "11111111-1111-4111-8111-111111111111", orgId: "22222222-2222-4222-8222-222222222222" };
const GROUP = "33333333-3333-4333-8333-333333333333";
const TEAM = "44444444-4444-4444-8444-444444444444";
const USER = "55555555-5555-4555-8555-555555555555";
const PROVIDER = "66666666-6666-4666-8666-666666666666";
const MAPPING = "77777777-7777-4777-8777-777777777777";

const h = vi.hoisted(() => ({
	authorizeCli: vi.fn(),
	injected: [] as unknown[],
	reads: {
		readGroupMappingBootstrap: vi.fn(),
		readClaimGroups: vi.fn(),
		readGroupMappings: vi.fn(),
		readScimGroups: vi.fn(),
		readLinkTeamPreview: vi.fn(),
		readGroupSourceSwitchPreview: vi.fn(),
		readGroupClaimMissing: vi.fn(),
		readClaimValuesSeen: vi.fn(),
	},
	actions: {
		updateGroupMappingSettings: vi.fn(),
		createClaimGroup: vi.fn(),
		renameClaimGroup: vi.fn(),
		deleteClaimGroup: vi.fn(),
		createRoleMapping: vi.fn(),
		linkTeamToGroup: vi.fn(),
		deleteGroupMapping: vi.fn(),
		reconcileGroupMappingsNow: vi.fn(),
	},
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/authz/guard", () => ({ authorizeCli: h.authorizeCli }));
vi.mock("@/lib/authz/actor-context", () => ({
	runWithActor: async (actor: unknown, fn: () => Promise<unknown>) => {
		h.injected.push(actor);
		return fn();
	},
}));
vi.mock("@/lib/rpc/procedures/sso-group-mapping", () => h.reads);
vi.mock("@/app/server/actions/sso-group-mapping", () => h.actions);

import { DELETE as deleteClaimGroupRoute, PATCH as renameClaimGroupRoute } from "@/app/api/cli/group-mapping/claim-groups/[id]/route";
import { GET as listClaimGroups, POST as createClaimGroupRoute } from "@/app/api/cli/group-mapping/claim-groups/route";
import { DELETE as deleteMappingRoute } from "@/app/api/cli/group-mapping/mappings/[id]/route";
import { GET as listMappings, POST as createRoleMappingRoute } from "@/app/api/cli/group-mapping/mappings/route";
import { POST as reconcileRoute } from "@/app/api/cli/group-mapping/reconcile/route";
import { GET as getSettings, PUT as putSettings } from "@/app/api/cli/group-mapping/route";
import { GET as listScimGroups } from "@/app/api/cli/group-mapping/scim-groups/route";
import { POST as previewRoute } from "@/app/api/cli/group-mapping/team-links/preview/route";
import { POST as linkRoute } from "@/app/api/cli/group-mapping/team-links/route";
import { GET as claimMissingRoute } from "@/app/api/cli/group-mapping/claim-missing/route";
import { GET as claimValuesRoute } from "@/app/api/cli/group-mapping/claim-values/route";
import { POST as switchPreviewRoute } from "@/app/api/cli/group-mapping/source-switch/preview/route";
import { ForbiddenError } from "@/lib/authz/types";

/** A JSON request with `method` and `body`. */
function request(method: string, path: string, body?: unknown): Request {
	return new Request(`https://console.local/api/cli/group-mapping${path}`, {
		method,
		headers: { "content-type": "application/json" },
		body: body === undefined ? undefined : JSON.stringify(body),
	});
}

/** The route context for an `[id]` route. */
const params = (id: string) => ({ params: Promise.resolve({ id }) });

const SETTINGS = {
	groupMapping: true,
	canManage: true,
	groupSource: "sso_claim",
	groupClaim: "groups",
	providers: [{ id: PROVIDER, providerId: "okta", type: "oidc" }],
};
const CLAIM_GROUP = { id: GROUP, ssoProviderId: PROVIDER, providerId: "okta", claimValue: "eng", label: "Engineering", observedMembers: 2, createdAt: "2026-01-01T00:00:00.000Z" };
const CLAIM_GROUP_WIRE = { id: GROUP, sso_provider_id: PROVIDER, provider_id: "okta", claim_value: "eng", label: "Engineering", observed_members: 2, created_at: "2026-01-01T00:00:00.000Z" };
const ROLE_MAPPING = { id: MAPPING, source: { kind: "claim", claimGroupId: GROUP, label: "Engineering", claimValue: "eng" }, target: { kind: "role", role: "admin" }, people: 3, createdAt: "2026-01-01T00:00:00.000Z" };
const TEAM_MAPPING = { id: MAPPING, source: { kind: "scim", scimGroupId: GROUP, displayName: null }, target: { kind: "team", teamId: TEAM, teamName: "platform" }, people: 9, createdAt: "2026-01-01T00:00:00.000Z" };
const SUMMARY = { members: 3, teamsAdded: 1, teamsRemoved: 0, rolesSet: 2 };
const SUMMARY_WIRE = { members: 3, teams_added: 1, teams_removed: 0, roles_set: 2 };

const SWITCH = {
	from: "sso_claim",
	to: "scim",
	stopping: {
		teams: [{ mappingId: MAPPING, teamId: TEAM, teamName: "platform", group: "Engineering", sourceKind: "claim", wouldRemove: 9, wouldAdd: 0, emptied: true }],
		roles: [],
	},
	starting: { teams: [], roles: [{ mappingId: MAPPING, role: "member", group: "Contractors", sourceKind: "scim", people: 2 }] },
	peopleTakenOff: 9,
	teamsLosingPeople: 1,
	rolesRestored: 0,
	rolesSet: 2,
};
const SEEN = {
	ssoProviderId: PROVIDER,
	providerId: "okta",
	claimValue: "3c7a91e2-0b4d-4c8a-9e1f-5a6b7c8d9e01",
	firstSeenAt: "2026-12-01T00:00:00.000Z",
	lastSeenAt: "2026-12-05T00:00:00.000Z",
	mapped: false,
};

/** The console's refusal of an organization whose plan or licence lacks group mapping. */
const UPSELL = { ok: false, error: { kind: "entitlement", message: "Identity-provider group mapping requires an Enterprise plan.", feature: "groupMapping" } };

/** Every write route, each with the request that drives it and the action behind it. */
const WRITES: { name: string; action: keyof typeof h.actions; call: () => Promise<Response> }[] = [
	{ name: "set-source", action: "updateGroupMappingSettings", call: () => putSettings(request("PUT", "", { group_source: "scim", group_claim: "groups" })) },
	{ name: "create", action: "createClaimGroup", call: () => createClaimGroupRoute(request("POST", "/claim-groups", { sso_provider_id: PROVIDER, claim_value: "eng", label: "Engineering" })) },
	{ name: "rename", action: "renameClaimGroup", call: () => renameClaimGroupRoute(request("PATCH", `/claim-groups/${GROUP}`, { label: "Platform" }), params(GROUP)) },
	{ name: "delete", action: "deleteClaimGroup", call: () => deleteClaimGroupRoute(request("DELETE", `/claim-groups/${GROUP}`), params(GROUP)) },
	{ name: "mappings add-role", action: "createRoleMapping", call: () => createRoleMappingRoute(request("POST", "/mappings", { claim_group_id: GROUP, role: "admin" })) },
	{ name: "mappings link-team", action: "linkTeamToGroup", call: () => linkRoute(request("POST", "/team-links", { team_id: TEAM, scim_group_id: GROUP, confirm_removals: [USER] })) },
	{ name: "mappings delete", action: "deleteGroupMapping", call: () => deleteMappingRoute(request("DELETE", `/mappings/${MAPPING}`), params(MAPPING)) },
	{ name: "reconcile", action: "reconcileGroupMappingsNow", call: () => reconcileRoute(request("POST", "/reconcile")) },
];

/** Every read route, each with the request that drives it and the read behind it. */
const READS: { name: string; read: keyof typeof h.reads; call: () => Promise<Response> }[] = [
	{ name: "settings", read: "readGroupMappingBootstrap", call: () => getSettings(request("GET", "")) },
	{ name: "list", read: "readClaimGroups", call: () => listClaimGroups(request("GET", "/claim-groups")) },
	{ name: "mappings list", read: "readGroupMappings", call: () => listMappings(request("GET", "/mappings")) },
	{ name: "scim-groups", read: "readScimGroups", call: () => listScimGroups(request("GET", "/scim-groups")) },
];

beforeEach(() => {
	vi.clearAllMocks();
	h.injected.length = 0;
	h.authorizeCli.mockResolvedValue({ actor: ACTOR });
	h.reads.readGroupMappingBootstrap.mockResolvedValue(SETTINGS);
	h.reads.readClaimGroups.mockResolvedValue([CLAIM_GROUP]);
	h.reads.readGroupMappings.mockResolvedValue([ROLE_MAPPING, TEAM_MAPPING]);
	h.reads.readScimGroups.mockResolvedValue([{ id: GROUP, displayName: "Contractors" }]);
	h.reads.readLinkTeamPreview.mockResolvedValue({ teamId: TEAM, alreadyLinked: false, wouldRemove: [{ userId: USER, name: "Ex", email: "ex@acme.test" }], wouldAdd: [], groupMembers: 0 });
	h.reads.readGroupSourceSwitchPreview.mockResolvedValue(SWITCH);
	h.reads.readGroupClaimMissing.mockResolvedValue({ count: 2, lastAt: "2026-12-05T10:00:00.000Z", days: 7 });
	h.reads.readClaimValuesSeen.mockResolvedValue([SEEN]);
	h.actions.updateGroupMappingSettings.mockResolvedValue({ ok: true, data: { updated: true, samlProvidersUpdated: 1, reconciled: SUMMARY } });
	h.actions.createClaimGroup.mockResolvedValue({ ok: true, data: { id: GROUP } });
	h.actions.renameClaimGroup.mockResolvedValue({ ok: true, data: { renamed: true } });
	h.actions.deleteClaimGroup.mockResolvedValue({ ok: true, data: { deleted: true, mappingsRemoved: 1 } });
	h.actions.createRoleMapping.mockResolvedValue({ ok: true, data: { id: MAPPING, reconciled: SUMMARY } });
	h.actions.linkTeamToGroup.mockResolvedValue({ ok: true, data: { id: MAPPING, removed: 1, reconciled: SUMMARY } });
	h.actions.deleteGroupMapping.mockResolvedValue({ ok: true, data: { deleted: true, undone: SUMMARY } });
	h.actions.reconcileGroupMappingsNow.mockResolvedValue({ ok: true, data: { reconciled: SUMMARY } });
});

describe("the reads", () => {
	it("ask member:view and answer the wire shape, as the token's actor", async () => {
		const settings = await getSettings(request("GET", ""));
		expect(settings.status).toBe(200);
		expect(await settings.json()).toEqual({
			settings: { entitled: true, can_manage: true, group_source: "sso_claim", group_claim: "groups", providers: [{ id: PROVIDER, provider_id: "okta", type: "oidc" }] },
		});
		expect(h.authorizeCli).toHaveBeenCalledWith(expect.any(Request), "view", { type: "member" });
		expect(h.injected).toEqual([ACTOR]);

		expect(await (await listClaimGroups(request("GET", "/claim-groups"))).json()).toEqual({ claim_groups: [CLAIM_GROUP_WIRE] });
		expect(await (await listMappings(request("GET", "/mappings"))).json()).toEqual({
			mappings: [
				{ id: MAPPING, source_kind: "claim", source_id: GROUP, source_name: "Engineering", claim_value: "eng", target_kind: "role", team_id: null, team_name: null, role: "admin", people: 3, created_at: "2026-01-01T00:00:00.000Z" },
				{ id: MAPPING, source_kind: "scim", source_id: GROUP, source_name: null, claim_value: null, target_kind: "team", team_id: TEAM, team_name: "platform", role: null, people: 9, created_at: "2026-01-01T00:00:00.000Z" },
			],
		});
		expect(await (await listScimGroups(request("GET", "/scim-groups"))).json()).toEqual({ scim_groups: [{ id: GROUP, display_name: "Contractors" }] });
	});

	it.each(READS)("$name: a PDP refusal returns before the read runs", async ({ read, call }) => {
		h.authorizeCli.mockResolvedValue({ error: new Response(JSON.stringify({ error: "Forbidden" }), { status: 403 }) });
		expect((await call()).status).toBe(403);
		expect(h.reads[read]).not.toHaveBeenCalled();
	});

	it.each(READS)("$name: a refusal the read throws is answered 403, and nothing else of it leaks", async ({ read, call }) => {
		h.reads[read].mockRejectedValue(new ForbiddenError("view", { type: "member" }));
		const res = await call();
		expect(res.status).toBe(403);
		h.reads[read].mockRejectedValue(new Error("connection string postgres://secret"));
		const failed = await call();
		expect(failed.status).toBe(500);
		expect(JSON.stringify(await failed.json())).not.toContain("postgres");
	});
});

describe("the writes", () => {
	it.each(WRITES)("$name: asks member:manage_members and runs the console's action as the token's actor", async ({ action, call }) => {
		const res = await call();
		expect(res.status).toBeLessThan(300);
		expect(h.authorizeCli).toHaveBeenCalledWith(expect.any(Request), "manage_members", { type: "member" });
		expect(h.actions[action]).toHaveBeenCalledTimes(1);
		expect(h.injected[0]).toEqual(ACTOR);
	});

	it.each(WRITES)("$name: a caller who is not an owner or admin is refused before the action runs", async ({ action, call }) => {
		h.authorizeCli.mockResolvedValue({ error: new Response(JSON.stringify({ error: "Forbidden" }), { status: 403 }) });
		expect((await call()).status).toBe(403);
		expect(h.actions[action]).not.toHaveBeenCalled();
	});

	it.each(WRITES)("$name: without the plan or a live licence it is refused 402, read-only", async ({ action, call }) => {
		h.actions[action].mockResolvedValue(UPSELL);
		const res = await call();
		expect(res.status).toBe(402);
		expect(await res.json()).toEqual({ error: UPSELL.error.message, code: "plan_limit" });
		// The reads keep answering: a lapsed licence leaves the mappings readable.
		expect((await getSettings(request("GET", ""))).status).toBe(200);
		expect((await listMappings(request("GET", "/mappings"))).status).toBe(200);
	});

	it("translates each body field for field into the console's input", async () => {
		await putSettings(request("PUT", "", { group_source: "scim", group_claim: "teams" }));
		expect(h.actions.updateGroupMappingSettings).toHaveBeenCalledWith({ groupSource: "scim", groupClaim: "teams" });
		await createClaimGroupRoute(request("POST", "/claim-groups", { sso_provider_id: PROVIDER, claim_value: " eng", label: "Engineering" }));
		// The value is passed as sent: the console refuses surrounding spaces rather than trimming them.
		expect(h.actions.createClaimGroup).toHaveBeenCalledWith({ ssoProviderId: PROVIDER, claimValue: " eng", label: "Engineering" });
		await renameClaimGroupRoute(request("PATCH", `/claim-groups/${GROUP}`, { label: "Platform" }), params(GROUP));
		expect(h.actions.renameClaimGroup).toHaveBeenCalledWith({ id: GROUP, label: "Platform" });
		await createRoleMappingRoute(request("POST", "/mappings", { scim_group_id: GROUP, role: "member" }));
		expect(h.actions.createRoleMapping).toHaveBeenCalledWith({ source: { kind: "scim", scimGroupId: GROUP }, role: "member" });
		await linkRoute(request("POST", "/team-links", { team_id: TEAM, claim_group_id: GROUP, confirm_removals: [USER] }));
		expect(h.actions.linkTeamToGroup).toHaveBeenCalledWith({ teamId: TEAM, source: { kind: "claim", claimGroupId: GROUP }, confirmRemovals: [USER] });
	});

	it("answers each write with its wire contract", async () => {
		const settings = await putSettings(request("PUT", "", { group_source: "scim", group_claim: "groups" }));
		expect(await settings.json()).toMatchObject({ saml_providers_updated: 1, reconciled: SUMMARY_WIRE, settings: { group_source: "sso_claim" } });
		const created = await createClaimGroupRoute(request("POST", "/claim-groups", { sso_provider_id: PROVIDER, claim_value: "eng", label: "Engineering" }));
		expect(created.status).toBe(201);
		expect(await created.json()).toEqual({ claim_group: CLAIM_GROUP_WIRE });
		const removed = await deleteClaimGroupRoute(request("DELETE", `/claim-groups/${GROUP}`), params(GROUP));
		expect(await removed.json()).toEqual({ deleted: true, mappings_removed: 1 });
		const mapped = await createRoleMappingRoute(request("POST", "/mappings", { claim_group_id: GROUP, role: "admin" }));
		expect(mapped.status).toBe(201);
		expect(await mapped.json()).toMatchObject({ mapping: { id: MAPPING, role: "admin" }, reconciled: SUMMARY_WIRE });
		const unmapped = await deleteMappingRoute(request("DELETE", `/mappings/${MAPPING}`), params(MAPPING));
		expect(await unmapped.json()).toEqual({ deleted: true, undone: SUMMARY_WIRE });
		expect(await (await reconcileRoute(request("POST", "/reconcile"))).json()).toEqual({ reconciled: SUMMARY_WIRE });
	});

	it("refuses a body that names two groups, or none, before anything runs", async () => {
		const both = await createRoleMappingRoute(request("POST", "/mappings", { claim_group_id: GROUP, scim_group_id: GROUP, role: "admin" }));
		expect(both.status).toBe(400);
		const none = await linkRoute(request("POST", "/team-links", { team_id: TEAM, confirm_removals: [] }));
		expect(none.status).toBe(400);
		const owner = await createRoleMappingRoute(request("POST", "/mappings", { claim_group_id: GROUP, role: "owner" }));
		expect(owner.status).toBe(400);
		expect(h.actions.createRoleMapping).not.toHaveBeenCalled();
		expect(h.actions.linkTeamToGroup).not.toHaveBeenCalled();
	});

	it("answers each console refusal with its status and sentence", async () => {
		h.actions.linkTeamToGroup.mockResolvedValue({
			ok: false,
			error: { kind: "conflict", message: "The team's members changed since the preview.", code: "PREVIEW_STALE" },
		});
		const stale = await linkRoute(request("POST", "/team-links", { team_id: TEAM, claim_group_id: GROUP, confirm_removals: [] }));
		expect(stale.status).toBe(409);
		expect(await stale.json()).toEqual({ error: "The team's members changed since the preview.", code: "preview_stale" });

		h.actions.renameClaimGroup.mockResolvedValue({ ok: false, error: { kind: "not-found", message: "Group not found." } });
		const missing = await renameClaimGroupRoute(request("PATCH", `/claim-groups/${GROUP}`, { label: "x" }), params(GROUP));
		expect(missing.status).toBe(404);

		h.actions.updateGroupMappingSettings.mockResolvedValue({ ok: false, error: { kind: "validation", message: "That name is reserved for the user's own details", fields: {} } });
		const invalid = await putSettings(request("PUT", "", { group_source: "sso_claim", group_claim: "email" }));
		expect(invalid.status).toBe(400);
		expect(await invalid.json()).toEqual({ error: "That name is reserved for the user's own details" });

		h.actions.deleteGroupMapping.mockResolvedValue({ ok: false, error: { kind: "forbidden", message: "You don't have permission to do that." } });
		expect((await deleteMappingRoute(request("DELETE", `/mappings/${MAPPING}`), params(MAPPING))).status).toBe(403);
	});
});

describe("the link-team preview", () => {
	it("answers the console's preview for the team and the group, and changes nothing", async () => {
		const res = await previewRoute(request("POST", "/team-links/preview", { team_id: TEAM, claim_group_id: GROUP }));
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({
			preview: { team_id: TEAM, already_linked: false, would_remove: [{ user_id: USER, name: "Ex", email: "ex@acme.test" }], would_add: [], group_members: 0 },
		});
		expect(h.reads.readLinkTeamPreview).toHaveBeenCalledWith({ teamId: TEAM, source: { kind: "claim", claimGroupId: GROUP } });
		expect(h.authorizeCli).toHaveBeenCalledWith(expect.any(Request), "manage_members", { type: "member" });
		for (const action of Object.values(h.actions)) expect(action).not.toHaveBeenCalled();
	});

	it("is refused 402 without the plan, and 403 for a caller who may not manage members", async () => {
		const { ActionRefusal } = await import("@/lib/actions/result");
		h.reads.readLinkTeamPreview.mockRejectedValue(new ActionRefusal("entitlement", "Identity-provider group mapping requires an Enterprise plan.", "groupMapping"));
		expect((await previewRoute(request("POST", "/team-links/preview", { team_id: TEAM, claim_group_id: GROUP }))).status).toBe(402);
		h.authorizeCli.mockResolvedValue({ error: new Response("{}", { status: 403 }) });
		expect((await previewRoute(request("POST", "/team-links/preview", { team_id: TEAM, claim_group_id: GROUP }))).status).toBe(403);
	});
});

describe("EDN-E6-UI's reads (#8651)", () => {
	it("the source-switch preview asks member:manage_members and answers the console's preview, changing nothing", async () => {
		const res = await switchPreviewRoute(request("POST", "/source-switch/preview", { group_source: "scim" }));
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({
			preview: {
				from: "sso_claim",
				to: "scim",
				stopping: {
					teams: [{ mapping_id: MAPPING, team_id: TEAM, team_name: "platform", group: "Engineering", source_kind: "claim", would_remove: 9, would_add: 0, emptied: true }],
					roles: [],
				},
				starting: { teams: [], roles: [{ mapping_id: MAPPING, role: "member", group: "Contractors", source_kind: "scim", people: 2 }] },
				people_taken_off: 9,
				teams_losing_people: 1,
				roles_restored: 0,
				roles_set: 2,
			},
		});
		expect(h.reads.readGroupSourceSwitchPreview).toHaveBeenCalledWith({ groupSource: "scim" });
		expect(h.authorizeCli).toHaveBeenCalledWith(expect.any(Request), "manage_members", { type: "member" });
		expect(h.injected).toEqual([ACTOR]);
		for (const action of Object.values(h.actions)) expect(action).not.toHaveBeenCalled();
	});

	it("the source-switch preview refuses an unknown source before the read runs, and answers the plan refusal 402", async () => {
		expect((await switchPreviewRoute(request("POST", "/source-switch/preview", { group_source: "ldap" }))).status).toBe(400);
		expect(h.reads.readGroupSourceSwitchPreview).not.toHaveBeenCalled();
		const { ActionRefusal } = await import("@/lib/actions/result");
		h.reads.readGroupSourceSwitchPreview.mockRejectedValue(
			new ActionRefusal("entitlement", "Identity-provider group mapping requires an Enterprise plan.", "groupMapping"),
		);
		expect((await switchPreviewRoute(request("POST", "/source-switch/preview", { group_source: "none" }))).status).toBe(402);
	});

	it("the missing-claim count asks member:view and answers a count and a time, never who", async () => {
		const res = await claimMissingRoute(request("GET", "/claim-missing"));
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ claim_missing: { count: 2, last_at: "2026-12-05T10:00:00.000Z", days: 7 } });
		expect(h.authorizeCli).toHaveBeenCalledWith(expect.any(Request), "view", { type: "member" });
	});

	it("the claim values seen ask member:manage_members and answer values only", async () => {
		const res = await claimValuesRoute(request("GET", "/claim-values"));
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({
			claim_values: [
				{
					sso_provider_id: PROVIDER,
					provider_id: "okta",
					claim_value: "3c7a91e2-0b4d-4c8a-9e1f-5a6b7c8d9e01",
					first_seen_at: "2026-12-01T00:00:00.000Z",
					last_seen_at: "2026-12-05T00:00:00.000Z",
					mapped: false,
				},
			],
		});
		expect(h.authorizeCli).toHaveBeenCalledWith(expect.any(Request), "manage_members", { type: "member" });
		h.authorizeCli.mockResolvedValue({ error: new Response("{}", { status: 403 }) });
		expect((await claimValuesRoute(request("GET", "/claim-values"))).status).toBe(403);
		expect(h.reads.readClaimValuesSeen).toHaveBeenCalledTimes(1);
	});
});
