// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// POST /api/cli/proposals/decisions — `alethia proposal accept` and `alethia proposal reject` (#8730).
//
// Decides changes of the proposal open on a project, at the revision the caller read, all or none,
// through the proposal server's one decision path (lib/proposals/server.ts → `decideOnRow`) that the
// board decides through too: the same permission (`edit` on the project), the same revision check,
// the same lock, the same refusal codes. A CLI has no draft, so the accepted and edited changes are
// STAGED in the project's environment in the same transaction (founder ruling 2026-12-04): nothing is
// applied. In a git-managed project the staged rows become a pull request with
// `alethia changes open-pr`.
//
// A person's CLI session decides directly. A request `alethia mcp` made for an agent carries the agent
// mark (lib/agents/cli-agent.ts): it is refused before this route while the organization's agent
// access is off, and the decision records that it was made on behalf of an agent.
//
// A refusal is `{ error, code, hint, key }`: 404 for `not_found` and `unknown_environment`, 400 for
// `unknown_change` and `invalid_payload`, 409 for the proposal's state (`not_ready`,
// `stale_revision`, `base_moved`, `not_placed`).

import { NextResponse } from "next/server";
import { readCliAgentMark } from "@/lib/agents/cli-agent";
import { runWithActor } from "@/lib/authz/actor-context";
import { authorizeCli } from "@/lib/authz/guard";
import { ForbiddenError } from "@/lib/authz/types";
import { resolveCliProjectAuthorized } from "@/lib/cli/project-access";
import { resolveCliEnvironment } from "@/lib/cli/resolve-project";
import { cliJson } from "@/lib/cli/respond";
import { decideAndStageProposalChanges, readProjectProposal } from "@/lib/proposals/server";
import { proposalRefusalText } from "@/lib/proposals/stage";
import { changeSummary } from "@/lib/proposals/wire";
import { cliProposalDecisionRequest, cliProposalDecisionResponse } from "@/lib/validations/cli-contract";
import { withCliIdempotency } from "@/lib/cli/idempotency";

/** Decides changes of the proposal open on a project, and stages the accepted ones. */
async function handlePost(req: Request) {
	const auth = await authorizeCli(req, "edit", { type: "project" });
	if ("error" in auth) return auth.error;
	// The agent mark only narrows: it adds the agent refusals and is recorded on the decision.
	const actor = readCliAgentMark(req.headers) ? { ...auth.actor, onBehalfOfAgent: true } : auth.actor;

	const parsed = cliProposalDecisionRequest.safeParse(await req.json().catch(() => null));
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
		let environmentId: string | null = null;
		if (body.environment !== undefined) {
			const env = await resolveCliEnvironment(project.id, body.environment);
			if (!env) {
				const text = proposalRefusalText("unknown_environment");
				return NextResponse.json(
					{ error: text.message, code: "unknown_environment", hint: text.next, key: null },
					{ status: 404 },
				);
			}
			environmentId = env.id;
		}

		const result = await runWithActor(actor, async () => {
			const open = await readProjectProposal(project.id);
			if (!open) return { ok: false as const, reason: "not_found" as const };
			return decideAndStageProposalChanges(
				{ proposal_id: open.proposal_id, revision: body.revision, decisions: body.decisions },
				{ environmentId },
			);
		});

		if (!result.ok) {
			const text = proposalRefusalText(result.reason);
			const refusal = { error: text.message, code: result.reason, hint: text.next, key: result.key ?? null };
			switch (result.reason) {
				case "not_found":
				case "unknown_environment":
					return NextResponse.json(refusal, { status: 404 });
				case "unknown_change":
				case "invalid_payload":
				case "unusable_identity":
					return NextResponse.json(refusal, { status: 400 });
				default:
					return NextResponse.json(refusal, { status: 409 });
			}
		}
		return cliJson(cliProposalDecisionResponse, {
			project_id: project.id,
			proposal_id: result.changeset.proposal_id,
			revision: result.changeset.revision,
			environment_id: result.staging.environment_id,
			staged: result.staging.staged,
			unstaged: result.staging.unstaged,
			changes: result.changeset.changes.map(changeSummary),
		});
	} catch (err: unknown) {
		if (err instanceof ForbiddenError) {
			return NextResponse.json({ error: "You may not decide on this proposal.", code: "forbidden" }, { status: 403 });
		}
		const message = err instanceof Error ? err.message : "Internal Server Error";
		return NextResponse.json({ error: message }, { status: 500 });
	}
}

// Exported through withCliIdempotency, so an `Idempotency-Key` on these requests is honoured
// (lib/cli/idempotency.ts).
export const POST = withCliIdempotency(handlePost);
