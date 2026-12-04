// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The words the access change rows and sheet use (EDN-P1, #8737), beside the plan approvals' own
// (approval-vocabulary.ts). Pure: no React, no server imports.

import type { StatusTier } from "@repo/ui/status-badge";
import type { AccessChangeRequestStatus } from "@/lib/approvals/access-change/vocabulary";
import type { AccessChangeJson } from "@/lib/db/schema/access-change";

/** Each status's label and its explicit `StatusBadge` tier, in the plan approvals' words. */
export const ACCESS_CHANGE_STATUS: Record<AccessChangeRequestStatus, { label: string; tier: StatusTier }> = {
	pending: { label: "Waiting", tier: "pending" },
	approved: { label: "Approved", tier: "active" },
	applied: { label: "Applied", tier: "active" },
	failed: { label: "Not applied", tier: "failed" },
	rejected: { label: "Denied", tier: "failed" },
	expired: { label: "Expired", tier: "disabled" },
};

/** One line of a change as the sheet lists it: the field's path and its value as text. */
export interface ChangeLine {
	path: string;
	value: string;
}

/**
 * `change` flattened to one line per value (`members.0.role` → `admin`), so the approver reads every
 * field the write will receive. An empty object or list is a line of its own, so it is never silently
 * missing from what is shown.
 */
export function changeLines(change: AccessChangeJson, at = ""): ChangeLine[] {
	if (Array.isArray(change)) {
		if (change.length === 0) return [{ path: at || "(value)", value: "(empty list)" }];
		return change.flatMap((item, i) => changeLines(item, at ? `${at}.${i}` : String(i)));
	}
	if (change !== null && typeof change === "object") {
		const entries = Object.entries(change);
		if (entries.length === 0) return [{ path: at || "(value)", value: "(empty)" }];
		return entries.flatMap(([key, child]) => changeLines(child, at ? `${at}.${key}` : key));
	}
	const value = change === null ? "(none)" : typeof change === "string" ? change : String(change);
	return [{ path: at || "(value)", value }];
}
