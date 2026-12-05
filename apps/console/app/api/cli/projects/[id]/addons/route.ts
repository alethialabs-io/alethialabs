// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// /api/cli/projects/:id/addons — read, enable and disable the catalog add-ons in an environment (defaults to
// the project's default environment; pass ?env= for another). Gated on project `view`; org-scoped
// via an explicit projects.org_id filter (RLS is bypassed here). This is the CLI's "what's
// installed here" view — the console marketplace catalog browsing stays web-only.

import { NextResponse } from "next/server";
import { disableAddon, enableAddon } from "@/app/server/actions/addons";
import { ActionRefusal } from "@/lib/actions/result";
import { getAddOn } from "@/lib/addons/catalog";
import { runWithActor } from "@/lib/authz/actor-context";
import { authorizeCli } from "@/lib/authz/guard";
import { resolveCliProjectAuthorized } from "@/lib/cli/project-access";
import { ADDONS_LIST, listCliAddonsPage } from "@/lib/cli/project-reads";
import {
	type CursorScope,
	MAX_PAGE_SIZE,
	parsePageOpts,
} from "@/lib/cli/paging";
import {
	resolveCliEnvironment,
	resolveCliWriteEnvironment,
	resolveDefaultEnvironmentId,
} from "@/lib/cli/resolve-project";
import { cliEnvironmentError, cliJson } from "@/lib/cli/respond";
import { cliAddonsResponse, cliOkResponse } from "@/lib/validations/cli-contract";
import { loadStoredAddon, reconfigureInput } from "./reconfigure";
import { disableAddonBody, enableAddonBody } from "@/lib/validations/cli-request-bodies";
import { withCliIdempotency } from "@/lib/cli/idempotency";

export async function GET(
	req: Request,
	{ params }: { params: Promise<{ id: string }> },
) {
	const auth = await authorizeCli(req, "view", { type: "project" });
	if ("error" in auth) return auth.error;
	const { actor } = auth;
	const { id } = await params;
	const { searchParams } = new URL(req.url);
	const envParam = searchParams.get("env");
	const cursorScope: CursorScope = { orgId: actor.orgId, list: ADDONS_LIST };
	const parsed = parsePageOpts(searchParams, cursorScope);
	if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 });
	const asked = (key: string) => {
		const raw = searchParams.get(key);
		return raw !== null && raw !== "";
	};
	const opts =
		!asked("limit") && !asked("cursor")
			? { ...parsed.opts, limit: MAX_PAGE_SIZE }
			: parsed.opts;

	try {
		const project = await resolveCliProjectAuthorized(actor, id, "view");
		if (!project) {
			return NextResponse.json({ error: "Project not found" }, { status: 404 });
		}

		let environmentId: string | null;
		let environmentName = "";
		if (envParam) {
			const env = await resolveCliEnvironment(project.id, envParam);
			if (!env) {
				return NextResponse.json(
					{ error: `Environment "${envParam}" not found` },
					{ status: 404 },
				);
			}
			environmentId = env.id;
			environmentName = env.name;
		} else {
			environmentId = await resolveDefaultEnvironmentId(project.id);
		}
		if (!environmentId) {
			return cliJson(cliAddonsResponse, { environment: environmentName, addons: [] });
		}

		return cliJson(
			cliAddonsResponse,
			await listCliAddonsPage(
				{ orgId: actor.orgId, projectId: project.id, environmentId, environmentName },
				opts,
			),
		);
	} catch (err: unknown) {
		const message = err instanceof Error ? err.message : "Internal Server Error";
		return NextResponse.json({ error: message }, { status: 500 });
	}
}

/**
 * Enables (or reconfigures) a catalog add-on in an environment.
 *
 * Every check is `enableAddon`'s, reached through `runWithActor` rather than reimplemented: the
 * per-add-on `configSchema` validation (run on the MERGED knobs), the YAML-mapping check, and
 * `mergeAddonSecrets` — which is why a reconfigure cannot blank a secret the caller did not resend.
 * Duplicating any of that here would mean two definitions of what a valid add-on config is, and only
 * one of them would be the one the console enforces. The one thing added here is the CLI's
 * keep-what-you-did-not-send rule (`reconfigure.ts`), which the console does not need: its form
 * always sends the whole stored state back.
 */
async function handlePost(
	req: Request,
	{ params }: { params: Promise<{ id: string }> },
) {
	const auth = await authorizeCli(req, "edit", { type: "project" });
	if ("error" in auth) return auth.error;
	const { actor } = auth;
	const { id } = await params;

	const parsed = enableAddonBody.safeParse(await req.json().catch(() => null));
	if (!parsed.success) {
		return NextResponse.json(
			{ error: "Invalid request body: addon_id is required" },
			{ status: 400 },
		);
	}

	try {
		const project = await resolveCliProjectAuthorized(actor, id, "edit");
		if (!project) {
			return NextResponse.json({ error: "Project not found" }, { status: 404 });
		}
		const target = await resolveCliWriteEnvironment(
			project.id,
			new URL(req.url).searchParams.get("env"),
		);
		if (!target.ok) return cliEnvironmentError(target);

		// The keep/clear rule (#5545): a field the CLI left out keeps what is stored. An unknown add-on
		// id falls through to enableAddon, which refuses it with the sentence the console uses.
		const def = getAddOn(parsed.data.addon_id);
		const input = def
			? reconfigureInput(
					def,
					await loadStoredAddon(actor.orgId, project.id, target.id, def.id),
					parsed.data,
				)
			: { mode: parsed.data.mode, values: parsed.data.values, valuesYaml: null };

		await runWithActor(actor, () =>
			enableAddon({
				projectId: project.id,
				environmentId: target.id,
				addonId: parsed.data.addon_id,
				mode: input.mode,
				values: input.values,
				valuesYaml: input.valuesYaml,
				version: parsed.data.version,
			}),
		);
		return cliJson(cliOkResponse, { ok: true }, { status: 201 });
	} catch (err: unknown) {
		return addonWriteError(err);
	}
}

/** Disables a catalog add-on in an environment. */
async function handleDelete(
	req: Request,
	{ params }: { params: Promise<{ id: string }> },
) {
	const auth = await authorizeCli(req, "edit", { type: "project" });
	if ("error" in auth) return auth.error;
	const { actor } = auth;
	const { id } = await params;

	const parsed = disableAddonBody.safeParse(await req.json().catch(() => null));
	if (!parsed.success) {
		return NextResponse.json(
			{ error: "Invalid request body: addon_id is required" },
			{ status: 400 },
		);
	}

	try {
		const project = await resolveCliProjectAuthorized(actor, id, "edit");
		if (!project) {
			return NextResponse.json({ error: "Project not found" }, { status: 404 });
		}
		const target = await resolveCliWriteEnvironment(
			project.id,
			new URL(req.url).searchParams.get("env"),
		);
		if (!target.ok) return cliEnvironmentError(target);

		await runWithActor(actor, () =>
			disableAddon({
				projectId: project.id,
				environmentId: target.id,
				addonId: parsed.data.addon_id,
			}),
		);
		return cliJson(cliOkResponse, { ok: true });
	} catch (err: unknown) {
		return addonWriteError(err);
	}
}

/**
 * Maps an add-on write failure to a status the caller can act on.
 *
 * `enableAddon` throws for distinct reasons and they deserve different codes: an unknown add-on id
 * or an invalid config is the caller's (400), an authorization refusal is 403, a conflict with the
 * add-on's state (a deprecated add-on closed to new installs) is 409, and anything else is ours (500). Collapsing them into 500
 * would report a typo'd add-on id as a server fault.
 */
function addonWriteError(err: unknown): NextResponse {
	const message = err instanceof Error ? err.message : "Internal Server Error";
	// A conflict with the add-on's own state (#6543: a deprecated add-on past its removal date takes
	// no new install) is neither a bad request nor our fault. 409, with the sentence verbatim, so the
	// CLI prints the replacement it names.
	if (err instanceof ActionRefusal && err.kind === "conflict") {
		return NextResponse.json({ error: message }, { status: 409 });
	}
	if (/^Unknown add-on:|^Invalid add-on configuration:|^Invalid chart version:|values_yaml/i.test(message)) {
		return NextResponse.json({ error: message }, { status: 400 });
	}
	if (/forbidden|not authorized|permission/i.test(message)) {
		return NextResponse.json({ error: message }, { status: 403 });
	}
	return NextResponse.json({ error: message }, { status: 500 });
}

// Exported through withCliIdempotency, so an `Idempotency-Key` on these requests is honoured
// (lib/cli/idempotency.ts).
export const POST = withCliIdempotency(handlePost);
export const DELETE = withCliIdempotency(handleDelete);
