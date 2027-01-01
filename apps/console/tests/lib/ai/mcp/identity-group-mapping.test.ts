// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// #8658 — the `access` MCP tools for IdP group mappings. Held here:
//
//   · the five reads are listed to a `read` token and the change request only to one that also carries
//     `apply`; every tool keeps the access group's rule (no secret, every output field named);
//   · a read runs the console page's own read as the token's actor and answers the CLI's wire shape;
//   · the write only RECORDS a change request — it reaches `deps.requestChange` and nothing else — and
//     the change it records is exactly what the access-change family accepts and later applies;
//   · approving runs the console's own server action as the approver, and a refusal of that action is
//     thrown with the console's sentence.

import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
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
	injected: [] as unknown[],
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/rpc/procedures/sso-group-mapping", () => h.reads);
vi.mock("@/app/server/actions/sso-group-mapping", () => h.actions);
vi.mock("@/lib/authz/actor-context", () => ({
	runWithActor: async (actor: unknown, fn: () => Promise<unknown>) => {
		h.injected.push(actor);
		return fn();
	},
}));

import { accessContractViolations } from "@/lib/ai/mcp/identity/contract";
import { createGroupMappingHandlers, GROUP_MAPPING_TOOLS } from "@/lib/ai/mcp/identity/group-mapping";
import type { AccessChangeRequest, AccessHandlerDeps } from "@/lib/ai/mcp/identity/served";
import { McpToolRefusal } from "@/lib/ai/mcp/served";
import { type SurfaceQuery, selectExternalTools, toolContractViolations } from "@/lib/ai/mcp/surface";
import { GROUP_MAPPING_FAMILY } from "@/lib/approvals/access-change/families/group-mapping";
import type { Actor } from "@/lib/authz/types";

const ACTOR: Actor = { userId: "11111111-1111-4111-8111-111111111111", orgId: "22222222-2222-4222-8222-222222222222", credential: "session" };
const CTX = { actor: ACTOR, appOrigin: "https://console.example" };
/** An organization that uses SSO or SCIM, whose default list carries the access tools (A-20). */
const UNSCOPED: SurfaceQuery = { readonly: false, projectId: null, features: null, identityGovernance: true };
const GROUP = "33333333-3333-4333-8333-333333333333";
const TEAM = "44444444-4444-4444-8444-444444444444";
const USER = "55555555-5555-4555-8555-555555555555";
const READS = [
	"get_group_mapping_settings",
	"list_claim_groups",
	"list_group_mappings",
	"list_group_mapping_scim_groups",
	"preview_team_link",
	"preview_group_source_switch",
	"get_group_claim_missing",
	"list_claim_values_seen",
];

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

describe("the group-mapping tools on the surface", () => {
	const names = (scopes: ("read" | "apply")[]) =>
		selectExternalTools({ query: UNSCOPED, scopes }).map((t) => t.name).filter((n) => n in GROUP_MAPPING_TOOLS);

	it("lists the reads to a read token, and the change request only with apply", () => {
		expect(names(["read"])).toEqual(READS);
		expect(names(["read", "apply"])).toEqual([...READS, "request_group_mapping_change"]);
	});

	it("keeps every tool to the general and the access contract", () => {
		for (const [name, tool] of Object.entries(GROUP_MAPPING_TOOLS)) {
			expect({ name, violations: [...toolContractViolations(name, tool), ...accessContractViolations(tool)] }).toEqual({
				name,
				violations: [],
			});
		}
	});
});

describe("the reads", () => {
	it("run the console page's read as the token's actor and answer the wire shape", async () => {
		h.reads.readClaimGroups.mockResolvedValue([
			{ id: GROUP, ssoProviderId: "p1", providerId: "okta", claimValue: "eng", label: "Engineering", observedMembers: 3, createdAt: "2026-01-01T00:00:00.000Z" },
		]);
		const handlers = createGroupMappingHandlers(recordingDeps().deps);
		await expect(handlers.list_claim_groups.call({}, CTX)).resolves.toEqual({
			claim_groups: [
				{ id: GROUP, sso_provider_id: "p1", provider_id: "okta", claim_value: "eng", label: "Engineering", observed_members: 3, created_at: "2026-01-01T00:00:00.000Z" },
			],
		});
		expect(h.injected).toEqual([ACTOR]);
	});

	it("previews a link for exactly one group, and refuses two", async () => {
		h.reads.readLinkTeamPreview.mockResolvedValue({ teamId: TEAM, alreadyLinked: false, wouldRemove: [{ userId: USER, name: null, email: "ex@acme.test" }], wouldAdd: [], groupMembers: 4 });
		const handlers = createGroupMappingHandlers(recordingDeps().deps);
		await expect(handlers.preview_team_link.call({ team_id: TEAM, scim_group_id: GROUP }, CTX)).resolves.toEqual({
			team_id: TEAM,
			already_linked: false,
			would_remove: [{ user_id: USER, name: null, email: "ex@acme.test" }],
			would_add: [],
			group_members: 4,
		});
		expect(h.reads.readLinkTeamPreview).toHaveBeenCalledWith({ teamId: TEAM, source: { kind: "scim", scimGroupId: GROUP } });
		await expect(handlers.preview_team_link.call({ team_id: TEAM, scim_group_id: GROUP, claim_group_id: GROUP }, CTX)).rejects.toBeInstanceOf(McpToolRefusal);
	});

	it("previews a source switch, counts sign-ins without the claim, and lists values seen (#8651)", async () => {
		h.reads.readGroupSourceSwitchPreview.mockResolvedValue({
			from: "sso_claim",
			to: "none",
			stopping: { teams: [], roles: [{ mappingId: GROUP, role: "admin", group: "Admins", sourceKind: "claim", people: 3 }] },
			starting: { teams: [], roles: [] },
			peopleTakenOff: 0,
			teamsLosingPeople: 0,
			rolesRestored: 3,
			rolesSet: 0,
		});
		h.reads.readGroupClaimMissing.mockResolvedValue({ count: 1, lastAt: null, days: 7 });
		h.reads.readClaimValuesSeen.mockResolvedValue([
			{ ssoProviderId: "p1", providerId: "okta", claimValue: "eng", firstSeenAt: "a", lastSeenAt: "b", mapped: true },
		]);
		const handlers = createGroupMappingHandlers(recordingDeps().deps);
		await expect(handlers.preview_group_source_switch.call({ group_source: "none" }, CTX)).resolves.toMatchObject({
			from: "sso_claim",
			to: "none",
			stopping: { roles: [{ mapping_id: GROUP, role: "admin", group: "Admins", source_kind: "claim", people: 3 }] },
			roles_restored: 3,
		});
		expect(h.reads.readGroupSourceSwitchPreview).toHaveBeenCalledWith({ groupSource: "none" });
		await expect(handlers.get_group_claim_missing.call({}, CTX)).resolves.toEqual({ count: 1, last_at: null, days: 7 });
		await expect(handlers.list_claim_values_seen.call({}, CTX)).resolves.toEqual({
			claim_values: [{ sso_provider_id: "p1", provider_id: "okta", claim_value: "eng", first_seen_at: "a", last_seen_at: "b", mapped: true }],
		});
	});

	it("passes the read's own refusal through", async () => {
		h.reads.readGroupMappingBootstrap.mockRejectedValue(new Error("Forbidden: view on member"));
		const handlers = createGroupMappingHandlers(recordingDeps().deps);
		await expect(handlers.get_group_mapping_settings.call({}, CTX)).rejects.toThrow("Forbidden");
	});
});

describe("request_group_mapping_change", () => {
	it("records a change request and changes nothing", async () => {
		const { deps, requests } = recordingDeps();
		const handlers = createGroupMappingHandlers(deps);
		const answer = await handlers.request_group_mapping_change.call(
			{
				change: { action: "link_team", team_id: TEAM, claim_group_id: GROUP, confirm_removals: [USER] },
				reason: "Platform follows the Entra group",
				idempotency_key: "link-platform-1",
			},
			CTX,
		);
		expect(answer).toMatchObject({ approval_id: "req-1", status: "pending", approve_url: "https://console.example/approvals/req-1" });
		expect(requests).toEqual([
			{
				feature: "group_mapping",
				tool: "request_group_mapping_change",
				summary: expect.stringContaining("taking 1 person(s) off the team"),
				change: { action: "link_team", teamId: TEAM, source: { kind: "claim", claimGroupId: GROUP }, confirmRemovals: [USER] },
				reason: "Platform follows the Entra group",
				idempotencyKey: "mcp:access:link-platform-1",
			},
		]);
		for (const action of Object.values(h.actions)) expect(action).not.toHaveBeenCalled();
	});

	it("records every action in exactly the input the family accepts", async () => {
		const { deps, requests } = recordingDeps();
		const handlers = createGroupMappingHandlers(deps);
		const changes = [
			{ action: "set_source", group_source: "sso_claim", group_claim: "groups" },
			{ action: "create_claim_group", sso_provider_id: GROUP, claim_value: "eng", label: "Engineering" },
			{ action: "rename_claim_group", claim_group_id: GROUP, label: "Platform" },
			{ action: "delete_claim_group", claim_group_id: GROUP },
			{ action: "add_role_mapping", scim_group_id: GROUP, role: "admin" },
			{ action: "link_team", team_id: TEAM, scim_group_id: GROUP, confirm_removals: [] },
			{ action: "delete_mapping", mapping_id: GROUP },
			{ action: "reconcile" },
		];
		for (const [i, change] of changes.entries()) {
			await handlers.request_group_mapping_change.call({ change, idempotency_key: `key-${i}-padding` }, CTX);
		}
		expect(requests).toHaveLength(changes.length);
		expect(GROUP_MAPPING_FAMILY).not.toBeNull();
		for (const request of requests) {
			expect({ change: request.change, parsed: GROUP_MAPPING_FAMILY?.parse(request.change) }).toMatchObject({ parsed: { ok: true } });
		}
	});

	it("refuses a role mapping naming two groups, or a change no action names", async () => {
		const handlers = createGroupMappingHandlers(recordingDeps().deps);
		await expect(
			handlers.request_group_mapping_change.call(
				{ change: { action: "add_role_mapping", claim_group_id: GROUP, scim_group_id: GROUP, role: "member" }, idempotency_key: "two-groups-1" },
				CTX,
			),
		).rejects.toBeInstanceOf(McpToolRefusal);
		await expect(
			handlers.request_group_mapping_change.call({ change: { action: "make_owner" }, idempotency_key: "owner-key-1" }, CTX),
		).rejects.toThrow();
	});
});

describe("approving a group-mapping change", () => {
	const APPROVER: Actor = { ...ACTOR, userId: "66666666-6666-4666-8666-666666666666" };

	it("runs the console's own write as the approver", async () => {
		h.actions.linkTeamToGroup.mockResolvedValue({ ok: true, data: { id: "m1", removed: 1, reconciled: {} } });
		await GROUP_MAPPING_FAMILY?.apply(APPROVER, {
			action: "link_team",
			teamId: TEAM,
			source: { kind: "claim", claimGroupId: GROUP },
			confirmRemovals: [USER],
		});
		expect(h.actions.linkTeamToGroup).toHaveBeenCalledWith({ teamId: TEAM, source: { kind: "claim", claimGroupId: GROUP }, confirmRemovals: [USER] });
		expect(h.injected).toEqual([APPROVER]);
	});

	it("throws the console's refusal, so the request records why it failed", async () => {
		h.actions.linkTeamToGroup.mockResolvedValue({
			ok: false,
			error: { kind: "conflict", message: "The team's members changed since the preview.", code: "PREVIEW_STALE" },
		});
		await expect(
			GROUP_MAPPING_FAMILY?.apply(APPROVER, { action: "link_team", teamId: TEAM, source: { kind: "claim", claimGroupId: GROUP }, confirmRemovals: [] }),
		).rejects.toThrow("The team's members changed since the preview.");
		h.actions.reconcileGroupMappingsNow.mockResolvedValue({ ok: false, error: { kind: "entitlement", message: "Needs Enterprise.", feature: "groupMapping" } });
		await expect(GROUP_MAPPING_FAMILY?.apply(APPROVER, { action: "reconcile" })).rejects.toThrow("Needs Enterprise.");
		h.actions.deleteGroupMapping.mockResolvedValue({ ok: false, error: { kind: "forbidden", message: "You don't have permission to do that." } });
		await expect(GROUP_MAPPING_FAMILY?.apply(APPROVER, { action: "delete_mapping", id: GROUP })).rejects.toThrow("Forbidden");
	});

	it("refuses a change that names owner", () => {
		expect(GROUP_MAPPING_FAMILY?.parse({ action: "add_role_mapping", source: { kind: "claim", claimGroupId: GROUP }, role: "owner" })).toMatchObject({ ok: false });
	});
});
