// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { z } from "zod";

// The inputs of the SCIM connection and credential actions (EDN-E7, app/server/actions/scim.ts),
// shared with the console form (E7-UI) and the CLI parity unit, so the three cannot disagree about
// what a credential may be.

/** What a SCIM credential may do (the plugin's scopes). Users and groups, read and write. */
export const SCIM_SCOPES = ["scim.users.read", "scim.users.write", "scim.groups.read", "scim.groups.write"] as const;

/** A credential lives one year unless the admin chooses otherwise (Q15). */
export const SCIM_CREDENTIAL_DEFAULT_DAYS = 365;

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

/** Creating a connection, with its first credential. */
export const createScimConnectionInput = z.object({ expiresInDays, scopes });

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
