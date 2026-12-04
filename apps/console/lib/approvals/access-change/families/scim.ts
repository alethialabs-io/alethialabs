// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The access-change family of `scim`: what approving an agent's request for SCIM connections (EDN-E7, #6896) runs.
//
// Null on purpose (EDN-P1, #8737): the console write path for this setting has not merged, so a
// request for it is refused `approval_unavailable` rather than recorded. EDN-P-scim (#8659) replaces the null with
// `defineAccessChangeFamily({ feature: "scim", input, apply })` (../family.ts) over the
// setting's own zod schema and its `…As(actor, input)` write, and edits no other file here.

import type { AccessChangeFamily } from "../family";

/** The registered family, or null while the setting's console write path does not exist. */
export const SCIM_FAMILY: AccessChangeFamily | null = null;
