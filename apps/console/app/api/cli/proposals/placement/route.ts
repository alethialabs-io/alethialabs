// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// POST /api/cli/proposals/placement — `alethia proposal place` (#8730).
//
// Places the proposal open on a project on another cloud account and region: the changes are priced
// again for that account, decisions carry over by key, and nothing is scanned again and no model is
// called. The body is the proposal server's `placeProposal` (lib/proposals/server.ts), the call the
// board's placement picker makes, with its permission (`edit` on the project) and its refusals. The
// account must be one of the caller's verified cloud accounts on a cloud this deployment offers.
//
// A refusal is `{ error, code, hint }`: 404 for `not_found`, 400 for `unusable_identity`, 409 for the
// proposal's state (`not_ready`, `stale_revision`).

import { NextResponse } from "next/server";
import { readCliAgentMark } from "@/lib/agents/cli-agent";
import { runWithActor } from "@/lib/authz/actor-context";
import { authorizeCli } from "@/lib/authz/guard";
import { ForbiddenError } from "@/lib/authz/types";
import { resolveCliProjectAuthorized } from "@/lib/cli/project-access";
import { cliJson } from "@/lib/cli/respond";
import { placeProposal, readProjectProposal } from "@/lib/proposals/server";
import { proposalRefusalText } from "@/lib/proposals/stage";
import { proposalSummary } from "@/lib/proposals/wire";
import { cliProposalPlacementRequest, cliProposalResponse } from "@/lib/validations/cli-contract";
import { withCliIdempotency } from "@/lib/cli/idempotency";

/** Places the proposal open on a project on another cloud account and region. */
async function handlePost(req: Request) {
	const auth = await authorizeCli(req, "edit", { type: "project" });
	if ("error" in auth) return auth.error;
	const actor = readCliAgentMark(req.headers) ? { ...auth.actor, onBehalfOfAgent: true } : auth.actor;

	const parsed = cliProposalPlacementRequest.safeParse(await req.json().catch(() => null));
	if (!parsed.success) {
		const first = parsed.error.issues[0];
		const where = first?.path.join(".") || "body";
		return NextResponse.json(
			{ error: `Invalid request at ${where}: ${first?.message ?? "invalid"}`, code: "invalid_input" },
			{ status: 400 },
		);
	}
	const body = parsed.data;

	try {
		const project = await resolveCliProjectAuthorized(actor, body.project, "edit");
		if (!project) return NextResponse.json({ error: "Project not found", code: "not_found" }, { status: 404 });
		const open = await runWithActor(actor, () => readProjectProposal(project.id));
		const result = open
			? await runWithActor(actor, () =>
					placeProposal({
						proposal_id: open.proposal_id,
						revision: body.revision,
						identity_id: body.identity_id,
						region: body.region,
					}),
				)
			: { ok: false as const, reason: "not_found" as const };
		if (!result.ok || !open) {
			const reason = result.ok ? "not_found" : result.reason;
			const text = proposalRefusalText(reason);
			const refusal = { error: text.message, code: reason, hint: text.next };
			if (reason === "not_found") return NextResponse.json(refusal, { status: 404 });
			if (reason === "unusable_identity") return NextResponse.json(refusal, { status: 400 });
			return NextResponse.json(refusal, { status: 409 });
		}
		return cliJson(cliProposalResponse, {
			project_id: project.id,
			...proposalSummary({
				state: "ready",
				proposal_id: result.changeset.proposal_id,
				origin: open.origin,
				changeset: result.changeset,
			}),
		});
	} catch (err: unknown) {
		if (err instanceof ForbiddenError) {
			return NextResponse.json({ error: "You may not place this proposal.", code: "forbidden" }, { status: 403 });
		}
		const message = err instanceof Error ? err.message : "Internal Server Error";
		return NextResponse.json({ error: message }, { status: 500 });
	}
}

// Exported through withCliIdempotency, so an `Idempotency-Key` on these requests is honoured
// (lib/cli/idempotency.ts).
export const POST = withCliIdempotency(handlePost);
