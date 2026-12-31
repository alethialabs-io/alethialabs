// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The `delete_project` approval kind: an agent's project delete (#8877). Moved unchanged out of
// lib/approvals/decide.ts by the beta seams change (#10663).

import type { ApprovalKind } from "./kind";

/** A project delete: approved only by typing the project's name. */
export const DELETE_PROJECT_KIND: ApprovalKind = {
	name: "delete_project",
	decisionConfirmation: { mismatchMessage: "Type the project's name to approve deleting it." },
};
