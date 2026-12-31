// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The `rollback_emergency` approval kind: an emergency rollback of a deployment. A stub: the beta seams change (#10663) registered it so
// DEPLOY-ACTIONS owns this file alone. It is not an approval operation yet (lib/approvals/types.ts), so no
// approval is recorded with this name and nothing asks it; its lane fills it in.

import type { ApprovalKind } from "./kind";

/** An emergency rollback of a deployment. Declares nothing yet. */
export const ROLLBACK_EMERGENCY_KIND: ApprovalKind = { name: "rollback_emergency" };
