"use server";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Identity-provider group mapping WRITES (EDN-E6; editions identity spec §3.5, §5, Q9-Q13). The
// reads — settings, claim groups, mappings, SCIM groups and the link-team preview — are
// `lib/rpc/procedures/sso-group-mapping.ts`.
//
// Every mutation is a `defineAction`, gated on `member:manage_members` (owners and admins), the
// scope's `groupMapping` entitlement, and an installed identity group port (`getIdentityGroupsPort`:
// with no enterprise module there is none, and every mutation answers the upsell). The rows are
// core's schema; what they MEAN for a member is the enterprise module's reconcile, which every
// mutation runs through the port for the members it can affect.
//
// The rules the actions keep:
//   - a mapping targets a team or the member role (`admin` | `member`), never owner (Q10);
//   - a team is linked to at most one group, and linking takes a preview and a confirm: the confirm
//     names the people the preview said would be taken off the team, and is refused when that is no
//     longer who would be (Q11);
//   - deleting a mapping undoes what it gave before it is gone: a linked team's members (owners
//     aside) are taken off it, and a role mapping's members are reconciled, which restores
//     `role_before` where nothing else applies. The RESTRICT foreign keys on the claim group and the
//     team make the order explicit — a claim group or a team cannot be deleted while a mapping still
//     reads it;
//   - the group source and claim are one setting; for a SAML provider the claim is written into its
//     attribute mapping (`mapping.extraFields`), the only way `@better-auth/sso` hands a SAML
//     attribute to the sign-in.
//   - a team LINK can be removed after the licence lapses (#8651 Q2), as revoke and disconnect stay
//     allowed elsewhere: a linked team stays managed while lapsed (`isTeamManaged` is not gated), so
//     removing its link is the one way out. It needs no reconcile, only `member:manage_members`.
//     Everything else, a role mapping's removal included, still needs the entitlement;
//   - an organization holds at most GROUP_MAPPING_LIST_CAP claim groups and as many mappings
//     (#8651 Q9): both lists are read whole, so every write that adds a row refuses past the cap.
// A team's membership change goes through the identity provider's lifecycle path
// (lib/authz/member-lifecycle.ts), which mirrors to OpenFGA.

import type { IdentityGroupsPort } from "@alethia/enterprise-api";
import { and, count, eq } from "drizzle-orm";
import { z } from "zod";
import { defineAction } from "@/lib/actions/define-action";
import { ActionRefusal, type ActionResult } from "@/lib/actions/result";
import { recordActivity } from "@/lib/authz/activity";
import { getEntitlements } from "@/lib/authz/entitlements";
import { authorizeQuiet } from "@/lib/authz/guard";
import { removeTeamMember } from "@/lib/authz/member-lifecycle";
import type { Actor } from "@/lib/authz/types";
import { getServiceDb } from "@/lib/db";
import {
	idpClaimGroup,
	idpGroupMapping,
	idpManagedMemberRole,
	member,
	orgSignInPolicy,
	ssoProvider,
} from "@/lib/db/schema";
import { getIdentityGroupsPort } from "@/lib/enterprise";
import {
	computeLinkTeamPreview,
	GROUP_MAPPING_UPSELL,
	isOwnerMemberRole,
	sourceInOrg,
	teamRoster,
} from "@/lib/rpc/procedures/sso-group-mapping";
import {
	createClaimGroupSchema,
	createRoleMappingSchema,
	GROUP_MAPPING_LIST_CAP,
	groupMappingIdSchema,
	groupMappingSettingsSchema,
	linkTeamSchema,
	type MappingSource,
	RESERVED_GROUP_CLAIM_NAMES,
	renameClaimGroupSchema,
} from "@/lib/validations/sso-group-mapping";

/** The sentence the identity provider's team changes are recorded with. */
const UNLINK_REASON = "Identity-provider group mapping: the team's link to its group was removed.";
const LINK_REASON = "Identity-provider group mapping: the team was linked to a group.";

/** What every reconcile of a batch of members changed, summed. */
export interface ReconcileSummary {
	members: number;
	teamsAdded: number;
	teamsRemoved: number;
	rolesSet: number;
}

/** The PDP's `member:manage_members`, the scope's entitlement, and the installed port. */
async function requireGroupMappingAdmin(): Promise<{ actor: Actor; port: IdentityGroupsPort }> {
	const actor = await authorizeQuiet("manage_members", { type: "member" });
	if (!getEntitlements(actor).groupMapping) {
		throw new ActionRefusal("entitlement", GROUP_MAPPING_UPSELL, "groupMapping");
	}
	const port = getIdentityGroupsPort();
	if (!port) throw new ActionRefusal("entitlement", GROUP_MAPPING_UPSELL, "groupMapping");
	return { actor, port };
}

/** The refusal of a claim group or a mapping past the organization's cap, or nothing. */
async function refuseAtCap(orgId: string, what: "claim groups" | "mappings"): Promise<void> {
	const table = what === "claim groups" ? idpClaimGroup : idpGroupMapping;
	const [row] = await getServiceDb().select({ n: count() }).from(table).where(eq(table.org_id, orgId));
	if ((row?.n ?? 0) >= GROUP_MAPPING_LIST_CAP) {
		throw new ActionRefusal(
			"conflict",
			`An organization can have at most ${GROUP_MAPPING_LIST_CAP} ${what}. Delete one to add another.`,
		);
	}
}

/** Reconciles `userIds` of the actor's org through the port; refuses with the port's own refusal. */
async function reconcileMembers(port: IdentityGroupsPort, orgId: string, userIds: readonly string[]): Promise<ReconcileSummary> {
	const summary: ReconcileSummary = { members: 0, teamsAdded: 0, teamsRemoved: 0, rolesSet: 0 };
	for (const userId of new Set(userIds)) {
		const result = await port.reconcileGroups({ organizationId: orgId, userId });
		if (!result.ok) throw new ActionRefusal("entitlement", result.refusal.message, result.refusal.capability);
		summary.members += 1;
		summary.teamsAdded += result.value.teamsAdded.length;
		summary.teamsRemoved += result.value.teamsRemoved.length;
		if (result.value.roleSet !== null) summary.rolesSet += 1;
	}
	return summary;
}

/** The org's active members. */
async function activeMemberIds(orgId: string): Promise<string[]> {
	const rows = await getServiceDb()
		.select({ userId: member.userId })
		.from(member)
		.where(and(eq(member.organizationId, orgId), eq(member.status, "active")));
	return rows.map((r) => r.userId);
}

/** The org's members whose role a mapping manages (`idp_managed_member_role`). */
async function managedRoleMemberIds(orgId: string): Promise<string[]> {
	const rows = await getServiceDb()
		.select({ userId: idpManagedMemberRole.user_id })
		.from(idpManagedMemberRole)
		.where(eq(idpManagedMemberRole.org_id, orgId));
	return rows.map((r) => r.userId);
}

/**
 * Takes every person but an owner off team `teamId` of org `orgId`, through the identity provider's
 * lifecycle path (mirrored to OpenFGA). Answers how many were taken off.
 */
async function removeLinkedMembers(orgId: string, teamId: string, reason: string, only?: ReadonlySet<string>): Promise<number> {
	let removed = 0;
	for (const person of await teamRoster(orgId, teamId)) {
		if (isOwnerMemberRole(person.role)) continue;
		if (only && !only.has(person.userId)) continue;
		const outcome = await removeTeamMember({ orgId, userId: person.userId, teamId, reason });
		if (!outcome.ok) throw new ActionRefusal("conflict", outcome.refusal.message);
		if (outcome.value.removed) removed += 1;
	}
	return removed;
}

/** A mapping of the actor's org, or a not-found refusal. */
async function ownedMapping(orgId: string, id: string) {
	const [row] = await getServiceDb()
		.select({
			id: idpGroupMapping.id,
			teamId: idpGroupMapping.team_id,
			memberRole: idpGroupMapping.member_role,
		})
		.from(idpGroupMapping)
		.where(and(eq(idpGroupMapping.id, id), eq(idpGroupMapping.org_id, orgId)))
		.limit(1);
	if (!row) throw new ActionRefusal("not-found", "Mapping not found.");
	return row;
}

/**
 * Deletes one mapping and undoes what it gave. A team link: the team's members (owners aside) are
 * taken off it, the mapping is deleted, and anyone a concurrent reconcile put back in between is taken
 * off again. A role mapping: the mapping is deleted, then every member whose role a mapping manages
 * is reconciled, which restores `role_before` where no other mapping applies.
 */
async function deleteMappingAndUndo(
	actor: Actor,
	port: IdentityGroupsPort | null,
	mapping: { id: string; teamId: string | null },
): Promise<ReconcileSummary> {
	if (mapping.teamId !== null) {
		const first = await removeLinkedMembers(actor.orgId, mapping.teamId, UNLINK_REASON);
		await getServiceDb()
			.delete(idpGroupMapping)
			.where(and(eq(idpGroupMapping.id, mapping.id), eq(idpGroupMapping.org_id, actor.orgId)));
		const second = await removeLinkedMembers(actor.orgId, mapping.teamId, UNLINK_REASON);
		recordActivity(actor, "delete", { type: "idp_group_mapping", id: mapping.id }, { reason: UNLINK_REASON });
		return { members: first + second, teamsAdded: 0, teamsRemoved: first + second, rolesSet: 0 };
	}
	if (port === null) throw new ActionRefusal("entitlement", GROUP_MAPPING_UPSELL, "groupMapping");
	const affected = await managedRoleMemberIds(actor.orgId);
	await getServiceDb()
		.delete(idpGroupMapping)
		.where(and(eq(idpGroupMapping.id, mapping.id), eq(idpGroupMapping.org_id, actor.orgId)));
	recordActivity(actor, "delete", { type: "idp_group_mapping", id: mapping.id });
	return reconcileMembers(port, actor.orgId, affected);
}

/** Whether a database error is a unique violation (SQLSTATE 23505), anywhere in its cause chain. */
function isUniqueViolation(err: unknown): boolean {
	let cur: unknown = err;
	for (let i = 0; i < 6 && typeof cur === "object" && cur !== null; i++) {
		if (Reflect.get(cur, "code") === "23505") return true;
		cur = Reflect.get(cur, "cause");
	}
	return false;
}

/** The mapping row's source columns for `source`. */
function sourceColumns(source: MappingSource): { scim_group_id: string | null; claim_group_id: string | null } {
	return source.kind === "claim"
		? { scim_group_id: null, claim_group_id: source.claimGroupId }
		: { scim_group_id: source.scimGroupId, claim_group_id: null };
}

/** Adds a claim group: a value one of the org's SSO providers sends in its group claim. */
export async function createClaimGroup(
	raw: z.input<typeof createClaimGroupSchema>,
): Promise<ActionResult<{ id: string }>> {
	return defineAction({
		input: createClaimGroupSchema,
		run: async ({ input }) => {
			const { actor } = await requireGroupMappingAdmin();
			const db = getServiceDb();
			const [provider] = await db
				.select({ id: ssoProvider.id })
				.from(ssoProvider)
				.where(and(eq(ssoProvider.id, input.ssoProviderId), eq(ssoProvider.organizationId, actor.orgId)))
				.limit(1);
			if (!provider) throw new ActionRefusal("not-found", "Provider not found.");
			await refuseAtCap(actor.orgId, "claim groups");
			const [row] = await db
				.insert(idpClaimGroup)
				.values({
					org_id: actor.orgId,
					sso_provider_id: provider.id,
					claim_value: input.claimValue,
					label: input.label,
					created_by: actor.userId,
				})
				.onConflictDoNothing({ target: [idpClaimGroup.sso_provider_id, idpClaimGroup.claim_value] })
				.returning({ id: idpClaimGroup.id });
			if (!row) throw new ActionRefusal("conflict", "This provider already has a group with that value.");
			recordActivity(actor, "create", { type: "idp_claim_group", id: row.id }, { resourceName: input.label });
			return { id: row.id };
		},
	})(raw);
}

/** Renames a claim group. Its value cannot change: the mappings and the sign-ins match on it. */
export async function renameClaimGroup(
	raw: z.input<typeof renameClaimGroupSchema>,
): Promise<ActionResult<{ renamed: true }>> {
	return defineAction({
		input: renameClaimGroupSchema,
		run: async ({ input }) => {
			const { actor } = await requireGroupMappingAdmin();
			const updated = await getServiceDb()
				.update(idpClaimGroup)
				.set({ label: input.label })
				.where(and(eq(idpClaimGroup.id, input.id), eq(idpClaimGroup.org_id, actor.orgId)))
				.returning({ id: idpClaimGroup.id });
			if (updated.length === 0) throw new ActionRefusal("not-found", "Group not found.");
			recordActivity(actor, "edit", { type: "idp_claim_group", id: input.id }, { resourceName: input.label });
			return { renamed: true as const };
		},
	})(raw);
}

/** Deletes a claim group, after deleting and undoing every mapping that reads it. */
export async function deleteClaimGroup(
	raw: z.input<typeof groupMappingIdSchema>,
): Promise<ActionResult<{ deleted: true; mappingsRemoved: number }>> {
	return defineAction({
		input: groupMappingIdSchema,
		run: async ({ input }) => {
			const { actor, port } = await requireGroupMappingAdmin();
			const db = getServiceDb();
			const [group] = await db
				.select({ id: idpClaimGroup.id, label: idpClaimGroup.label })
				.from(idpClaimGroup)
				.where(and(eq(idpClaimGroup.id, input.id), eq(idpClaimGroup.org_id, actor.orgId)))
				.limit(1);
			if (!group) throw new ActionRefusal("not-found", "Group not found.");
			const mappings = await db
				.select({ id: idpGroupMapping.id, teamId: idpGroupMapping.team_id })
				.from(idpGroupMapping)
				.where(and(eq(idpGroupMapping.claim_group_id, group.id), eq(idpGroupMapping.org_id, actor.orgId)));
			for (const mapping of mappings) await deleteMappingAndUndo(actor, port, mapping);
			await db.delete(idpClaimGroup).where(and(eq(idpClaimGroup.id, group.id), eq(idpClaimGroup.org_id, actor.orgId)));
			recordActivity(actor, "delete", { type: "idp_claim_group", id: group.id }, { resourceName: group.label });
			return { deleted: true as const, mappingsRemoved: mappings.length };
		},
	})(raw);
}

/**
 * Maps a group to the member role (`admin` | `member`, never owner), then reconciles every active
 * member, so the people in the group hold the role at once.
 */
export async function createRoleMapping(
	raw: z.input<typeof createRoleMappingSchema>,
): Promise<ActionResult<{ id: string; reconciled: ReconcileSummary }>> {
	return defineAction({
		input: createRoleMappingSchema,
		run: async ({ input }) => {
			const { actor, port } = await requireGroupMappingAdmin();
			if (!(await sourceInOrg(actor.orgId, input.source))) throw new ActionRefusal("not-found", "Group not found.");
			await refuseAtCap(actor.orgId, "mappings");
			const [row] = await getServiceDb()
				.insert(idpGroupMapping)
				.values({ org_id: actor.orgId, ...sourceColumns(input.source), member_role: input.role, created_by: actor.userId })
				.onConflictDoNothing()
				.returning({ id: idpGroupMapping.id });
			if (!row) throw new ActionRefusal("conflict", "This group is already mapped to that role.");
			recordActivity(actor, "create", { type: "idp_group_mapping", id: row.id });
			const reconciled = await reconcileMembers(port, actor.orgId, await activeMemberIds(actor.orgId));
			return { id: row.id, reconciled };
		},
	})(raw);
}

/** Whether two id lists hold the same ids. */
function sameIds(a: readonly string[], b: readonly string[]): boolean {
	const left = new Set(a);
	const right = new Set(b);
	return left.size === right.size && [...left].every((id) => right.has(id));
}

/**
 * Links a team to a group (Q11, Q13): the confirm of the preview. Refused when the team is already
 * linked, and when the people who would be taken off the team are no longer the ones the preview
 * named. On confirm those people are taken off, the link is written, and every active member is
 * reconciled, which puts the group's members on the team.
 */
export async function linkTeamToGroup(
	raw: z.input<typeof linkTeamSchema>,
): Promise<ActionResult<{ id: string; removed: number; reconciled: ReconcileSummary }>> {
	return defineAction({
		input: linkTeamSchema,
		run: async ({ input }) => {
			const { actor, port } = await requireGroupMappingAdmin();
			const preview = await computeLinkTeamPreview(actor.orgId, input.teamId, input.source);
			if (!preview) throw new ActionRefusal("not-found", "Team or group not found.");
			if (preview.alreadyLinked) throw new ActionRefusal("conflict", "This team is already linked to a group.");
			const removals = preview.wouldRemove.map((p) => p.userId);
			if (!sameIds(removals, input.confirmRemovals)) {
				throw new ActionRefusal(
					"conflict",
					"The team's members changed since the preview. Preview the link again before you confirm it.",
					undefined,
					"PREVIEW_STALE",
				);
			}

			await refuseAtCap(actor.orgId, "mappings");
			let id: string;
			try {
				const [row] = await getServiceDb()
					.insert(idpGroupMapping)
					.values({ org_id: actor.orgId, ...sourceColumns(input.source), team_id: input.teamId, created_by: actor.userId })
					.returning({ id: idpGroupMapping.id });
				if (!row) throw new Error("the mapping insert returned no row");
				id = row.id;
			} catch (err) {
				if (isUniqueViolation(err)) throw new ActionRefusal("conflict", "This team is already linked to a group.");
				throw err;
			}
			const removed = await removeLinkedMembers(actor.orgId, input.teamId, LINK_REASON, new Set(removals));
			recordActivity(actor, "create", { type: "idp_group_mapping", id }, { reason: LINK_REASON });
			const reconciled = await reconcileMembers(port, actor.orgId, await activeMemberIds(actor.orgId));
			return { id, removed, reconciled };
		},
	})(raw);
}

/**
 * Deletes a mapping and undoes what it gave (see the file header). A team link can be removed after
 * the licence lapses; a role mapping cannot.
 */
export async function deleteGroupMapping(
	raw: z.input<typeof groupMappingIdSchema>,
): Promise<ActionResult<{ deleted: true; undone: ReconcileSummary }>> {
	return defineAction({
		input: groupMappingIdSchema,
		run: async ({ input }) => {
			const actor = await authorizeQuiet("manage_members", { type: "member" });
			const mapping = await ownedMapping(actor.orgId, input.id);
			// A team link comes off without the entitlement (#8651 Q2): its undo is core's own
			// removals, and no reconcile runs. A role mapping's undo is the reconcile, so it needs both.
			const port = mapping.teamId !== null ? null : (await requireGroupMappingAdmin()).port;
			const undone = await deleteMappingAndUndo(actor, port, mapping);
			return { deleted: true as const, undone };
		},
	})(raw);
}

/** A plain object's own entries as a record, or an empty record when `value` is not a plain object. */
function plainRecord(value: unknown): Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return {};
	return Object.fromEntries(Object.entries(value));
}

/**
 * A stored SAML config with the group claim written into its attribute mapping
 * (`mapping.extraFields[claim] = claim`), or null when it already carries it or cannot be read.
 */
function samlConfigWithGroupClaim(samlConfig: string, claim: string): string | null {
	if (RESERVED_GROUP_CLAIM_NAMES.includes(claim)) return null;
	let parsed: unknown;
	try {
		parsed = JSON.parse(samlConfig);
	} catch {
		return null;
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
	const config = plainRecord(parsed);
	const mapping = plainRecord(config.mapping);
	const extraFields = plainRecord(mapping.extraFields);
	if (extraFields[claim] === claim) return null;
	return JSON.stringify({ ...config, mapping: { ...mapping, extraFields: { ...extraFields, [claim]: claim } } });
}

/**
 * Sets the org's group source and claim (Q12), writes the claim into every SAML provider's attribute
 * mapping while the source is `sso_claim`, then reconciles every active member: a source that changed
 * applies the other kind's mappings, or none.
 */
export async function updateGroupMappingSettings(
	raw: z.input<typeof groupMappingSettingsSchema>,
): Promise<ActionResult<{ updated: true; samlProvidersUpdated: number; reconciled: ReconcileSummary }>> {
	return defineAction({
		input: groupMappingSettingsSchema,
		run: async ({ input }) => {
			const { actor, port } = await requireGroupMappingAdmin();
			const db = getServiceDb();
			await db
				.insert(orgSignInPolicy)
				.values({ org_id: actor.orgId, group_source: input.groupSource, group_claim: input.groupClaim, updated_by: actor.userId })
				.onConflictDoUpdate({
					target: orgSignInPolicy.org_id,
					set: {
						group_source: input.groupSource,
						group_claim: input.groupClaim,
						updated_by: actor.userId,
						updated_at: new Date(),
					},
				});

			let samlProvidersUpdated = 0;
			if (input.groupSource === "sso_claim") {
				const providers = await db
					.select({ id: ssoProvider.id, samlConfig: ssoProvider.samlConfig })
					.from(ssoProvider)
					.where(eq(ssoProvider.organizationId, actor.orgId));
				for (const provider of providers) {
					if (provider.samlConfig === null) continue;
					const next = samlConfigWithGroupClaim(provider.samlConfig, input.groupClaim);
					if (next === null) continue;
					await db
						.update(ssoProvider)
						.set({ samlConfig: next })
						.where(and(eq(ssoProvider.id, provider.id), eq(ssoProvider.organizationId, actor.orgId)));
					samlProvidersUpdated += 1;
				}
			}
			recordActivity(actor, "edit", { type: "org_sign_in_policy", id: actor.orgId });
			const reconciled = await reconcileMembers(port, actor.orgId, await activeMemberIds(actor.orgId));
			return { updated: true as const, samlProvidersUpdated, reconciled };
		},
	})(raw);
}

/** Re-applies the org's group mappings to every active member now, as the daily sweep does. */
export async function reconcileGroupMappingsNow(): Promise<ActionResult<{ reconciled: ReconcileSummary }>> {
	return defineAction({
		input: z.object({}),
		run: async () => {
			const { actor, port } = await requireGroupMappingAdmin();
			return { reconciled: await reconcileMembers(port, actor.orgId, await activeMemberIds(actor.orgId)) };
		},
	})({});
}
