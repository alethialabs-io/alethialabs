// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// GET  /api/cli/projects/:id/release?env=<id|name> — the environment's handover bundle (#6927): its
//      tofu state, the module source, the lock file and a README, as a byte-identical .tar.gz. The
//      digest is in `X-Alethia-Bundle-Sha256`. Needs `project:release`; recorded in Activity.
// POST /api/cli/projects/:id/release — release the environment: Alethia stops managing it and destroys
//      nothing. A person's own CLI login releases directly; an agent's request (a CLI request marked
//      as made for one) and a service token's get `approval_required` with a pending approval, and the
//      same call made again once a person approved it releases (lib/deletion/release-request.ts).
//
// `alethia project env release` calls GET, writes the bundle to disk, then POSTs its digest.
//
// A release a running job holds is refused on either call as `delete_blocked` with the blocker list
// (#8834) — the job is a `wait` blocker in the one list's terms (lib/deletion/list.ts) — so the CLI
// exits 7 and prints the same rows the console dialog shows. Every other refusal stays `conflict`.

import { NextResponse } from "next/server";
import { readCliAgentMark } from "@/lib/agents/cli-agent";
import { approvalErrorResponse, approvePathForOrg, cliApprovalActor } from "@/lib/approvals/http";
import { authorizeCli } from "@/lib/authz/guard";
import { type Actor, ForbiddenError } from "@/lib/authz/types";
import { cliMayActOnProject, resolveCliProjectAuthorized } from "@/lib/cli/project-access";
import { resolveCliEnvironment } from "@/lib/cli/resolve-project";
import { cliJson } from "@/lib/cli/respond";
import { withActorScope } from "@/lib/db";
import { DELETE_BLOCKED_CODE } from "@/lib/deletion/blockers";
import { blockerWire } from "@/lib/deletion/describe";
import { listDeleteBlockers } from "@/lib/deletion/list";
import { ReleaseRefusedError, releaseRef } from "@/lib/deletion/release";
import { downloadHandoverFor, requestRelease } from "@/lib/deletion/release-request";
import { cliReleaseResponse } from "@/lib/validations/cli-contract";
import { releaseEnvironmentBody } from "@/lib/validations/cli-request-bodies";
import { withCliIdempotency } from "@/lib/cli/idempotency";

/** The header the bundle's sha256 rides in. */
const BUNDLE_SHA256_HEADER = "X-Alethia-Bundle-Sha256";
/** The header the `project/environment` reference a release is confirmed with rides in. */
const RELEASE_REF_HEADER = "X-Alethia-Release-Ref";
/** The header the bundle's managed resource count rides in. */
const BUNDLE_RESOURCES_HEADER = "X-Alethia-Bundle-Resources";

/**
 * The environment `envRef` of the already-resolved project `projectId` for `actor`, once
 * `project:release` is allowed there, or the response that refuses it: 403 for a caller without
 * `project:release` (the refusal is recorded), 404 for an environment the project does not have.
 */
async function target(
	actor: Actor,
	projectId: string,
	envRef: string,
): Promise<{ projectId: string; environmentId: string } | { error: NextResponse }> {
	if (!(await cliMayActOnProject(actor, projectId, "release"))) {
		return {
			error: NextResponse.json(
				{
					error: "Releasing an environment needs the Release environments permission (project:release) on this project. Owners hold it by default.",
					code: "forbidden",
				},
				{ status: 403 },
			),
		};
	}
	const env = await resolveCliEnvironment(projectId, envRef);
	if (!env) return { error: NextResponse.json({ error: `Environment "${envRef}" not found` }, { status: 404 }) };
	return { projectId, environmentId: env.id };
}

/** The environment a refusal is about, once the route resolved it. */
type ReleaseTarget = { projectId: string; environmentId: string };

/**
 * The 409 for a release refused while a job holds the environment: `delete_blocked`, the refusal's
 * own sentence, and the environment's blocker list read from `listDeleteBlockers` — never re-derived
 * here. Null when the refusal is not that one, including when the job finished in between, so the
 * caller answers the plain `conflict` it would have.
 */
async function blockedRelease(actor: Actor, err: ReleaseRefusedError, target: ReleaseTarget | null): Promise<NextResponse | null> {
	if (err.code !== "conflict" || !target) return null;
	const blockers = await withActorScope(actor, (tx) => listDeleteBlockers(tx, { kind: "environment", ...target }));
	if (!blockers.some((b) => b.resolve.includes("wait"))) return null;
	return NextResponse.json(
		{ error: err.message, code: DELETE_BLOCKED_CODE, blockers: blockers.map(blockerWire) },
		{ status: 409 },
	);
}

/** The response for a refusal the release path throws, or null for anything else. */
async function refusalResponse(err: unknown, actor: Actor, target: ReleaseTarget | null): Promise<NextResponse | null> {
	const approval = approvalErrorResponse(err);
	if (approval) return approval;
	if (err instanceof ReleaseRefusedError) {
		const blocked = await blockedRelease(actor, err, target);
		if (blocked) return blocked;
		return NextResponse.json({ error: err.message, code: err.code }, { status: 409 });
	}
	if (err instanceof ForbiddenError) {
		return NextResponse.json({ error: "Releasing an environment needs project:release.", code: "forbidden" }, { status: 403 });
	}
	return null;
}

/** Answers the handover bundle of the project's `?env=` environment. */
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
	const auth = await authorizeCli(req, "view", { type: "project" });
	if ("error" in auth) return auth.error;
	const { actor } = auth;
	const { id } = await params;
	const envRef = new URL(req.url).searchParams.get("env")?.trim();
	if (!envRef) {
		return NextResponse.json({ error: "Name the environment to hand over with ?env=." }, { status: 400 });
	}
	let releasing: ReleaseTarget | null = null;
	try {
		// The project in the caller's org that the caller may view, then `project:release` on it.
		const project = await resolveCliProjectAuthorized(actor, id, "view");
		if (!project) return NextResponse.json({ error: "Project not found" }, { status: 404 });
		const resolved = await target(actor, project.id, envRef);
		if ("error" in resolved) return resolved.error;
		releasing = resolved;
		const { subject, handover } = await downloadHandoverFor(actor, resolved.projectId, resolved.environmentId);
		// A plain Response: the body is the archive's bytes, not JSON, so no wire contract applies.
		return new Response(new Uint8Array(handover.bundle.bytes), {
			headers: {
				"Content-Type": "application/gzip",
				"Content-Disposition": `attachment; filename="${handover.fileName}"`,
				[BUNDLE_SHA256_HEADER]: handover.bundle.sha256,
				[BUNDLE_RESOURCES_HEADER]: String(handover.resources),
				// What a person types to confirm the release: `project/environment` by name.
				[RELEASE_REF_HEADER]: releaseRef(subject),
				"Cache-Control": "no-store",
			},
		});
	} catch (err: unknown) {
		const refused = await refusalResponse(err, actor, releasing);
		if (refused) return refused;
		throw err;
	}
}

/** Releases the environment the body names, or records the approval it waits for. */
async function handlePost(req: Request, { params }: { params: Promise<{ id: string }> }) {
	const auth = await authorizeCli(req, "view", { type: "project" });
	if ("error" in auth) return auth.error;
	// A device login is a `cli_session`, a service token itself, and a request `alethia mcp` made for
	// an agent tool call carries the agent mark: the three the release row of the approvals table
	// tells apart (lib/approvals/policy.ts).
	const credentialed = cliApprovalActor(auth);
	const actor: Actor = readCliAgentMark(req.headers) ? { ...credentialed, onBehalfOfAgent: true } : credentialed;
	const { id } = await params;

	const parsed = releaseEnvironmentBody.safeParse(await req.json().catch(() => null));
	if (!parsed.success) {
		return NextResponse.json(
			{
				error:
					'Invalid request body: expected {"env":"…","confirm":"project/environment","reason":"…","bundle_sha256":"<64 hex>"}',
			},
			{ status: 400 },
		);
	}
	const body = parsed.data;
	let releasing: ReleaseTarget | null = null;
	try {
		const project = await resolveCliProjectAuthorized(actor, id, "view");
		if (!project) return NextResponse.json({ error: "Project not found" }, { status: 404 });
		const resolved = await target(actor, project.id, body.env);
		if ("error" in resolved) return resolved.error;
		releasing = resolved;
		const outcome = await requestRelease(actor, {
			projectId: resolved.projectId,
			environmentId: resolved.environmentId,
			confirmRef: body.confirm,
			reason: body.reason,
			bundleSha256: body.bundle_sha256,
		});
		if (outcome.status === "released") {
			return cliJson(cliReleaseResponse, {
				status: "released",
				resources: outcome.resources,
				bundle_sha256: outcome.bundleSha256,
				approval_id: outcome.approvalId,
			});
		}
		return cliJson(cliReleaseResponse, {
			status: "approval_required",
			bundle_sha256: outcome.bundleSha256,
			approval: outcome.approval,
			approve_path: await approvePathForOrg(actor.orgId, outcome.approval.id),
		});
	} catch (err: unknown) {
		const refused = await refusalResponse(err, actor, releasing);
		if (refused) return refused;
		throw err;
	}
}

// Exported through withCliIdempotency, so an `Idempotency-Key` on these requests is honoured
// (lib/cli/idempotency.ts).
export const POST = withCliIdempotency(handlePost);
