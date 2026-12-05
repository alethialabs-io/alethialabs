// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { personalIdentityAuthor } from "@/lib/authz/actor-credential";
import { authorizeCli } from "@/lib/authz/guard";
import { resolveCliProjectAuthorized } from "@/lib/cli/project-access";
import { guardComponentWrite } from "@/lib/management-mode/gate";
import { GitManagedWriteRefusedError, gitManagedRefusalBody } from "@/lib/management-mode/refusal";
import {
	ComponentWriteRefusedError,
	componentIdentityAllowed,
	componentWriteRefusedBody,
	deleteProjectComponent,
	getKindDef,
	insertProjectComponent,
	isSingletonKind,
	parseIfMatch,
	validateComponentFields,
} from "@/lib/cli/project-components";
import {
	resolveCliWriteEnvironment,
} from "@/lib/cli/resolve-project";
import { cliEnvironmentError } from "@/lib/cli/respond";
import { NextResponse } from "next/server";
import { cliJson } from "@/lib/cli/respond";
import {
	cliComponentConflictResponse,
	cliComponentResponse,
	cliOkResponse,
} from "@/lib/validations/cli-contract";
import { addComponentBody } from "@/lib/validations/cli-request-bodies";
import { withCliIdempotency } from "@/lib/cli/idempotency";

/** Adds (or, for singletons, upserts) a component of `kind` to a project.
 *
 * The singleton upsert is the singleton's UPDATE path, so it carries the PATCH's two refusals, both
 * 409 (#5551): an existing row is not changed while an unfinished BUILD, DEPLOY or DESTROY job of the
 * environment, or a promotion into it, holds the environment, and `If-Match: <revision>` makes the write
 * conditional on the row still being at the revision the caller read. `If-Match` is read for
 * singletons only — a named component is created here, and has no revision to match yet. */
async function handlePost(
	req: Request,
	{ params }: { params: Promise<{ id: string; kind: string }> },
) {
	const auth = await authorizeCli(req, "edit", { type: "project" });
	if ("error" in auth) return auth.error;
	const { actor } = auth;
	const { id, kind } = await params;

	if (!getKindDef(kind)) {
		return NextResponse.json(
			{ error: `Unknown component kind "${kind}"` },
			{ status: 400 },
		);
	}

	const parsed = addComponentBody.safeParse(await req.json().catch(() => null));
	if (!parsed.success) {
		return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
	}
	const { name, fields } = parsed.data;
	const singleton = isSingletonKind(kind);
	if (!singleton && !name) {
		return NextResponse.json(
			{ error: `A --name is required for ${kind} components` },
			{ status: 400 },
		);
	}

	const validated = validateComponentFields(kind, fields);
	if (!validated.ok) {
		return NextResponse.json({ error: validated.error }, { status: 400 });
	}
	const precondition = parseIfMatch(singleton ? req.headers.get("if-match") : null);
	if (!precondition.ok) {
		return NextResponse.json({ error: precondition.error }, { status: 400 });
	}

	try {
		const project = await resolveCliProjectAuthorized(actor, id, "edit");
		if (!project) {
			return NextResponse.json({ error: "Project not found" }, { status: 404 });
		}
		// A git-managed project's components are written by its sync alone (decision M18).
		await guardComponentWrite(actor, project.id, "edit");
		// `?env=` names the environment to author into — id, name or stage
		// (resolveCliEnvironment). Without it, the project's default, which is what this route
		// used to do unconditionally: the reason a two-environment project could not be built
		// from the CLI at all, since each environment carries its own `apps_path`.
		const target = await resolveCliWriteEnvironment(
			project.id,
			new URL(req.url).searchParams.get("env"),
		);
		if (!target.ok) return cliEnvironmentError(target);
		// The identity is bound to the caller's org like the project is: a foreign one is "not
		// found", exactly as a foreign project id is.
		if (
			!(await componentIdentityAllowed(
				validated.values,
				actor.orgId,
				personalIdentityAuthor(actor),
			))
		) {
			return NextResponse.json({ error: "Cloud identity not found" }, { status: 404 });
		}
		const component = await insertProjectComponent(
			kind,
			project.id,
			target.id,
			name ?? "",
			validated.values,
			{ ifMatch: precondition.ifMatch },
		);
		return cliJson(cliComponentResponse, { component }, { status: 201 });
	} catch (err: unknown) {
		if (err instanceof GitManagedWriteRefusedError) {
			return NextResponse.json(gitManagedRefusalBody(err), { status: 409 });
		}
		if (err instanceof ComponentWriteRefusedError) {
			return cliJson(cliComponentConflictResponse, componentWriteRefusedBody(err), { status: 409 });
		}
		return errorResponse(err, name ?? kind);
	}
}

/** Deletes a SINGLETON component (network/cluster/dns/observability/repositories). Multi
 * kinds are removed by name via .../components/:kind/:name. */
async function handleDelete(
	req: Request,
	{ params }: { params: Promise<{ id: string; kind: string }> },
) {
	const auth = await authorizeCli(req, "edit", { type: "project" });
	if ("error" in auth) return auth.error;
	const { actor } = auth;
	const { id, kind } = await params;

	if (!getKindDef(kind)) {
		return NextResponse.json(
			{ error: `Unknown component kind "${kind}"` },
			{ status: 400 },
		);
	}
	if (!isSingletonKind(kind)) {
		return NextResponse.json(
			{ error: `${kind} components are removed by name (pass --name)` },
			{ status: 400 },
		);
	}

	try {
		const project = await resolveCliProjectAuthorized(actor, id, "edit");
		if (!project) {
			return NextResponse.json({ error: "Project not found" }, { status: 404 });
		}
		// A git-managed project's components are written by its sync alone (decision M18).
		await guardComponentWrite(actor, project.id, "edit");
		// Scoped to ONE environment. Before `?env=` existed this deleted the singleton row of
		// every environment in the project — invisible while only the default could be written,
		// data loss the moment two environments can be.
		const target = await resolveCliWriteEnvironment(
			project.id,
			new URL(req.url).searchParams.get("env"),
		);
		if (!target.ok) return cliEnvironmentError(target);
		const removed = await deleteProjectComponent(kind, project.id, "", target.id);
		if (!removed) {
			return NextResponse.json({ error: "Component not found" }, { status: 404 });
		}
		return cliJson(cliOkResponse, { ok: true });
	} catch (err: unknown) {
		if (err instanceof GitManagedWriteRefusedError) {
			return NextResponse.json(gitManagedRefusalBody(err), { status: 409 });
		}
		const message = err instanceof Error ? err.message : "Internal Server Error";
		return NextResponse.json({ error: message }, { status: 500 });
	}
}

/** Maps an insert error to a clear status: 409 on a duplicate-name conflict, 400 on other
 * constraint violations (e.g. a missing required column), else 500. */
function errorResponse(err: unknown, label: string): NextResponse {
	if (typeof err === "object" && err !== null && "code" in err) {
		const code = err.code;
		if (code === "23505") {
			return NextResponse.json(
				{ error: `Component "${label}" already exists` },
				{ status: 409 },
			);
		}
		if (code === "23502" || code === "23514" || code === "23503") {
			const message = err instanceof Error ? err.message : "Invalid component fields";
			return NextResponse.json({ error: message }, { status: 400 });
		}
	}
	const message = err instanceof Error ? err.message : "Internal Server Error";
	return NextResponse.json({ error: message }, { status: 500 });
}

// Exported through withCliIdempotency, so an `Idempotency-Key` on these requests is honoured
// (lib/cli/idempotency.ts).
export const POST = withCliIdempotency(handlePost);
export const DELETE = withCliIdempotency(handleDelete);
