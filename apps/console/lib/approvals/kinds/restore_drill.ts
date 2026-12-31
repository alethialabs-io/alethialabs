// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The `restore_drill` approval kind: a restore drill. A stub: the beta seams change (#10663) registered it so
// BAK-DRILL owns this file alone. It is not an approval operation yet (lib/approvals/types.ts), so no
// approval is recorded with this name and nothing asks it; its lane fills it in.

import type { ApprovalKind } from "./kind";

/** A restore drill. Declares nothing yet. */
export const RESTORE_DRILL_KIND: ApprovalKind = { name: "restore_drill" };
