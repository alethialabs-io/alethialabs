// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The `restart` approval kind: a restart of a deployed service. A stub: the beta seams change (#10663) registered it so
// DEPLOY-ACTIONS owns this file alone. It is not an approval operation yet (lib/approvals/types.ts), so no
// approval is recorded with this name and nothing asks it; its lane fills it in.

import type { ApprovalKind } from "./kind";

/** A restart of a deployed service. Declares nothing yet. */
export const RESTART_KIND: ApprovalKind = { name: "restart" };
