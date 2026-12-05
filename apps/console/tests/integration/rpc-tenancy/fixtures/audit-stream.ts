// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The tenancy fixtures of the router's `auditStream.*` procedures. One file per router namespace, so a
// lane adding a read edits only its own feature's file (#8859); ../registry.ts composes them, and
// rpc-tenancy.shared.ts runs every fixture through both entry points in both editions.

import { type TenancyFeature } from "../kit";

/** The `auditStream.*` procedures' fixtures. */
export const feature: TenancyFeature = {
	namespace: "auditStream",
	fixtures: {
		// EDN-E8: audit-log streaming. The bootstrap names no org and no row — the entitlement, U's manage
		// decision and the instance's delivery settings, identical at both addresses for a viewer on the
		// same plan; the destination list asks `member:manage_members`, which U does not hold.
		"auditStream.bootstrap": {
			kind: "not-org-scoped",
			reason: "U is a viewer in both orgs on the same plan; the rest is instance configuration",
			input: undefined,
		},
		"auditStream.destinations": {
			kind: "gated",
			reason: "member:manage_members, which U (a viewer in both orgs) does not hold",
			input: undefined,
			enterprise: { x: "FORBIDDEN", y: "FORBIDDEN" },
		},
	},
};
