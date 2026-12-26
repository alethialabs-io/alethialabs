// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import "server-only";

// WHO CAN DECIDE A WAITING REQUEST (Jobs S5). The Jobs page's Approval tab names the people a request
// is waiting on, so the person reading it knows whom to ask. It is the same question `decideApproval`
// asks of the one person who clicks: the operation's verb on the project (`approvalVerb`), from a
// console session; then the organization's agent policy, the enterprise allow-list, and the
// enterprise different-approver rule (`readApproveBlock`, lib/approvals/decidable.ts).
//
// The PDP has no "list the users who may X" read, so this asks it once per active member, up to
// DECIDER_SCAN_MAX of them in join order, and says when it stopped (`cut`). It is READ-ONLY and names
// only members, which every member can already list (members.list). Deciding stays in Approvals.

import { and, asc, eq } from "drizzle-orm";
import { getPdp } from "@/lib/authz";
import type { Actor } from "@/lib/authz/types";
import { getServiceDb } from "@/lib/db";
import { member, user } from "@/lib/db/schema";
import type { ApplyApproval } from "@/lib/db/schema/agent-surface";
import type { Executor } from "./binding";
import { readApproveBlock, type ApprovalForBlock, type ApproveBlock } from "./decidable";
import { approvalVerb } from "./policy";

/** The most members checked; an organization larger than this is cut and says so. */
export const DECIDER_SCAN_MAX = 50;

/** One person who may decide the request. */
export interface ApprovalDecider {
	user_id: string;
	/** Their name; null for an account that never set one. */
	name: string | null;
	/** The person reading. */
	you: boolean;
	/** They asked for it, and the organization requires a different approver: they cannot decide it. */
	asked: boolean;
}

/** Who can decide a waiting request. */
export interface ApprovalDeciders {
	people: ApprovalDecider[];
	/** More members than were checked; the list may be missing someone. */
	cut: boolean;
	/** Why nobody can approve it whoever decides (the agent policy, the allow-list), or null. */
	nobody: string | null;
}

/** The approval fields this reads. */
export type ApprovalForDeciders = ApprovalForBlock & Pick<ApplyApproval, "project_id" | "environment_id" | "plan_job_id">;

/**
 * Who can decide `approval`, for `actor`. `viewerBlock` is the reader's own `readApproveBlock`
 * answer, already computed by the decision sheet: a refusal other than the different-approver rule
 * holds for every decider, so the list then names nobody and says why.
 */
export async function readApprovalDeciders(
	db: Executor,
	actor: Actor,
	approval: ApprovalForDeciders,
	viewerBlock: ApproveBlock | null,
): Promise<ApprovalDeciders> {
	if (viewerBlock && viewerBlock.reason !== "self_approval") return { people: [], cut: false, nobody: viewerBlock.message };
	if (!approval.project_id) return { people: [], cut: false, nobody: null };
	const projectId = approval.project_id;

	const rows = await getServiceDb()
		.select({ user_id: user.id, name: user.name })
		.from(member)
		.innerJoin(user, eq(member.userId, user.id))
		.where(and(eq(member.organizationId, actor.orgId), eq(member.status, "active")))
		.orderBy(asc(member.createdAt), asc(member.id))
		.limit(DECIDER_SCAN_MAX + 1);
	const cut = rows.length > DECIDER_SCAN_MAX;
	// The personal scope has no member rows: its one person is its owner.
	const candidates = rows.length > 0 ? rows.slice(0, DECIDER_SCAN_MAX) : await ownerOnly(actor.userId);

	const verb = approvalVerb(approval.operation);
	const pdp = getPdp();
	const allowed = await Promise.all(
		candidates.map((c) =>
			pdp
				.can({ userId: c.user_id, orgId: actor.orgId, entitlements: actor.entitlements }, verb, { type: "project", id: projectId })
				.then((d) => d.allowed),
		),
	);
	const requesterBlocked =
		(await readApproveBlock(db, approval, approval.requester_user_id))?.reason === "self_approval";

	const people = candidates
		.filter((_, i) => allowed[i])
		.map((c) => ({
			user_id: c.user_id,
			name: c.name,
			you: c.user_id === actor.userId,
			asked: requesterBlocked && c.user_id === approval.requester_user_id,
		}))
		// The people who can act first; the requester who cannot, last.
		.sort((a, b) => Number(a.asked) - Number(b.asked));
	return { people, cut, nobody: null };
}

/** The personal scope's one person. */
async function ownerOnly(userId: string): Promise<Array<{ user_id: string; name: string | null }>> {
	return getServiceDb().select({ user_id: user.id, name: user.name }).from(user).where(eq(user.id, userId)).limit(1);
}
