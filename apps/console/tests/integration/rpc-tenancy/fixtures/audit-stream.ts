// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The tenancy fixtures of the router's `auditStream.*` procedures. One file per router namespace, so a
// lane adding a read edits only its own feature's file (#8859); ../registry.ts composes them, and
// rpc-tenancy.shared.ts runs every fixture through both entry points in both editions.

import { type TenancyFeature } from "../kit";

/** The S3 trust subject a bootstrap answered with, or null when it carries none. */
function s3Subject(out: unknown): string | null {
	if (typeof out !== "object" || out === null || !("s3Trust" in out)) return null;
	const trust: unknown = out.s3Trust;
	if (typeof trust !== "object" || trust === null || !("subject" in trust)) return null;
	return typeof trust.subject === "string" ? trust.subject : null;
}

/** The `auditStream.*` procedures' fixtures. */
export const feature: TenancyFeature = {
	namespace: "auditStream",
	fixtures: {
		// EDN-E8: audit-log streaming. The bootstrap is ORG-SCOPED since #8655 (Q2): besides the
		// entitlement, U's manage decision and the instance's delivery settings, it carries the S3 trust
		// policy's subject, `alethia:audit-stream:org:<addressed org id>` — so the marker is which org's
		// id the subject names. Community serves every org address from U's personal scope, whose id is
		// neither X's nor Y's.
		"auditStream.bootstrap": {
			kind: "org-scoped",
			input: undefined,
			markers: (out, s) => ({
				x: s3Subject(out) === `alethia:audit-stream:org:${s.orgX}`,
				y: s3Subject(out) === `alethia:audit-stream:org:${s.orgY}`,
			}),
		},
		// The destination list asks `member:manage_members`, which U does not hold.
		"auditStream.destinations": {
			kind: "gated",
			reason: "member:manage_members, which U (a viewer in both orgs) does not hold",
			input: undefined,
			enterprise: { x: "FORBIDDEN", y: "FORBIDDEN" },
		},
	},
};
