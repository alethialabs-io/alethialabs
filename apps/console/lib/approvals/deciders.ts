// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import "server-only";

// WHO CAN DECIDE, BY NAME (approvals final design 2026-12-26, §9 item 10; Jobs final design §4, S5).
// When the viewer cannot approve a request — it is theirs under the second-person rule, or they lack
// the verb — the inbox says who can: "Needs deploy access: Dana or Jonas". The Jobs Approval tab asks
// for every waiting request, so it names the deciders, the viewer first, whether or not the viewer is
// one of them. The answer is asked of the PDP itself, the same
// ReBAC check the decision makes (`approvalVerb` on the project, or `manage_members` for an access
// change), once per active member of the org, so it cannot name someone the decision would refuse
// for lack of the permission. The requester is left out when the org's different-approver rule would
// refuse them.
//
// BOUNDED. At most DECIDER_CANDIDATES members are asked (the oldest memberships first); past that the
// answer says "and others" rather than reading the whole org. Names are returned only to a viewer the
// PDP lets `view` members — anyone else gets the count — so this read discloses no name the members
// page would not.
//
// WHEN THE ORG'S POLICY CHANGED (§9 item 10, second half). A rule-blocked request says when the rule
// changed ("since 14:04"). That is read from the audit log, the `update_agent_policy` Activity row
// whose recorded change names that rule — the log is the record of who changed it and when; the policy
// row's own `updated_at` moves for any edit, including the approval window.

import { and, asc, desc, eq, ilike } from "drizzle-orm";
import { getPdp } from "@/lib/authz";
import type { Action } from "@/lib/authz/registry";
import type { Actor, ResourceRef } from "@/lib/authz/types";
import { getServiceDb } from "@/lib/db";
import { authzActivityLog, member, user } from "@/lib/db/schema";
import type { ApproveBlockReason } from "./decidable";

/** How many members are asked at most. */
export const DECIDER_CANDIDATES = 50;

/** How many names a row shows; the rest are a count. */
const NAMES_SHOWN = 3;

/** Who can decide a request: up to three names, and how many more. */
export interface Deciders {
	/**
	 * Names: the viewer first when they can decide (`""` when they have no name on record), then the
	 * others alphabetically. Only the viewer's own when the viewer may not see member names.
	 */
	names: string[];
	/** How many more people can decide than `names` shows. */
	more: number;
	/** The org has more members than were asked, so the count may be low. */
	partial: boolean;
	/**
	 * Which of `names` is the viewer, by index, or null when the viewer is not among them. The viewer,
	 * when they can decide, is always first, so the list leads with "you".
	 */
	viewerAt: number | null;
	/**
	 * The requester, when they hold the access but the org's different-approver rule refuses them:
	 * drawn struck out beside the deciders ("asked for it"). Named only to a viewer who may see member
	 * names, or when the requester is the viewer; otherwise null, as it is when nobody is refused.
	 */
	refused: { name: string; you: boolean } | null;
}

/** One question: who holds `action` on `resource`, leaving out `exclude` (a requester the rule refuses). */
export interface DeciderQuestion {
	key: string;
	action: Action;
	resource: ResourceRef;
	exclude: string | null;
}

/** The candidates: the org's active members, oldest first, at most DECIDER_CANDIDATES (+1 to know there are more). */
async function candidates(orgId: string): Promise<{ people: { id: string; name: string | null }[]; partial: boolean }> {
	const rows = await getServiceDb()
		.select({ id: member.userId, name: user.name })
		.from(member)
		.innerJoin(user, eq(user.id, member.userId))
		.where(and(eq(member.organizationId, orgId), eq(member.status, "active")))
		.orderBy(asc(member.createdAt))
		.limit(DECIDER_CANDIDATES + 1);
	if (rows.length > 0) return { people: rows.slice(0, DECIDER_CANDIDATES), partial: rows.length > DECIDER_CANDIDATES };
	// A personal scope (community) has no member rows: its one person is the org.
	const [self] = await getServiceDb().select({ id: user.id, name: user.name }).from(user).where(eq(user.id, orgId)).limit(1);
	return { people: self ? [self] : [], partial: false };
}

/**
 * Answers each question for `viewer`'s org: who can decide, by name when the viewer may see members.
 * One PDP bulk check per candidate, covering every question at once.
 */
export async function decidersFor(viewer: Actor, questions: readonly DeciderQuestion[]): Promise<Map<string, Deciders>> {
	const out = new Map<string, Deciders>();
	if (questions.length === 0) return out;
	const pdp = getPdp();
	const [{ people, partial }, mayName] = await Promise.all([
		candidates(viewer.orgId),
		pdp.can(viewer, "view", { type: "member" }).then((d) => d.allowed),
	]);
	const allowedBy = new Map<string, { id: string; name: string }[]>(questions.map((q) => [q.key, []]));
	// The requester the rule refuses although the PDP would allow them, per question.
	const refusedBy = new Map<string, { id: string; name: string }>();
	await Promise.all(
		people.map(async (person) => {
			const decisions = await pdp.bulkCheck(
				{ userId: person.id, orgId: viewer.orgId, entitlements: viewer.entitlements },
				questions.map((q) => ({ action: q.action, resource: q.resource })),
			);
			questions.forEach((q, i) => {
				if (!decisions[i]?.allowed) return;
				const who = { id: person.id, name: person.name ?? "" };
				if (person.id === q.exclude) refusedBy.set(q.key, who);
				else allowedBy.get(q.key)?.push(who);
			});
		}),
	);
	for (const q of questions) {
		const allowed = allowedBy.get(q.key) ?? [];
		const shown = shownNames(allowed, viewer.userId, mayName);
		const refused = refusedBy.get(q.key);
		out.set(q.key, {
			names: shown.map((p) => p.name),
			more: allowed.length - shown.length,
			partial,
			viewerAt: shown[0]?.id === viewer.userId ? 0 : null,
			refused:
				refused && (refused.id === viewer.userId || (mayName && refused.name !== ""))
					? { name: refused.name, you: refused.id === viewer.userId }
					: null,
		});
	}
	return out;
}

/**
 * The names a question shows: the viewer first when they can decide, then the others alphabetically,
 * at most NAMES_SHOWN. A viewer who may not see member names is shown only their own (it discloses
 * nobody); everyone else is the count. The viewer is shown even with no name on record (the page says
 * "You"); anyone else without a name is counted, not listed.
 */
function shownNames(
	allowed: readonly { id: string; name: string }[],
	viewerId: string,
	mayName: boolean,
): { id: string; name: string }[] {
	const self = allowed.filter((p) => p.id === viewerId);
	if (!mayName) return self;
	const others = allowed.filter((p) => p.id !== viewerId && p.name !== "").sort((a, b) => a.name.localeCompare(b.name));
	return [...self, ...others].slice(0, NAMES_SHOWN);
}

/** The recorded change each rule block is read from, as `describePolicyPatch` (lib/agents/policy.ts) words it. */
const BLOCK_CHANGE: Partial<Record<ApproveBlockReason, string>> = {
	agent_access_disabled: "%agent access off%",
	agents_not_on_production: "%agents kept off production%",
};

/**
 * When the org's policy changed to the rule that now blocks approving, from the audit log, or null when
 * the log has no such record (the allow-list and the different-approver rule are recorded elsewhere;
 * a policy set before Activity recorded it). Bound to the org; returns a time only.
 */
export async function policyChangedAt(orgId: string, reason: ApproveBlockReason): Promise<string | null> {
	const pattern = BLOCK_CHANGE[reason];
	if (!pattern) return null;
	const [row] = await getServiceDb()
		.select({ ts: authzActivityLog.ts })
		.from(authzActivityLog)
		.where(
			and(
				eq(authzActivityLog.org_id, orgId),
				eq(authzActivityLog.action, "update_agent_policy"),
				eq(authzActivityLog.decision, true),
				ilike(authzActivityLog.reason, pattern),
			),
		)
		.orderBy(desc(authzActivityLog.id))
		.limit(1);
	return row?.ts.toISOString() ?? null;
}
