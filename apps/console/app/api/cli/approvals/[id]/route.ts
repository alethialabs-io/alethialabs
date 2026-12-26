// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// GET /api/cli/approvals/:id — one approval request as the console's decision sheet reads it: what is
// requested, by whom and through which credential, the digest prefix, the status, the requester's
// note and the decider's reason, and the console path where a person decides it. What `alethia
// approvals get` prints. READ-ONLY: nothing here approves or rejects (see ../route.ts).
//
// The read is `readApprovalDetail` (lib/queries/approvals.ts), the one behind the sheet, under the
// list's visibility: in the caller's org, on a project the caller may view. A request that does not
// exist and one the caller may not see answer the same 404.
//
// `note` and `decision_reason` are UNTRUSTED text a requester or decider typed; a client renders them
// as data.

import { NextResponse } from "next/server";
import { z } from "zod";
import { approvePathForOrg } from "@/lib/approvals/http";
import { authorizeCli } from "@/lib/authz/guard";
import { cliViewableProjectIds } from "@/lib/cli/project-access";
import { withActorScope } from "@/lib/db";
import { readApprovalDetail } from "@/lib/queries/approvals";

/** Answers approval request `id`, or 404 when the caller cannot see it. */
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
	const auth = await authorizeCli(req, "view", { type: "project" });
	if ("error" in auth) return auth.error;
	const { actor } = auth;

	const { id } = await params;
	// An id that is not a UUID names nothing, exactly like another organization's approval.
	if (!z.uuid().safeParse(id).success) {
		return NextResponse.json({ error: "Approval not found", code: "not_found" }, { status: 404 });
	}
	const projectIds = await cliViewableProjectIds(actor);
	const approval = await withActorScope(actor, (tx) => readApprovalDetail(tx, actor.orgId, projectIds, id));
	if (!approval) {
		return NextResponse.json({ error: "Approval not found", code: "not_found" }, { status: 404 });
	}
	return NextResponse.json({ approval, approve_path: await approvePathForOrg(actor.orgId, approval.id) });
}
