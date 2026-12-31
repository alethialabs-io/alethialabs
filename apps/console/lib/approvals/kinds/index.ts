// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The approval kinds, registered (beta seams, #10663). Each kind is its own file in this directory: the
// four approval operations, then the stubs the beta lanes fill. Every kind is already listed, so a lane
// edits only its own kind file; a new kind file is the one reason to edit this one.
// tests/lib/approvals/kinds.test.ts fails when an approval operation has no kind here.

import type { ApprovalOperation } from "../types";
import { DELETE_PROJECT_KIND } from "./delete_project";
import { DEPLOY_KIND } from "./deploy";
import { DESTROY_KIND } from "./destroy";
import type { ApprovalKind } from "./kind";
import { RELEASE_KIND } from "./release";
import { RELEASE_RULE_KIND } from "./release_rule";
import { ROLLBACK_EMERGENCY_KIND } from "./rollback_emergency";
import { RESTART_KIND } from "./restart";
import { CLUSTER_UPGRADE_KIND } from "./cluster_upgrade";
import { RESTORE_KIND } from "./restore";
import { RESTORE_SWITCH_KIND } from "./restore_switch";
import { RESTORE_DRILL_KIND } from "./restore_drill";

export type { ApprovalKind, ApprovalPlanFacts } from "./kind";

/** Every registered kind: the approval operations first, then the kinds their lanes have yet to fill. */
export const APPROVAL_KINDS: readonly ApprovalKind[] = [
	DEPLOY_KIND,
	DESTROY_KIND,
	RELEASE_KIND,
	DELETE_PROJECT_KIND,
	RELEASE_RULE_KIND,
	ROLLBACK_EMERGENCY_KIND,
	RESTART_KIND,
	CLUSTER_UPGRADE_KIND,
	RESTORE_KIND,
	RESTORE_SWITCH_KIND,
	RESTORE_DRILL_KIND,
];

/** The kind an approval of `operation` is, or null when none is registered (the test forbids that). */
export function approvalKind(operation: ApprovalOperation): ApprovalKind | null {
	return APPROVAL_KINDS.find((kind) => kind.name === operation) ?? null;
}
