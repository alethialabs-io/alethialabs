// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The console's and the MCP tools' project create, behind its guard. It is NOT a server action:
// `app/server/actions/projects.ts` is a "use server" file, so every value its exports take comes
// from the browser. A create key is a digest the server derives from the caller the guard named, so
// it is passed here as a function of that caller and never as a value a request could carry. The
// action derives it from the browser's own key; the MCP tools from the key the agent sent.

import "server-only";
import type { CreateProjectInput, CreateProjectResult } from "@/app/server/actions/projects";
import { recordAllowed } from "@/lib/authz/activity";
import { authorizeDeferred } from "@/lib/authz/guard";
import { type Actor, ForbiddenError } from "@/lib/authz/types";
import { CloudNotOfferedError } from "@/lib/cloud-providers/availability";
import { CredentialKnobRefusedError } from "@/lib/cloud-providers/credential-knobs";
import { CloudIdentityRefusedError } from "@/lib/cloud-providers/design-identities";
import { DataServiceLimitRefusedError } from "@/lib/cloud-providers/data-service-limits-store";
import { type CreateKey, CreateKeyInvalidError, CreateKeyReusedError, createProjectFromRequest } from "@/lib/projects/create";
import { createRefusalFor } from "@/lib/projects/create-refusals";
import { surfaceOf } from "@/lib/projects/created-audit";
import { ProjectNameInvalidError } from "@/lib/projects/name-problem";
import { RegionUnknownError } from "@/lib/projects/region-problem";
import { isProjectNameTaken, ProjectNameTakenError } from "@/lib/queries/projects";
import { normalizeProjectName } from "@/lib/utils/slugify";

/** The create key for the caller the guard named, or none. */
export type CreateKeyFor = (actor: Actor) => CreateKey | undefined;

/**
 * Creates a project, THROWING on a refusal: the guard, then the one create every surface runs
 * (lib/projects/create.ts), then the Activity line for a project it made. `createProject` in
 * app/server/actions/projects.ts documents its callers.
 */
export async function createProjectForCaller(data: CreateProjectInput, keyFor?: CreateKeyFor) {
	// Recorded AFTER the insert (#6735): `authorize()` recorded the create before the project had an
	// id, so the Activity line could never name it — and recorded it for a create that was refused.
	const actor = await authorizeDeferred("create", { type: "project" });
	// Everything after the guard is the one create every surface runs (lib/projects/create.ts): the
	// name rule, the design's identities and credentials, the insert, the components and the CREATED
	// row, in one transaction scoped to the actor's org.
	// The key is derived only now, from the caller the guard named, never taken from the request.
	const key = keyFor?.(actor);
	const outcome = await createProjectFromRequest(actor, {
		surface: surfaceOf(actor.credential),
		project: data.project,
		design: data,
		key,
	});
	// A replay is the project an earlier create with this key made; only a new project is recorded.
	if (outcome.kind === "replayed") return { project: outcome.project };
	recordAllowed(
		actor,
		"create",
		{ type: "project", id: outcome.project.id },
		{ resourceName: outcome.project.project_name },
	);
	return { project: outcome.project };
}

/**
 * Creates a project, RETURNING a refusal the caller can render. `tryCreateProject` in
 * app/server/actions/projects.ts documents why each refusal is mapped and why nothing is asked about
 * the input before the guard.
 */
export async function tryCreateProjectForCaller(
	data: CreateProjectInput,
	keyFor?: CreateKeyFor,
): Promise<CreateProjectResult> {
	try {
		const { project } = await createProjectForCaller(data, keyFor);
		return { ok: true, project };
	} catch (err) {
		// The guard's refusal. `authorizeDeferred` has already recorded the denial; what is
		// returned says only what the person can do about it, never the PDP's reason or the resource.
		// A lapsed plan is told apart because its fix is different: billing, not an owner's grant.
		// Only the create guard's own refusal is answered (`createRefusalFor`); a ForbiddenError from
		// anything further down is a defect, rethrown below with the rest.
		if (err instanceof ForbiddenError) {
			const refusal = createRefusalFor(err);
			if (refusal) return { ok: false, ...refusal };
			throw err;
		}
		// The same idempotency key, sent before with a different request (MCP's keyed create).
		if (err instanceof CreateKeyReusedError) {
			return { ok: false, code: "key_reused", error: err.message };
		}
		// A key the action does not take (empty, or over its length), refused after the guard.
		if (err instanceof CreateKeyInvalidError) {
			return { ok: false, code: "key_invalid", error: err.message };
		}
		// The name rule, asked by `createProject` AFTER its `authorize` (see above). Its message is
		// already a sentence written for a user — `projectNameProblem` produced it.
		if (err instanceof ProjectNameInvalidError) {
			return { ok: false, error: err.message };
		}
		// The pre-check and the index race both land on this class (see
		// `insertProjectWithDefaultFabric`); `isProjectNameTaken` covers a raw 23505 that reached
		// here unmapped, and its sentence is REBUILT rather than read off the driver error, whose
		// text is "Failed query: insert into …".
		if (err instanceof ProjectNameTakenError) {
			return { ok: false, error: err.message };
		}
		// A credential in a component's provider_config (#5565). The message names the component and
		// the key — never the value — and says where the value goes instead.
		if (err instanceof CredentialKnobRefusedError) {
			return { ok: false, error: err.message };
		}
		// A cloud account the caller may not use. The message names where in the design, never
		// whether the id exists.
		if (err instanceof CloudIdentityRefusedError) {
			return { ok: false, error: err.message };
		}
		// A second database or cache on a cloud that builds only the first; the sentence names it.
		if (err instanceof DataServiceLimitRefusedError) {
			return { ok: false, error: err.message };
		}
		// The account is on a cloud this deployment does not offer (#6811, #6964). The sentence names
		// the cloud, read from the stored account row, and nothing was written.
		if (err instanceof CloudNotOfferedError) {
			return { ok: false, error: err.message };
		}
		// A region the catalog does not list for the account's cloud; the sentence lists the ones it does.
		if (err instanceof RegionUnknownError) {
			return { ok: false, error: err.message, field: "region" as const };
		}
		if (isProjectNameTaken(err)) {
			return {
				ok: false,
				error: new ProjectNameTakenError(normalizeProjectName(data.project.project_name))
					.message,
			};
		}
		throw err;
	}
}
