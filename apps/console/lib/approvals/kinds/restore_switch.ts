// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The `restore_switch` approval kind: switching an environment over to a restored copy. A stub: the beta seams change (#10663) registered it so
// BAK-RESTORE owns this file alone. It is not an approval operation yet (lib/approvals/types.ts), so no
// approval is recorded with this name and nothing asks it; its lane fills it in.

import type { ApprovalKind } from "./kind";

/** Switching an environment over to a restored copy. Declares nothing yet. */
export const RESTORE_SWITCH_KIND: ApprovalKind = { name: "restore_switch" };
