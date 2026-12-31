// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The `release_rule` approval kind: a change to the release rule of an environment. A stub: the beta seams change (#10663) registered it so
// SHIP-RULE owns this file alone. It is not an approval operation yet (lib/approvals/types.ts), so no
// approval is recorded with this name and nothing asks it; its lane fills it in.

import type { ApprovalKind } from "./kind";

/** A change to the release rule of an environment. Declares nothing yet. */
export const RELEASE_RULE_KIND: ApprovalKind = { name: "release_rule" };
