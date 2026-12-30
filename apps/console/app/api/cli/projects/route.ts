// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { z } from "zod";
import type { Actor } from "@/lib/authz/types";
import { authorizeCli, type CliAuthorization } from "@/lib/authz/guard";
import { CloudNotOfferedError } from "@/lib/cloud-providers/availability";
import { RegionUnknownError } from "@/lib/projects/region-problem";
import { planShorthandCreate, scanSet, shorthandOfCliBody, shorthandRequestShape } from "@/lib/projects/create-shorthand";
import { readCreatedProject } from "@/lib/ai/mcp/design-store";
import { attachShorthandScans, shorthandDeps } from "@/lib/projects/create-shorthand-deps";
import { runWithActor } from "@/lib/authz/actor-context";
import { getServiceDb } from "@/lib/db";
import { cloudIdentities } from "@/lib/db/schema";
import { actorIdentityWhere } from "@/lib/runners/claim-identity";
import { personalIdentityAuthor } from "@/lib/authz/actor-credential";
import { ProjectNameTakenError } from "@/lib/queries/projects";
import { CreateKeyReusedError, createProjectFromRequest, replayCreate, type CreateKey } from "@/lib/projects/create";
import { CREATE_FORBIDDEN_SENTENCE } from "@/lib/projects/create-refusals";
import { ProjectNameInvalidError } from "@/lib/projects/name-problem";
import { IDEMPOTENCY_KEY_HEADER, idempotencyCallerOf, parseIdempotencyKey } from "@/lib/cli/idempotency";
import { createHash, randomUUID } from "node:crypto";
import { NextResponse } from "next/server";
import { cliJson } from "@/lib/cli/respond";
import { log } from "@/lib/observability/log";
import { NoDedicatedEnvironmentError, type CreateClusterShape } from "@/lib/cli/create-cluster-shape";
import { cliProjectResponse } from "@/lib/validations/cli-contract";
import { createProjectBody } from "@/lib/validations/cli-request-bodies";
import { withCliIdempotency } from "@/lib/cli/idempotency";

/**
 * The caller's `Idempotency-Key` as the create stores it (lib/projects/create.ts): a SHA-256 over the
 * surface, the organization, the caller as `withCliIdempotency` names it (the person for a device
 * login, the token for a service token) and the key, never the key itself; and the SHA-256 of the
 * body it came with. Undefined when no key was sent. `withCliIdempotency` answers a repeat within its
 * day; this binds the key to the project for as long as the project exists.
 */
function createKeyOf(req: Request, auth: CliAuthorization, bodyText: string): CreateKey | undefined {
	const parsed = parseIdempotencyKey(req.headers.get(IDEMPOTENCY_KEY_HEADER));
	if (!parsed.ok || parsed.key === null) return undefined;
	const caller = idempotencyCallerOf(
		auth.credential === "service_token"
			? { orgId: auth.actor.orgId, userId: auth.actor.userId, credential: "service_token", serviceTokenId: auth.serviceTokenId }
			: { orgId: auth.actor.orgId, userId: auth.actor.userId, credential: "session" },
	);
	return {
		keySha256: createHash("sha256").update(`cli:${auth.actor.orgId}:${caller}:${parsed.key}`).digest("hex"),
		requestSha256: createHash("sha256").update(canonicalCreateBody(bodyText)).digest("hex"),
	};
}

/**
 * The proposal of `scans` attached to the project just made, or null. Read after the create has
 * committed, so a failed read answers null (the CLI says the proposal was not attached) rather than
 * failing a request whose project exists.
 */
async function attachedProposalId(actor: Actor, projectId: string, scans: readonly string[]): Promise<string | null> {
	try {
		return (await readCreatedProject(actor, projectId, scans)).proposalId;
	} catch (err) {
		log.warn("[cli] project create: the attached proposal could not be read", { project_id: projectId, err });
		return null;
	}
}

/** The shorthand keys of a create body, read loosely: only to bind an idempotency key. */
const shorthandKeys = z.object({
	project_name: z.string(),
	region: z.string().optional(),
	cloud_identity_id: z.string().optional(),
	template: z.string().optional(),
	from_scans: z.array(z.string()).optional(),
});

/**
 * The body as an idempotency key binds it. A shorthand create binds its normalized arguments, the
 * shape MCP's `create_project` binds (`shorthandRequestShape`), so the scans in another order or the
 * name in another Unicode form repeat as a replay. Any other body is bound as sent.
 */
function canonicalCreateBody(bodyText: string): string {
	let raw: unknown = null;
	try {
		raw = JSON.parse(bodyText);
	} catch {
		return bodyText;
	}
	const keys = shorthandKeys.safeParse(raw);
	if (!keys.success || (keys.data.template === undefined && keys.data.from_scans === undefined)) return bodyText;
	const { project_name: name, region, cloud_identity_id: cloudAccount, template, from_scans: fromScans } = keys.data;
	// Every other key is bound too, as sent with its keys sorted, so a keyed repeat that changes the
	// stage, the OpenTofu version or a shape is refused as a reused key, never replayed.
	const others = otherKeys.safeParse(raw);
	const rest = others.success
		? Object.fromEntries(
				Object.entries(others.data)
					.filter(([k]) => !SHORTHAND_KEYS.has(k))
					.sort(([a], [b]) => a.localeCompare(b)),
			)
		: {};
	return JSON.stringify({ surface: "cli", ...shorthandRequestShape({ name, region, cloudAccount, template, fromScans }), rest });
}

/** The keys {@link shorthandRequestShape} normalizes; every other key is bound as sent. */
const SHORTHAND_KEYS = new Set(["project_name", "region", "cloud_identity_id", "template", "from_scans"]);

/** A create body as an object of keys, read only to bind its other keys. */
const otherKeys = z.record(z.string(), z.unknown());

/**
 * The guard's refusal, typed. A bare 403 (`{"error":"Forbidden"}`) from the permission check becomes
 * the create sentence with `code: "forbidden"`; a read-only organization (`code: "read_only"`) and a
 * limited token (`insufficient_scope`) already say which they are. Every one stays a 403, so a CLI
 * that reads only the status classes it as before.
 */
async function typedRefusal(res: Response): Promise<Response> {
	if (res.status !== 403) return res;
	const body: unknown = await res.clone().json().catch(() => null);
	if (typeof body === "object" && body !== null && "error" in body && body.error === "Forbidden" && !("code" in body)) {
		return NextResponse.json({ error: CREATE_FORBIDDEN_SENTENCE, code: "forbidden" }, { status: 403 });
	}
	return res;
}

/**
 * The 500 for a failure nothing above maps: a fixed sentence and a reference, never the error's own
 * text (a driver error carries the query and its parameters). The error is logged under the
 * reference.
 */
function internalError(err: unknown): Response {
	const ref = randomUUID().slice(0, 8);
	log.error(`[cli] project create failed ref=${ref}`, { ref, err });
	return NextResponse.json(
		{ error: `The project could not be created. Quote reference ${ref} if you report this.`, code: "internal", request_id: ref },
		{ status: 500 },
	);
}

/** The node shape a parsed body asked for, or `null` when it named none — the only case in which
 * this route writes no cluster row. */
function requestedShape(body: z.infer<typeof createProjectBody>): CreateClusterShape | null {
	if (body.instance_type !== undefined) return { instance_type: body.instance_type };
	if (body.node_size !== undefined) return { node_size: body.node_size };
	return null;
}

/**
 * Creates a project scoped to the active org via the shared front-door core
 * ({@link insertProjectWithDefaultFabric}): the project row, its default Fabric, the
 * Production (dedicated) + Preview (namespace) environments, and the project → org authz
 * hierarchy edge so org-wide grants flow down. Identical shape to a console-created project;
 * components are added afterwards via `project component add` (this route skips the
 * form-driven component seeding the createProject server action does).
 */
async function handlePost(req: Request) {
	const auth = await authorizeCli(req, "create", { type: "project" });
	if ("error" in auth) return typedRefusal(auth.error);
	const { actor } = auth;

	const bodyText = await req.text().catch(() => "");
	let raw: unknown = null;
	try {
		raw = JSON.parse(bodyText);
	} catch {
		raw = null;
	}
	const parsed = createProjectBody.safeParse(raw);
	if (!parsed.success) {
		// The node-shape refusals and the environment-matrix refusals (a reserved or shared placement
		// namespace, #6551; a name the console would shadow) carry a sentence the caller can act on;
		// every other failure keeps the generic message, as before.
		const shapeRefusal = parsed.error.issues.find(
			(i) =>
				i.code === "custom" &&
				(i.path[0] === "node_size" || i.path[0] === "instance_type"),
		);
		const envRefusal = parsed.error.issues.find(
			(i) => i.code === "custom" && i.path[0] === "environments",
		);
		const shorthandRefusal = parsed.error.issues.find(
			(i) => i.code === "custom" && (i.path[0] === "template" || i.path[0] === "from_scans"),
		);
		// The project name follows the console's rule (`projectNameSchema`), and its refusal is the
		// console's sentence, so the same name is refused in the same words on every surface.
		const nameRefusal = parsed.error.issues.find((i) => i.path[0] === "project_name");
		return NextResponse.json(
			{
				error:
					nameRefusal?.message ??
					shorthandRefusal?.message ??
					shapeRefusal?.message ??
					(envRefusal ? `${envRefusal.path.join(".")}: ${envRefusal.message}` : "Invalid request body"),
			},
			{ status: 400 },
		);
	}
	const body = parsed.data;

	try {
		// A repeat of a keyed create is answered from the first one before anything is read again: an
		// account or a scan that has since gone does not turn a replay into a refusal.
		const key = createKeyOf(req, auth, bodyText);
		const replay = key ? await replayCreate(actor, key) : null;

		// The cloud account is read for the wire's `cloud_provider`, by id AND the identity RLS
		// policy's tenancy (#5479, #5481): an `org` identity of this org, or — for a device login —
		// the caller's own `personal` one. A replay answers without it when it has since gone.
		let cloudProvider = "";
		if (body.cloud_identity_id) {
			const [ci] = await getServiceDb()
				.select({ id: cloudIdentities.id, provider: cloudIdentities.provider })
				.from(cloudIdentities)
				.where(actorIdentityWhere(body.cloud_identity_id, actor.orgId, personalIdentityAuthor(actor)))
				.limit(1);
			if (!ci && !replay) {
				return NextResponse.json({ error: "Cloud identity not found" }, { status: 400 });
			}
			cloudProvider = ci?.provider ?? "";
		}

		// The shorthand (`--template`, `--from-scan`): the Create project page's project, checked and
		// built by the same planner MCP's create_project uses, read as this caller. `blank` is the
		// page's empty project: neither a template nor scans.
		const shorthandInput = shorthandOfCliBody(body, (actor.ceiling?.projectIds ?? null) !== null);
		const shorthand = shorthandInput !== null;
		const scans = body.from_scans ? scanSet(body.from_scans) : null;
		const planned = shorthandInput && !replay
			? await runWithActor(actor, () => planShorthandCreate(shorthandInput, shorthandDeps))
			: null;
		if (planned && !planned.ok) {
			const { field, code, message } = planned.problem;
			return NextResponse.json({ error: message, code, field }, { status: 400 });
		}
		const design = planned?.ok ? planned.design : null;

		// The one create every surface runs (lib/projects/create.ts): project, default Fabric,
		// environments, project→org edge, the node shape when one was asked for, and the CREATED row,
		// in one transaction. With no shape nothing is written for it, and the template default (= the
		// catalog default) applies.
		const outcome = replay ?? await createProjectFromRequest(actor, {
			surface: "cli",
			design: design ?? undefined,
			project: design ? design.project : {
				project_name: body.project_name,
				region: body.region,
				cloud_identity_id: body.cloud_identity_id ?? null,
				iac_version: body.iac_version,
				environment_stage: body.stage,
				// Both optional and both ignored when absent, so a caller that sends neither gets the
				// byte-identical legacy Prod(dedicated)+Preview(namespace) shape.
				placement_mode: body.placement_mode,
				environments: body.environments,
			},
			clusterShape: design ? null : requestedShape(body),
			key,
		});

		// The scans' proposal is attached once, by the request that made the project; a replay
		// attaches nothing. The project stays when the attach fails, and the answer says so: its
		// `proposal_id` is null, and the CLI prints how to propose from the scans on Architecture.
		if (planned?.ok && planned.attach && outcome.kind !== "replayed") {
			const attach = planned.attach;
			const projectId = outcome.project.id;
			await runWithActor(actor, () => attachShorthandScans({ projectId, ...attach })).catch((err: unknown) => {
				log.warn("[cli] project create: the scans' proposal was not attached", { project_id: projectId, err });
			});
		}
		const shorthandAnswer = shorthand
			? { template: body.template ?? null, from_scans: scans, proposal_id: scans ? await attachedProposalId(actor, outcome.project.id, scans) : null }
			: undefined;

		const { project } = outcome;
		const response = {
			project: {
				id: project.id,
				project_name: project.project_name,
				slug: project.slug ?? "",
				region: project.region,
				iac_version: project.iac_version,
				cloud_identity_id: project.cloud_identity_id,
				cloud_provider: cloudProvider,
				environment_stage: outcome.defaultEnv.stage,
				status: "DRAFT",
				estimated_monthly_cost: project.estimated_monthly_cost,
				created_at: project.created_at.toISOString(),
				updated_at: project.updated_at.toISOString(),
			},
			...(shorthandAnswer ? { shorthand: shorthandAnswer } : {}),
		};
		// A replay answers with what the first create made, as 200 rather than 201. Each status is a
		// literal so the OpenAPI drift check (tests/lib/openapi/drift.test.ts) can read it.
		if (outcome.kind === "replayed") return cliJson(cliProjectResponse, response, { status: 200 });
		return cliJson(cliProjectResponse, response, { status: 201 });
	} catch (err: unknown) {
		// A name the organization already holds is the caller's to change, not a server fault: 409
		// with a code a script can branch on, and the sentence the console shows.
		if (err instanceof ProjectNameTakenError) {
			return NextResponse.json({ error: err.message, code: "name_taken" }, { status: 409 });
		}
		// The name rule, asked again by the create itself.
		if (err instanceof ProjectNameInvalidError) {
			return NextResponse.json({ error: err.message }, { status: 400 });
		}
		// The key was bound earlier to another body: the code `withCliIdempotency` gives the same case.
		if (err instanceof CreateKeyReusedError) {
			return NextResponse.json({ error: err.message, code: "idempotency_key_reused" }, { status: 422 });
		}
		if (err instanceof RegionUnknownError) {
			return NextResponse.json({ error: err.message, code: "region_unknown", valid: err.valid }, { status: 400 });
		}
		if (err instanceof NoDedicatedEnvironmentError) {
			return NextResponse.json({ error: err.message }, { status: 400 });
		}
		// The cloud identity is on a cloud this deployment does not offer (#6811), refused before
		// anything was written. The caller's request conflicts with the deployment's offered set; it
		// was a 500 carrying this sentence until #6964.
		if (err instanceof CloudNotOfferedError) {
			return NextResponse.json(
				{ error: err.message, code: "cloud_not_offered" },
				{ status: 409 },
			);
		}
		return internalError(err);
	}
}

// Exported through withCliIdempotency, so an `Idempotency-Key` on these requests is honoured
// (lib/cli/idempotency.ts).
export const POST = withCliIdempotency(handlePost, undefined, canonicalCreateBody);
