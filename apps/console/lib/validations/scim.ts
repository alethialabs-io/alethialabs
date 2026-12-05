// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { z } from "zod";
import { SCIM_AUTH_MODES, SCIM_CONNECTION_NAME_MAX } from "@/lib/db/schema/enterprise-identity";

// The inputs of the SCIM connection and credential actions (EDN-E7, app/server/actions/scim.ts),
// shared with the console form (E7-UI) and the CLI parity unit, so the three cannot disagree about
// what a credential may be.

/** What a SCIM credential may do (the plugin's scopes). Users and groups, read and write. */
export const SCIM_SCOPES = ["scim.users.read", "scim.users.write", "scim.groups.read", "scim.groups.write"] as const;

/** A credential lives one year unless the admin chooses otherwise (Q15). */
export const SCIM_CREDENTIAL_DEFAULT_DAYS = 365;

/** The most connections the SCIM read answers: an org has one per identity provider (a bounded list). */
export const SCIM_CONNECTION_CAP = 50;

/**
 * The most credentials the SCIM read answers per connection: every live one (at most two), then the
 * newest of the rest — the revoked and expired record — up to this many in all (a bounded list, Q4).
 */
export const SCIM_CREDENTIAL_CAP = 20;

/** The most events one connection's events read answers, newest first (a bounded list, #8652 Q4). */
export const SCIM_EVENT_CAP = 100;

/** The longest a credential may live, and the shortest. */
export const SCIM_CREDENTIAL_MAX_DAYS = 365;
const SCIM_CREDENTIAL_MIN_DAYS = 1;

/** How long a new credential lives, in days; defaults to a year. */
const expiresInDays = z
	.number()
	.int()
	.min(SCIM_CREDENTIAL_MIN_DAYS, "A credential must live at least a day")
	.max(SCIM_CREDENTIAL_MAX_DAYS, "A credential can live at most a year")
	.default(SCIM_CREDENTIAL_DEFAULT_DAYS);

/** The scopes a new credential carries; defaults to all four, which an identity provider needs. */
const scopes = z
	.array(z.enum(SCIM_SCOPES))
	.min(1, "Choose at least one scope")
	.refine((list) => new Set(list).size === list.length, "Each scope once")
	.default([...SCIM_SCOPES]);

/** A managed connection's public id, as the plugin mints it. */
const connectionId = z.string().regex(/^ba_scim_connection_[A-Za-z0-9_-]{1,200}$/, "Not a SCIM connection id");

/** A managed credential's public id, as the plugin mints it. */
const credentialId = z.string().regex(/^ba_scim_credential_[A-Za-z0-9_-]{1,200}$/, "Not a SCIM credential id");

/** What the admin calls the identity provider; shown in the list, in Activity and in Disconnect's confirm. */
const name = z
	.string()
	.trim()
	.min(1, "Give the connection a name, such as Okta")
	.max(SCIM_CONNECTION_NAME_MAX, `Keep the name to ${SCIM_CONNECTION_NAME_MAX} characters`);

/** How the identity provider authenticates; one per connection (#8652 Q1). Defaults to a bearer token. */
const authMode = z.enum(SCIM_AUTH_MODES).default("bearer");

/** Creating a connection, with its name, its mode and its first credential. */
export const createScimConnectionInput = z.object({ name, authMode, expiresInDays, scopes });

/** Issuing another credential for a connection (rotation: at most two are live). */
export const issueScimCredentialInput = z.object({ connectionId, expiresInDays, scopes });

/** Revoking one credential of a connection. */
export const revokeScimCredentialInput = z.object({ connectionId, credentialId });

/** Disconnecting (decommissioning) a connection. */
export const decommissionScimConnectionInput = z.object({ connectionId });

export type CreateScimConnectionInput = z.input<typeof createScimConnectionInput>;
export type IssueScimCredentialInput = z.input<typeof issueScimCredentialInput>;
export type RevokeScimCredentialInput = z.input<typeof revokeScimCredentialInput>;
export type DecommissionScimConnectionInput = z.input<typeof decommissionScimConnectionInput>;

// ── the sentences the console, the actions and the CLI share (#8652) ─────────────────────────────

/** The refusal an organization without SCIM is given (also the disabled reason of Set up and Issue). */
export const SCIM_UPSELL = "SCIM provisioning requires an Enterprise plan.";

/** The refusal an instance that does not serve SCIM gives. */
export const SCIM_UNAVAILABLE = "SCIM provisioning is not set up on this Alethia instance.";

/** Why a member cannot set up, issue, revoke or disconnect. */
export const SCIM_ADMINS_ONLY = "Only owners and admins can manage SCIM.";

/** Why a connection with two live credentials cannot be given a third (the disabled reason). */
export const SCIM_TWO_LIVE_REASON = "Two credentials are live. Revoke one before you issue another.";

/**
 * The refusal of a third live credential (the plugin's 409, which can only be a race once the button
 * is disabled at two): `label` is the connection's name, or "This connection".
 */
export function scimTwoLiveRefusal(label: string): string {
	return `${label} already has two live credentials. Revoke one, then issue the new one. Nothing was issued.`;
}
