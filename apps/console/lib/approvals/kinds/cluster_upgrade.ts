// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The `cluster_upgrade` approval kind: a cluster version upgrade. A stub: the beta seams change (#10663) registered it so
// UPG-PARITY owns this file alone. It is not an approval operation yet (lib/approvals/types.ts), so no
// approval is recorded with this name and nothing asks it; its lane fills it in.

import type { ApprovalKind } from "./kind";

/** A cluster version upgrade. Declares nothing yet. */
export const CLUSTER_UPGRADE_KIND: ApprovalKind = { name: "cluster_upgrade" };
