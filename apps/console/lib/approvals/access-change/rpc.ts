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
import { mayDecideAccessChanges, mayViewAccessChanges } from "./decide";
import { type AccessChangeItem, listPendingAccessChanges, readAccessChangeItem } from "./read";

/** The decision sheet's answer: the request, and whether the viewer may decide it. */
export interface AccessChangeSheet {
	request: AccessChangeItem;
	/** The viewer is a person at the console who holds the access settings' bar. */
	canDecide: boolean;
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
	const request = await withActorScope(actor, (tx) => readAccessChangeItem(tx, actor.orgId, id));
	if (!request) return null;
	return { request, canDecide: await mayDecideAccessChanges(actor) };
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
