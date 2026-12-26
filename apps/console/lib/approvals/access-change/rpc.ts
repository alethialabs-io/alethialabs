// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import "server-only";

// THE ACCESS-CHANGE READS (EDN-P1, #8737), mounted on the approvals read router as
// `approvals.accessChanges` (lib/rpc/procedures/approvals.ts). `pending` backs the waiting requests
// shown above the approvals list; `get` backs the access change's decision sheet (`?change=<id>`).
//
// Visibility: a viewer who holds `member:manage_members` in the org the read router resolved for the
// request's address — the access settings' bar. Anyone else reads an empty list, and NOT_FOUND for a
// request, so the surface says nothing about requests they may not see. Every read runs in the
// viewer's tenancy scope (RLS, org-bounded) and names the org.

import { z } from "zod";
import { authorizeQuiet } from "@/lib/authz/guard";
import { withActorScope } from "@/lib/db";
import { query } from "@/lib/rpc/base";
import { readAgentPolicy } from "../context";
import type { ApproveBlock } from "../decidable";
import { type Deciders, decidersFor, policyChangedAt } from "../deciders";
import { enterpriseAgentPolicy } from "../enterprise-policy";
import { sessionFreshUntil } from "../session-freshness";
import { accessChangeApproveBlock, mayDecideAccessChanges, mayViewAccessChanges } from "./decide";
import { type AccessChangeItem, listPendingAccessChanges, readAccessChangeItem } from "./read";

/** The decision sheet's answer: the request, and whether the viewer may decide it. */
export interface AccessChangeSheet {
	request: AccessChangeItem;
	/** The viewer is a person at the console who holds the access settings' bar. */
	canDecide: boolean;
	/** Why Approve is unavailable to the viewer while it waits, or null (the decision re-checks it). */
	approveBlock: ApproveBlock | null;
	/** When the org's policy changed to the rule in `approveBlock`, from the audit log; null when unknown. */
	blockSince: string | null;
	/** Who can decide it, when the viewer cannot approve it. */
	deciders: Deciders | null;
	/** Until when the viewer's sign-in may decide (lib/approvals/session-freshness.ts); null without a console session. */
	sessionFreshUntil: string | null;
}

/** Every waiting access change the viewer may see. */
async function readPending(): Promise<AccessChangeItem[]> {
	const actor = await authorizeQuiet("view", { type: "org" });
	if (!(await mayViewAccessChanges(actor))) return [];
	return withActorScope(actor, (tx) => listPendingAccessChanges(tx, actor.orgId));
}

/** The decision sheet's read of access change `id`, or null when the viewer cannot see it. */
async function readSheet(id: string): Promise<AccessChangeSheet | null> {
	const actor = await authorizeQuiet("view", { type: "org" });
	if (!(await mayViewAccessChanges(actor))) return null;
	const found = await withActorScope(actor, async (tx) => {
		const request = await readAccessChangeItem(tx, actor.orgId, id);
		if (!request) return null;
		const canDecide = await mayDecideAccessChanges(actor);
		if (request.status !== "pending" || !canDecide) return { request, canDecide, approveBlock: null, requesterRefused: false };
		const policy = await readAgentPolicy(tx, actor.orgId);
		const enterprise = await enterpriseAgentPolicy();
		const approveBlock = await accessChangeApproveBlock({ ...request, org_id: actor.orgId }, policy, enterprise, actor.userId);
		const requesterRefused = enterprise
			? (await enterprise.approverRefusal(actor.orgId, policy, request.requester_user_id, request.requester_user_id)) !== null
			: false;
		return { request, canDecide, approveBlock, requesterRefused };
	});
	if (!found) return null;
	const { request, canDecide, approveBlock, requesterRefused } = found;
	const cannotApprove = request.status === "pending" && (!canDecide || approveBlock?.reason === "self_approval");
	const [deciders, blockSince, freshUntil] = await Promise.all([
		cannotApprove
			? decidersFor(actor, [
					{ key: request.id, action: "manage_members", resource: { type: "member" }, exclude: requesterRefused ? request.requester_user_id : null },
				]).then((m) => m.get(request.id) ?? null)
			: Promise.resolve(null),
		approveBlock && approveBlock.reason !== "self_approval" ? policyChangedAt(actor.orgId, approveBlock.reason) : Promise.resolve(null),
		sessionFreshUntil(actor),
	]);
	return { request, canDecide, approveBlock, blockSince, deciders, sessionFreshUntil: freshUntil };
}

/** The access-change reads of the approvals domain. */
export const accessChangesRouter = {
	pending: query.handler(() => readPending()),
	get: query.input(z.object({ id: z.string().uuid() })).handler(async ({ input, errors }) => {
		const sheet = await readSheet(input.id);
		if (!sheet) throw errors.NOT_FOUND({ message: "This access change isn't available to you." });
		return sheet;
	}),
};
