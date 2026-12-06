// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The inputs of identity-provider group mapping (EDN-E6): claim groups, mappings, the organization's
// group source and claim, and the link-team preview and confirm. Shared by the server actions
// (app/server/actions/sso-group-mapping.ts), the reads (lib/rpc/procedures/sso-group-mapping.ts) and
// the console forms, so the browser and the server refuse the same input with the same sentence.

import { z } from "zod";
import { IDP_GROUP_SOURCES, IDP_MAPPED_MEMBER_ROLES } from "@/lib/db/schema/enterprise-identity";

/**
 * The user-info keys `@better-auth/sso` computes itself on a SAML sign-in. The group claim is written
 * into a SAML provider's `mapping.extraFields` under its own name, so it may not be one of these.
 */
export const RESERVED_GROUP_CLAIM_NAMES: readonly string[] = ["id", "email", "name", "emailVerified"];

/**
 * A claim group's value: the exact, immutable value the identity provider sends (an Entra object
 * id, say). Never trimmed or case-folded, because it is matched exactly; a value with surrounding
 * spaces is refused rather than silently changed.
 */
export const claimValueSchema = z
	.string()
	.min(1, "Enter the group's value as your identity provider sends it")
	.max(512, "A group value is at most 512 characters")
	.refine((value) => value.trim() === value, "Remove the spaces at the start or end of the value");

/** A claim group's label: for the admin only, never used for matching. */
export const claimGroupLabelSchema = z.string().trim().min(1, "Give the group a name").max(200);

/** A new claim group of one of the organization's SSO providers. */
export const createClaimGroupSchema = z.object({
	ssoProviderId: z.string().uuid(),
	claimValue: claimValueSchema,
	label: claimGroupLabelSchema,
});

/** A claim group's new label (its value cannot change: mappings rely on it). */
export const renameClaimGroupSchema = z.object({
	id: z.string().uuid(),
	label: claimGroupLabelSchema,
});

/** A claim group or a mapping addressed by its id. */
export const groupMappingIdSchema = z.object({ id: z.string().uuid() });

/** The group a mapping reads: a claim group, or a SCIM group by its own id. */
export const mappingSourceSchema = z.discriminatedUnion("kind", [
	z.object({ kind: z.literal("claim"), claimGroupId: z.string().uuid() }),
	z.object({ kind: z.literal("scim"), scimGroupId: z.string().uuid() }),
]);

/** A mapping's source, as parsed. */
export type MappingSource = z.infer<typeof mappingSourceSchema>;

/** A mapping to the member role. Never `owner` (spec §9.1 Q10). */
export const createRoleMappingSchema = z.object({
	source: mappingSourceSchema,
	role: z.enum(IDP_MAPPED_MEMBER_ROLES),
});

/** The link-team preview's input: the team, and the group it would follow. */
export const linkTeamPreviewSchema = z.object({
	teamId: z.string().uuid(),
	source: mappingSourceSchema,
});

/**
 * The link-team confirm: the preview's input, and the people the preview said would be taken off the
 * team. The link is refused when that is no longer who would be (spec Q11).
 */
export const linkTeamSchema = linkTeamPreviewSchema.extend({
	confirmRemovals: z.array(z.string().uuid()).max(10_000),
});

/** The organization's group source and the claim or attribute read when the source is `sso_claim`. */
export const groupMappingSettingsSchema = z.object({
	groupSource: z.enum(IDP_GROUP_SOURCES),
	groupClaim: z
		.string()
		.trim()
		.min(1, "Name the claim or attribute that carries the groups")
		.max(128, "A claim name is at most 128 characters")
		.refine((name) => !RESERVED_GROUP_CLAIM_NAMES.includes(name), "That name is reserved for the user's own details"),
});

/** The source-switch preview's input: the group source a save would switch to (#8651 Q1). */
export const groupSourceSwitchPreviewSchema = z.object({ groupSource: z.enum(IDP_GROUP_SOURCES) });

/**
 * The most claim groups, and the most mappings, an organization can hold (#8651 Q9). Both lists are
 * read whole (a `bounded` list-standard decision, apps/console/list-standard/sso-group-mapping.json),
 * so the bound is enforced on every write that adds a row.
 */
export const GROUP_MAPPING_LIST_CAP = 200;

/** How far back the missing-groups-claim notice looks (#8651 Q6). */
export const GROUP_CLAIM_MISSING_WINDOW_DAYS = 7;

/** The most claim values seen the picker offers, newest first (#8651 Q7). */
export const CLAIM_VALUES_SEEN_CAP = 200;
