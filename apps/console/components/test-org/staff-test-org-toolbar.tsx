// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Decides, on the server, whether the staff test-organization toolbar (#7985) renders at all: only
// for platform staff (lib/test-org/staff.ts), only on a flagged organization. For everyone else it
// renders nothing and sends nothing to the browser. The allowlist is matched against the session's
// email before any query, so a non-staff session costs no database round trip.
//
// A failure to decide renders nothing: the toolbar is a convenience and must never break the page.

import { testOrgState } from "@/lib/test-org/operations";
import { sessionPlatformStaff } from "@/lib/test-org/staff";
import { log } from "@/lib/observability/log";
import { TestOrgToolbar } from "./test-org-toolbar";

/** The organization's test state when the session is platform staff; null otherwise or on failure. */
async function staffTestOrgState(orgId: string) {
	try {
		const staff = await sessionPlatformStaff();
		return staff ? await testOrgState(orgId) : null;
	} catch (err) {
		log.error("[test-org] staff toolbar could not be decided", { org_id: orgId, err });
		return null;
	}
}

/** The toolbar for `orgId`, or nothing. */
export async function StaffTestOrgToolbar({ orgId }: { orgId: string }) {
	const state = await staffTestOrgState(orgId);
	if (!state) return null;
	return <TestOrgToolbar current={{ plan: state.plan, aiTier: state.aiTier, usage: state.usage }} />;
}
