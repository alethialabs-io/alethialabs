// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// GET /api/cli/proposals?project=PROJECT — `alethia proposal show` (#8730).
//
// The proposal a repository scan left open on a project: still scanning, failed, or its changes with
// their evidence, cost and decisions. The body is the proposal server's `readProjectProposal`
// (lib/proposals/server.ts), the same read the board's overlay makes, run as the CLI's actor — so it
// never scans and never calls a model. A project with no open proposal answers `state: "none"`.
// Gated on project `view`.

import { NextResponse } from "next/server";
import { runWithActor } from "@/lib/authz/actor-context";
import { authorizeCli } from "@/lib/authz/guard";
import { resolveCliProjectAuthorized } from "@/lib/cli/project-access";
import { cliJson } from "@/lib/cli/respond";
import { readProjectProposal } from "@/lib/proposals/server";
import { proposalSummary } from "@/lib/proposals/wire";
import { cliProposalResponse } from "@/lib/validations/cli-contract";

/** The proposal open on the project named by `?project=`. */
export async function GET(req: Request) {
	const auth = await authorizeCli(req, "view", { type: "project" });
	if ("error" in auth) return auth.error;
	const { actor } = auth;
	const ref = new URL(req.url).searchParams.get("project") ?? "";
	if (ref === "") {
		return NextResponse.json({ error: "Name the project with ?project=", code: "invalid_input" }, { status: 400 });
	}
	try {
		const project = await resolveCliProjectAuthorized(actor, ref, "view");
		if (!project) return NextResponse.json({ error: "Project not found", code: "not_found" }, { status: 404 });
		const view = await runWithActor(actor, () => readProjectProposal(project.id));
		return cliJson(cliProposalResponse, { project_id: project.id, ...proposalSummary(view) });
	} catch (err: unknown) {
		const message = err instanceof Error ? err.message : "Internal Server Error";
		return NextResponse.json({ error: message }, { status: 500 });
	}
}
