// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The access-change family of `audit_stream`: what approving an agent's request for audit-stream destinations (EDN-E8, #6897) runs.
//
// Null on purpose (EDN-P1, #8737): the console write path for this setting has not merged, so a
// request for it is refused `approval_unavailable` rather than recorded. EDN-P-audit-stream (#8660) replaces the null with
// `defineAccessChangeFamily({ feature: "audit_stream", input, apply })` (../family.ts) over the
// setting's own zod schema and its `…As(actor, input)` write, and edits no other file here.

import type { AccessChangeFamily } from "../family";

/** The registered family, or null while the setting's console write path does not exist. */
export const AUDIT_STREAM_FAMILY: AccessChangeFamily | null = null;
