// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The tenancy fixtures of the router's `approvals.*` procedures. One file per router namespace, so a
// lane adding a read edits only its own feature's file (#8859); ../registry.ts composes them, and
// rpc-tenancy.shared.ts runs every fixture through both entry points in both editions.

import { inArray } from "drizzle-orm";
import { accessChangeRequests } from "@/lib/db/schema";
import { type Org, type TenancyFeature, hasRow, isAccessChangeSheet, isApprovalSheet, isApprovalStory, listHas } from "../kit";

/** EDN-P1's markers, written by `seed` below: each org's waiting access change, W-requested. */
const accessChange: Record<Org, string> = { x: "", y: "" };

/** The `approvals.*` procedures' fixtures. */
export const feature: TenancyFeature = {
	namespace: "approvals",
	fixtures: {
		// AGT-L2. The approvals list is the addressed org's approvals on projects the caller may view; the
		// decision sheet's read is addressed by id, and only the addressed org's approval is revealed.
		"approvals.list": {
			kind: "org-scoped",
			input: {},
			markers: (out, s) => ({ x: hasRow(out, s.approvalX), y: hasRow(out, s.approvalY) }),
		},
		// The inbox (approvals final design 2026-12-26): the seeded approvals are decided (rejected), so
		// they are rows of the Decided tab — the addressed org's, never the other's.
		"approvals.inbox": {
			kind: "org-scoped",
			input: { view: "decided" },
			markers: (out, s) => ({ x: hasRow(out, s.approvalX), y: hasRow(out, s.approvalY) }),
		},
		"approvals.get": {
			kind: "by-id",
			input: (s, org) => ({ id: org === "x" ? s.approvalX : s.approvalY }),
			reveals: (out, s, org) => isApprovalSheet(out, org === "x" ? s.approvalX : s.approvalY),
		},
		// The full review's Conversation tab (approvals final design 2026-12-26 §9 item 7): one request's
		// story, by id, with exactly the visibility of `approvals.get`.
		"approvals.events": {
			kind: "by-id",
			input: (s, org) => ({ id: org === "x" ? s.approvalX : s.approvalY }),
			reveals: (out, s, org) => isApprovalStory(out, org === "x" ? s.approvalX : s.approvalY),
		},
		// EDN-P1. The access changes agents asked for: only an org's administrators (`member:manage_members`)
		// see them, so U reads them as an owner of both orgs (`ownerOfBoth`) — at an address on Y it reads
		// Y's waiting request and not X's, and the sheet's by-id read reveals only the addressed org's.
		"approvals.accessChanges.pending": {
			kind: "gated",
			reason: "member:manage_members, which U holds here only as an owner of both orgs (ownerOfBoth)",
			input: undefined,
			ownerOfBoth: true,
			enterprise: { x: "ok", y: "ok" },
			markers: (out) => ({ x: listHas(out, accessChange.x), y: listHas(out, accessChange.y) }),
		},
		"approvals.accessChanges.get": {
			kind: "by-id",
			input: (_s, org) => ({ id: accessChange[org] }),
			reveals: (out, _s, org) => isAccessChangeSheet(out, accessChange[org]),
			ownerOfBoth: true,
		},
	},
	// EDN-P1: one waiting access change per org, asked for by an agent of W.
	async seed({ db, orgs, users }) {
		for (const org of ["x", "y"] as const) {
			const [r] = await db
				.insert(accessChangeRequests)
				.values({
					org_id: orgs[org],
					feature: "sso_policy",
					tool: "request_sso_policy_change",
					summary: `Turn enforced single sign-on on (${org}).`,
					change: { enforced: true },
					change_sha256: (org === "x" ? "a" : "b").repeat(64),
					idempotency_key: `mcp:access:it-edn-p1-${org}`,
					requester_user_id: users.w,
					requester_credential: "agent_oauth",
					expires_at: new Date(Date.now() + 7 * 86_400_000),
				})
				.returning({ id: accessChangeRequests.id });
			accessChange[org] = r.id;
		}
	},
	async cleanup({ db, orgs }) {
		await db.delete(accessChangeRequests).where(inArray(accessChangeRequests.org_id, [orgs.x, orgs.y]));
	},
};
