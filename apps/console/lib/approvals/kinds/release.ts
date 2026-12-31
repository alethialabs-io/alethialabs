// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The `release` approval kind: an agent's environment release (#6927). It runs no job and is not
// requested through requestApproval, so it declares no plan check and no typed confirmation.
// Registered by the beta seams change (#10663).

import type { ApprovalKind } from "./kind";

/** An environment release. */
export const RELEASE_KIND: ApprovalKind = { name: "release" };
