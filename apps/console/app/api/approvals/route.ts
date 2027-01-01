// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// POST /api/approvals — request a person's approval to deploy or destroy a reviewed plan (agent
// surface §4.3). For a CLI bearer: a device login or a service token. It never queues a job; it
// answers the pending approval and the console path where a person decides it. The caller then
// presents the approval's id as `approval_id` to `POST /api/jobs`.

import { NextResponse } from "next/server";
import { approvalErrorResponse, approvePathForOrg, cliApprovalActor } from "@/lib/approvals/http";
import { viewOf } from "@/lib/approvals/read";
import { requestApproval } from "@/lib/approvals/request";
import { authorizeCli } from "@/lib/authz/guard";
import { withApprovalRecord } from "@/lib/approvals/events";
import { requestApprovalBody } from "@/lib/validations/cli-request-bodies";

/** Records (or returns the live) approval request for the calling CLI credential. */
export async function POST(req: Request) {
	// The verb the request unlocks is checked on the plan's project inside requestApproval.
	const auth = await authorizeCli(req, "view", { type: "project" });
	if ("error" in auth) return auth.error;
	const actor = cliApprovalActor(auth);

	const parsed = requestApprovalBody.safeParse(await req.json().catch(() => null));
	if (!parsed.success) {
		return NextResponse.json(
			{ error: "Send plan_job_id (a UUID), operation (deploy or destroy) and an optional reason." },
			{ status: 400 },
		);
	}
	try {
		// The approval's Activity row is written once this transaction commits (#10688).
		const view = await withApprovalRecord(actor, async (tx, outbox) => {
			const approval = await requestApproval(
				tx,
				actor,
				{
					planJobId: parsed.data.plan_job_id,
					operation: parsed.data.operation,
					reason: parsed.data.reason,
				},
				outbox,
			);
			return viewOf(tx, approval);
		});
		return NextResponse.json({ approval: view, approve_path: await approvePathForOrg(actor.orgId, view.id) }, { status: 201 });
	} catch (err) {
		const refused = approvalErrorResponse(err);
		if (refused) return refused;
		throw err;
	}
}
