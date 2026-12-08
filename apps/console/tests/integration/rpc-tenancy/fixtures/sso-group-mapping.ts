// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The tenancy fixtures of the router's `ssoGroupMapping.*` procedures. One file per router namespace, so a
// lane adding a read edits only its own feature's file (#8859); ../registry.ts composes them, and
// rpc-tenancy.shared.ts runs every fixture through both entry points in both editions.

import { randomUUID } from "node:crypto";
import { inArray } from "drizzle-orm";
import { authzActivityLog, idpClaimGroup, idpGroupMapping, scimGroup } from "@/lib/db/schema";
import { type Org, type TenancyFeature, hasItem, listHas, numberField } from "../kit";

/**
 * The ids the link-team preview fixture names. Fixed for the suite so every call carries the same
 * input; U is refused before either is looked up (enterprise), so neither needs to exist.
 */
const LINK_PREVIEW_TEAM = randomUUID();
const LINK_PREVIEW_GROUP = randomUUID();

/**
 * EDN-E6-UI's missing-groups-claim marker: how many sign-ins without the claim each org records. The
 * read answers a count and a time, never an id, so the two orgs get different counts and the count
 * IS the marker — a read that summed both orgs would match neither.
 */
const CLAIM_MISSING: Record<Org, number> = { x: 2, y: 3 };

/** EDN-E6's markers, written by `seed` below: each org's claim group, its role mapping, and a SCIM group. */
const marks: Record<Org, { claimGroup: string; mapping: string; scimGroup: string }> = {
	x: { claimGroup: "", mapping: "", scimGroup: "" },
	y: { claimGroup: "", mapping: "", scimGroup: "" },
};

/** The `ssoGroupMapping.*` procedures' fixtures. */
export const feature: TenancyFeature = {
	namespace: "ssoGroupMapping",
	fixtures: {
		// EDN-E6: identity-provider group mapping. The bootstrap lists the org's SSO providers; the three
		// lists are the org's claim groups, mappings and SCIM groups (W's, seeded per org). The link-team
		// preview asks `member:manage_members`, which U does not hold.
		"ssoGroupMapping.bootstrap": {
			kind: "org-scoped",
			input: undefined,
			markers: (out, s) => ({ x: hasItem(out, "providers", s.ssoX), y: hasItem(out, "providers", s.ssoY) }),
		},
		"ssoGroupMapping.claimGroups": {
			kind: "org-scoped",
			input: undefined,
			markers: (out) => ({ x: listHas(out, marks.x.claimGroup), y: listHas(out, marks.y.claimGroup) }),
		},
		"ssoGroupMapping.mappings": {
			kind: "org-scoped",
			input: undefined,
			markers: (out) => ({ x: listHas(out, marks.x.mapping), y: listHas(out, marks.y.mapping) }),
		},
		"ssoGroupMapping.scimGroups": {
			kind: "org-scoped",
			input: undefined,
			markers: (out) => ({ x: listHas(out, marks.x.scimGroup), y: listHas(out, marks.y.scimGroup) }),
		},
		"ssoGroupMapping.linkTeamPreview": {
			kind: "gated",
			reason: "member:manage_members, which U (a viewer in both orgs) does not hold",
			input: { teamId: LINK_PREVIEW_TEAM, source: { kind: "claim", claimGroupId: LINK_PREVIEW_GROUP } },
			enterprise: { x: "FORBIDDEN", y: "FORBIDDEN" },
		},
		// EDN-E6-UI (#8651). The source-switch preview and the claim values seen ask
		// `member:manage_members`, which U does not hold; the missing-claim count is the org's own.
		"ssoGroupMapping.sourceSwitchPreview": {
			kind: "gated",
			reason: "member:manage_members, which U (a viewer in both orgs) does not hold",
			input: { groupSource: "scim" },
			enterprise: { x: "FORBIDDEN", y: "FORBIDDEN" },
		},
		"ssoGroupMapping.claimValuesSeen": {
			kind: "gated",
			reason: "member:manage_members, which U (a viewer in both orgs) does not hold",
			input: undefined,
			enterprise: { x: "FORBIDDEN", y: "FORBIDDEN" },
		},
		"ssoGroupMapping.claimMissing": {
			kind: "org-scoped",
			input: undefined,
			markers: (out) => ({
				x: numberField(out, "count") === CLAIM_MISSING.x,
				y: numberField(out, "count") === CLAIM_MISSING.y,
			}),
		},
	},
	// EDN-E6's markers: a claim group on the org's SSO provider (the shared world's `ssoX` / `ssoY`), a
	// role mapping from it, and a SCIM group in the org's provisioning domain — each W's, in each org.
	async seed({ db, seeded, orgs, users }) {
		for (const org of ["x", "y"] as const) {
			const orgId = orgs[org];
			const providerId = org === "x" ? seeded.ssoX : seeded.ssoY;
			const [g] = await db
				.insert(idpClaimGroup)
				.values({ org_id: orgId, sso_provider_id: providerId, claim_value: `it-edn-e6-${org}`, label: `It EDN-E6 ${org}`, created_by: users.w })
				.returning({ id: idpClaimGroup.id });
			const [m] = await db
				.insert(idpGroupMapping)
				.values({ org_id: orgId, claim_group_id: g.id, member_role: "member", created_by: users.w })
				.returning({ id: idpGroupMapping.id });
			const now = new Date();
			const [sg] = await db
				.insert(scimGroup)
				.values({
					connectionId: `it-edn-e6-${org}-${orgId}`,
					provisioningDomainId: orgId,
					displayName: `it-edn-e6-scim-${org}`,
					displayNameKey: `it-edn-e6-${orgId}`,
					orderKey: `it-edn-e6-${orgId}`,
					createdAt: now,
					updatedAt: now,
				})
				.returning({ id: scimGroup.id });
			marks[org] = { claimGroup: g.id, mapping: m.id, scimGroup: sg.id };
			for (let i = 0; i < CLAIM_MISSING[org]; i++) {
				await db.insert(authzActivityLog).values({
					org_id: orgId,
					actor_id: users.w,
					action: "sso_group_claim_missing",
					resource_type: "sso_provider",
					resource_id: providerId,
					decision: false,
				});
			}
		}
	},
	// A mapping restricts its claim group's (and its team's) deletion, so it goes here — feature cleanups
	// run before the shared one removes teams and SSO providers, and claim groups cascade with their
	// provider there. A SCIM group names its org only by text.
	async cleanup({ db, orgs }) {
		await db.delete(idpGroupMapping).where(inArray(idpGroupMapping.org_id, [orgs.x, orgs.y]));
		await db.delete(scimGroup).where(inArray(scimGroup.provisioningDomainId, [orgs.x, orgs.y]));
	},
};
