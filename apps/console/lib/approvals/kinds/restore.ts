// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The `restore` approval kind: a restore from a backup. A stub: the beta seams change (#10663) registered it so
// BAK-RESTORE owns this file alone. It is not an approval operation yet (lib/approvals/types.ts), so no
// approval is recorded with this name and nothing asks it; its lane fills it in.

import type { ApprovalKind } from "./kind";

/** A restore from a backup. Declares nothing yet. */
export const RESTORE_KIND: ApprovalKind = { name: "restore" };
