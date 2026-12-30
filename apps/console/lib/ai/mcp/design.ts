// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The declared DESIGN tools (lib/ai/mcp/surface.ts): `validate_design`, `apply_design_patch`,
// `create_project`, `create_environment` and `open_change_pull_request`. None of them has a cloud
// effect. `create_environment` is `alethia project env add`: the same body schema, resolver, verb and
// insert (lib/environments/add-environment.ts), keyed on the project and the environment's name, so a
// repeat answers `exists` with what the first call made. A design is the document the console's canvas
// saves and the CLI's design route applies — `designSaveSchema`, the board's own validator — and the
// two writes go through the same server actions those surfaces use (`updateProjectDesign`,
// `tryCreateProject`), which authorize the caller and refuse a credential or a cloud account the
// caller may not use. Everything a caller can fix comes back as data (`errors`), not as a tool error.
//
// `open_change_pull_request` (#8481) is the git-mode counterpart of a design write: it proposes the
// project's staged rows as a pull request through the board's writer (lib/git/change-pr/request.ts),
// behind the same `design` scope and PDP `edit`. It asks for no approval because it applies nothing —
// a person merges the pull request, and only the sync after the merge writes a component. Its pull
// request is marked as opened over MCP (`mcpOpenedVia`), the seam agent labelling (#8482) reads.
//
// A repeated write with the same idempotency key answers with the first result: the key is recorded,
// hashed with the caller's organisation and person, on the audit row the write produced
// (lib/ai/mcp/design-store.ts).

import "server-only";
import { z } from "zod";
import type { Actor } from "@/lib/authz/types";
import type { CloudProviderSlug } from "@/lib/cloud-providers";
import { buildCreate } from "@/components/create-project/build-create";
import { projectHref } from "@/lib/routing";
import { log } from "@/lib/observability/log";
import { regionProblem } from "@/lib/projects/region-problem";
import { normalizeProjectName } from "@/lib/utils/slugify";
import type { AddEnvironmentInput, AddEnvironmentOutcome, EnvironmentWire } from "@/lib/environments/add-environment";
import type { ChangeOrigin, OpenedVia } from "@/lib/git/change-pr/change-pr";
import type { ChangePullRequestRequest } from "@/lib/git/change-pr/request";
import { addEnvironmentBody } from "@/lib/validations/cli-request-bodies";
import { designSaveSchema } from "@/lib/validations/project-form.schema";
import { applyJsonPatch, formatPointer } from "./json-patch";
import { type HandledTool, McpToolRefusal, served } from "./served";
import { EXTERNAL_TOOLS, type ExternalToolName } from "./surface";

/** One problem with a design, as the design tools return it. */
export interface DesignProblem {
	path: string;
	code: string;
	message: string;
	fix: string | null;
}

/** A validated design, as the design writes take it. */
export type ValidDesign = z.output<typeof designSaveSchema>;

/** A write's outcome: done, or a refusal the caller can act on. */
type DesignWriteResult<T> = { ok: true; value: T } | { ok: false; error: string };

/** A create a key already made: its project, its design revision, and what it recorded. */
export interface KeyedCreate {
	projectId: string;
	revision: number;
	projectName: string;
	requestHash: string | null;
}

/** Everything the design tools reach outside themselves. */
export interface DesignDeps {
	/** The design of one environment; authorizes the caller to view the project, else throws. */
	readDesign(projectId: string, environmentId: string | undefined): Promise<unknown>;
	/**
	 * The design revision of one environment of the project (its default when `environmentId` is
	 * undefined; lib/ai/mcp/design-store.ts). A write to another environment does not move it.
	 */
	designRevision(actor: Actor, projectId: string, environmentId: string | undefined): Promise<number>;
	/** The revision of the design write of `projectId` that recorded `keyHash`, or null. */
	findKeyedWrite(actor: Actor, projectId: string, keyHash: string): Promise<number | null>;
	/** The id of the organisation's project named `name`, or null. */
	findProjectByName(actor: Actor, name: string): Promise<string | null>;
	/**
	 * The project a create that recorded `keyHash` made in the actor's organisation, with the request
	 * hash and the name it recorded (the hash is null on a row written before it was recorded), or null.
	 */
	findKeyedCreate(actor: Actor, keyHash: string): Promise<KeyedCreate | null>;
	/** The SHA-256 hex of a create request: the same request always hashes the same. */
	requestHash(request: unknown): string;
	/** `key` as the value a design write records. */
	keyHash(actor: Actor, key: string): string;
	/** Saves `design` to one environment of the project (its own when `environmentId` is undefined). */
	writeDesign(input: {
		projectId: string;
		environmentId: string | undefined;
		design: ValidDesign;
		keyHash: string;
	}): Promise<DesignWriteResult<null>>;
	/**
	 * Creates a project from `design`. `keyReused` marks the refusal of a key a concurrent create
	 * bound to a different request first (the check above cannot see an uncommitted twin; the
	 * create's unique key index can).
	 */
	createProject(input: {
		design: ValidDesign;
		keyHash: string;
		requestHash: string;
	}): Promise<
		| DesignWriteResult<{ projectId: string }>
		| { ok: false; error: string; keyReused: true }
		| { ok: false; error: string; field: "region" }
	>;
	/** The cloud of the caller's usable cloud account `identityId`, or null when there is none. */
	cloudAccountProvider(identityId: string): Promise<CloudProviderSlug | null>;
	/**
	 * Where the proposal of scans `jobIds` stands: its id once every scan has finished, `scanning`
	 * while one runs, `failed` when it could not be made, or null when a scan is not one the caller can read.
	 */
	scansProposal(
		jobIds: readonly string[],
	): Promise<{ state: "ready"; proposalId: string } | { state: "scanning" } | { state: "failed" } | null>;
	/**
	 * Attaches the proposal of scans `jobIds` to project `projectId`, placed on the account. Called once,
	 * by the call that made the project: never on a replay. Throws when it cannot.
	 */
	attachScans(input: { projectId: string; jobIds: readonly string[]; identityId: string | null; region: string }): Promise<void>;
	/**
	 * A created project as the answer states it: its address, its organization's, its environments,
	 * and the FIRST proposal of scans `jobIds` attached to it, in whatever state it is now (null
	 * without scans, or when none was attached). Read only: a replay is answered from it.
	 */
	createdProject(
		actor: Actor,
		projectId: string,
		jobIds: readonly string[] | null,
	): Promise<{ slug: string | null; orgSlug: string | null; environmentIds: string[]; proposalId: string | null }>;
	/**
	 * Opens, or brings up to date, the change pull request of git-managed project `projectId` from its
	 * staged rows, through the board's writer; authorizes the caller for `edit` on the project, else throws.
	 */
	openChangePullRequest(actor: Actor, projectId: string, origin: ChangeOrigin): Promise<ChangePullRequestRequest>;
	/**
	 * Adds environment `input` to project `projectId` (an id or a name) through the add
	 * `alethia project env add` makes (lib/environments/add-environment.ts), after resolving the
	 * project in the caller's organization and authorizing `edit` on it. A project the caller cannot
	 * edit reads exactly like one that does not exist.
	 */
	createEnvironment(actor: Actor, projectId: string, input: AddEnvironmentInput): Promise<CreateEnvironmentOutcome>;
}

/**
 * What adding an environment came to: the project is not one the caller may edit, an environment of
 * that name was already there, or the add's own outcome.
 */
export type CreateEnvironmentOutcome =
	| { status: "not_found" }
	| { status: "exists"; environment: EnvironmentWire }
	| AddEnvironmentOutcome;

/** The declared design tools this module serves. */
export const DESIGN_TOOL_NAMES = [
	"validate_design",
	"apply_design_patch",
	"create_project",
	"create_environment",
	"open_change_pull_request",
] as const satisfies readonly ExternalToolName[];

/** One of {@link DESIGN_TOOL_NAMES}. */
export type DesignToolName = (typeof DESIGN_TOOL_NAMES)[number];

/** True for a plain object. */
function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Every problem the board's validator finds in `design`, each with its JSON Pointer. */
export function validateDesign(design: unknown): { ok: true; design: ValidDesign } | { ok: false; errors: DesignProblem[] } {
	const parsed = designSaveSchema.safeParse(design);
	if (parsed.success) return { ok: true, design: parsed.data };
	return {
		ok: false,
		errors: parsed.error.issues.map((issue) => ({
			path: formatPointer(issue.path.map(String)),
			code: issue.code,
			message: issue.message,
			fix: null,
		})),
	};
}

/**
 * The marker a change pull request opened over MCP carries: `mcp:` and the OAuth client the token was
 * issued to, the credential an approval is bound to as well (lib/ai/mcp/actor.ts).
 */
export function mcpOpenedVia(actor: Actor): OpenedVia {
	return `mcp:${actor.credentialRef ?? "unknown"}`;
}

/** A refusal from a design write as the one design error it is. */
function writeRefusal(path: string, message: string): DesignProblem {
	return { path, code: "refused", message, fix: null };
}

/** The input field each refusal of an environment add is about, as a JSON Pointer. */
const REFUSAL_PATH = {
	fabric_not_found: "/fabric",
	no_fabric: "/placement_mode",
	namespace_taken: "/namespace",
	name_taken: "/name",
} as const;

/** `create_project`'s arguments, as the handler reads them. */
type CreateProjectArgs = z.output<(typeof EXTERNAL_TOOLS)["create_project"]["inputSchema"]>;

/** What a create request comes to: the design to create and the scans to attach. */
type CreateRequest =
	| {
			ok: true;
			design: Record<string, unknown>;
			attach: { jobIds: readonly string[]; identityId: string | null; region: string } | null;
	  }
	| { ok: false; problem: DesignProblem };

/** One problem with a shorthand argument, at `path`. */
function argumentProblem(path: string, code: string, message: string, fix: string): { ok: false; problem: DesignProblem } {
	return { ok: false, problem: { path, code, message, fix } };
}

/** A canonical UUID, as job and account ids are; anything else is answered as not found, never queried. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** True when the call uses the shorthand rather than a design. */
function isShorthand(input: CreateProjectArgs): boolean {
	return input.cloud_account !== undefined || input.region !== undefined || input.template !== undefined || input.from_scans !== undefined;
}

/**
 * What a `create_project` key is bound to. A `design` call binds the name and the design, as it always
 * did, so a key recorded before the shorthand still replays. A shorthand call binds its arguments,
 * normalized: the name in NFC and trimmed (the create's own normalization), the scans as a set.
 * Pure, and read BEFORE anything is checked, so a replay is answered from what the first call made.
 */
export function createRequestShape(input: CreateProjectArgs): unknown {
	if (input.design !== undefined && !isShorthand(input)) return { name: input.name.trim(), design: input.design };
	return {
		name: normalizeProjectName(input.name),
		cloud_account: input.cloud_account?.toLowerCase() ?? null,
		region: input.region ?? null,
		template: input.template ?? null,
		from_scans: input.from_scans ? [...new Set(input.from_scans.map((id) => id.toLowerCase()))].sort() : null,
	};
}

/**
 * The design a NEW `create_project` call creates (a replay never comes here). A `design` is taken as
 * sent. The shorthand builds the design the Create project page builds for the same choices
 * (`buildCreate`): a template on the account's cloud, an empty project with the scans' proposal to
 * attach, or an empty project.
 */
async function createRequest(input: CreateProjectArgs, deps: DesignDeps): Promise<CreateRequest> {
	const { design, cloud_account: account, region, template } = input;
	const scans = input.from_scans ? [...new Set(input.from_scans.map((id) => id.toLowerCase()))].sort() : undefined;
	if (design !== undefined) {
		if (isShorthand(input)) {
			return argumentProblem(
				"/design",
				"design_with_shorthand",
				"Send a design or the shorthand (cloud_account, region, template, from_scans), not both.",
				"Leave out design, or leave out the shorthand arguments.",
			);
		}
		return { ok: true, design, attach: null };
	}
	if (template !== undefined && scans !== undefined) {
		return argumentProblem("/template", "template_with_scans", "Start from a template or from scans, not both.", "Leave out template or from_scans.");
	}
	if (region === undefined) {
		return argumentProblem("/region", "region_required", "Name the region of the project's environment.", "Pass region, for example eu-central-1.");
	}
	const accountUnusable = argumentProblem(
		"/cloud_account",
		"cloud_account_unusable",
		"No usable cloud account with that id is visible to this connection.",
		'Pick one from list_resources({kind: "cloud_identity"}).',
	);
	let provider: CloudProviderSlug | null = null;
	if (account !== undefined) {
		if (!UUID.test(account)) return accountUnusable;
		provider = await deps.cloudAccountProvider(account);
		if (provider === null) return accountUnusable;
	} else if (template !== undefined) {
		return argumentProblem(
			"/cloud_account",
			"cloud_account_required",
			"A template needs a cloud account: its cluster is shaped for that account's cloud.",
			'Pass cloud_account, from list_resources({kind: "cloud_identity"}).',
		);
	}
	// The create checks the region too (lib/projects/create.ts, the same function); here it is
	// answered at its own argument, before any scan is read.
	const unknownRegion = regionProblem(region, provider);
	if (unknownRegion) {
		return argumentProblem(
			"/region",
			"region_unknown",
			unknownRegion.message,
			provider ? `Pass one of: ${unknownRegion.valid.join(", ")}.` : "Pass a region of the cloud you will connect.",
		);
	}
	if (scans !== undefined) {
		const notFound = argumentProblem(
			"/from_scans",
			"scan_not_found",
			"A scan in from_scans is not one this connection can use.",
			"Pass the job ids scan_repo returned for scans you started, of repositories the organization's GitHub App can read.",
		);
		if (!scans.every((id) => UUID.test(id))) return notFound;
		const proposal = await deps.scansProposal(scans);
		if (proposal === null) return notFound;
		if (proposal.state === "scanning") {
			return argumentProblem("/from_scans", "scan_running", "A scan in from_scans is still running.", "Call wait_for_job for each scan, then create again.");
		}
		if (proposal.state === "failed") {
			return argumentProblem(
				"/from_scans",
				"scan_failed",
				"The scans in from_scans could not be turned into a proposal.",
				"Scan the repositories again with scan_repo, or create without from_scans.",
			);
		}
	}
	const plan = buildCreate({
		source: template ?? (scans !== undefined ? "import" : "blank"),
		name: input.name,
		provider: provider ?? "aws",
		identityId: account ?? "",
		region,
		repos: (scans ?? []).map((scanJobId) => ({ repoUrl: "", ref: "", scanJobId })),
		attemptId: "",
	});
	return {
		ok: true,
		design: { ...plan.input },
		attach: plan.attach
			? { jobIds: plan.attach.scanJobIds, identityId: plan.attach.identityId, region: plan.attach.region }
			: null,
	};
}

/** The design tool handlers, over `deps`. */
export function createDesignHandlers(deps: DesignDeps): Record<DesignToolName, HandledTool> {
	return {
		validate_design: served(EXTERNAL_TOOLS.validate_design, async ({ design }) => {
			const result = validateDesign(design);
			return result.ok ? { valid: true, errors: [] } : { valid: false, errors: result.errors };
		}),

		apply_design_patch: served(EXTERNAL_TOOLS.apply_design_patch, async (input, ctx) => {
			const { project_id: projectId, environment_id: environmentId, base_revision: baseRevision } = input;
			const keyHash = deps.keyHash(ctx.actor, input.idempotency_key);
			// The read authorizes the caller for the project before anything else about it is read.
			const design = await deps.readDesign(projectId, environmentId);
			const repeated = await deps.findKeyedWrite(ctx.actor, projectId, keyHash);
			if (repeated !== null) {
				return { status: "applied" as const, revision: repeated, current_revision: null, errors: [], pull_request_url: null };
			}
			const current = await deps.designRevision(ctx.actor, projectId, environmentId);
			if (current !== baseRevision) {
				return { status: "conflict" as const, revision: null, current_revision: current, errors: [], pull_request_url: null };
			}
			const patched = applyJsonPatch(z.json().parse(JSON.parse(JSON.stringify(design))), input.patch);
			const invalid = (errors: DesignProblem[]) => ({
				status: "invalid" as const,
				revision: null,
				current_revision: null,
				errors,
				pull_request_url: null,
			});
			if (!patched.ok) return invalid([patched.problem]);
			const validated = validateDesign(patched.document);
			if (!validated.ok) return invalid(validated.errors);
			const written = await deps.writeDesign({ projectId, environmentId, design: validated.design, keyHash });
			if (!written.ok) return invalid([writeRefusal("", written.error)]);
			const revision = (await deps.findKeyedWrite(ctx.actor, projectId, keyHash)) ?? (await deps.designRevision(ctx.actor, projectId, environmentId));
			return { status: "applied" as const, revision, current_revision: null, errors: [], pull_request_url: null };
		}),

		create_project: served(EXTERNAL_TOOLS.create_project, async (input, ctx) => {
			const keyReused: DesignProblem = {
				path: "/idempotency_key",
				code: "idempotency_key_reused",
				message: "This idempotency key was already used for a different create request.",
				fix: "Send a new idempotency key for a new request, or repeat the first request unchanged.",
			};
			const keyHash = deps.keyHash(ctx.actor, input.idempotency_key);
			const invalid = (errors: DesignProblem[]) => ({
				status: "invalid" as const,
				project_id: null,
				revision: null,
				slug: null,
				url: null,
				environment_ids: [],
				proposal_id: null,
				errors,
			});
			/** The answer for a project this request made: now, or the first time its key was sent. Read only. */
			const answer = async (projectId: string, revision: number) => {
				const scans = input.design === undefined && input.from_scans ? [...new Set(input.from_scans.map((id) => id.toLowerCase()))].sort() : null;
				const made = await deps.createdProject(ctx.actor, projectId, scans);
				return {
					status: "created" as const,
					project_id: projectId,
					revision,
					slug: made.slug,
					url: made.slug && made.orgSlug ? new URL(projectHref(made.orgSlug, made.slug), ctx.appOrigin).toString() : null,
					environment_ids: made.environmentIds,
					proposal_id: made.proposalId,
					errors: [],
				};
			};
			// A key is bound to the WHOLE request it was first sent with, not to the name, and it is
			// looked up FIRST: a repeat of the same request is answered with what the first call made,
			// and nothing is checked, read from a scan or attached again, so a repeat after the account or
			// a scan has gone, or after the proposal was set aside, still gets the first answer. The same
			// key with any other request is refused, never treated as new. A row from before request
			// hashes were recorded is matched on its name, which is all it recorded, and only for a
			// design call: a shorthand call never matches one.
			const requestHash = deps.requestHash(createRequestShape(input));
			const keyed = await deps.findKeyedCreate(ctx.actor, keyHash);
			if (keyed !== null) {
				const sameRequest =
					keyed.requestHash === null
						? !isShorthand(input) && keyed.projectName.toLowerCase() === input.name.trim().toLowerCase()
						: keyed.requestHash === requestHash;
				if (sameRequest) return answer(keyed.projectId, keyed.revision);
				return invalid([keyReused]);
			}
			const request = await createRequest(input, deps);
			if (!request.ok) return invalid([request.problem]);
			const existing = await deps.findProjectByName(ctx.actor, input.name);
			if (existing !== null) {
				return invalid([
					{
						path: "/name",
						code: "name_taken",
						message: `A project named ${input.name.trim()} already exists in this organization.`,
						fix: "Choose another name.",
					},
				]);
			}
			// The name argument is the project's name; the design's own, if any, is replaced by it.
			const project = isRecord(request.design.project) ? request.design.project : {};
			const validated = validateDesign({ ...request.design, project: { ...project, project_name: input.name } });
			if (!validated.ok) return invalid(validated.errors);
			const made = await deps.createProject({ design: validated.design, keyHash, requestHash });
			if (!made.ok && "keyReused" in made) return invalid([keyReused]);
			if (!made.ok && "field" in made) return invalid([{ path: "/region", code: "region_unknown", message: made.error, fix: null }]);
			if (!made.ok) return invalid([writeRefusal("", made.error)]);
			const { projectId } = made.value;
			// The scans' proposal is attached once, here. The project stays when the attach fails: the
			// answer then says proposal_id null, and so does every replay.
			if (request.attach) {
				try {
					await deps.attachScans({ projectId, ...request.attach });
				} catch (err) {
					log.warn("create_project: the scans' proposal was not attached", { project_id: projectId, error: String(err) });
				}
			}
			return answer(projectId, (await deps.findKeyedWrite(ctx.actor, projectId, keyHash)) ?? 0);
		}),

		create_environment: served(EXTERNAL_TOOLS.create_environment, async (input, ctx) => {
			const { project_id: projectId, ...fields } = input;
			// The CLI route's own body schema: it normalizes the name to the stored slug and refuses a
			// name or namespace the server would never accept, each as data the caller can fix.
			const parsed = addEnvironmentBody.safeParse(fields);
			if (!parsed.success) {
				return {
					status: "invalid" as const,
					environment: null,
					errors: parsed.error.issues.map((issue) => ({
						path: formatPointer(issue.path.map(String)),
						code: issue.code,
						message: issue.message,
						fix: null,
					})),
				};
			}
			const outcome = await deps.createEnvironment(ctx.actor, projectId, parsed.data);
			if ("status" in outcome) {
				if (outcome.status === "not_found") {
					throw new McpToolRefusal("not_found", "No project with that id is visible to this connection.");
				}
				return { status: "exists" as const, environment: outcome.environment, errors: [] };
			}
			if (!outcome.ok) {
				return {
					status: "invalid" as const,
					environment: null,
					errors: [{ path: REFUSAL_PATH[outcome.reason], code: outcome.reason, message: outcome.message, fix: null }],
				};
			}
			return { status: "created" as const, environment: outcome.environment, errors: [] };
		}),

		open_change_pull_request: served(EXTERNAL_TOOLS.open_change_pull_request, async (input, ctx) => {
			const result = await deps.openChangePullRequest(ctx.actor, input.project_id, { openedVia: mcpOpenedVia(ctx.actor) });
			if (!result.ok) {
				return {
					status: "refused" as const,
					job_id: null,
					branch: null,
					pull_request_url: null,
					pull_request_number: null,
					conflict: null,
					reason: result.reason,
					names: result.kinds,
					message: result.hint ? `${result.message} ${result.hint}` : result.message,
				};
			}
			return {
				status: result.state,
				job_id: result.jobId,
				branch: result.branch,
				pull_request_url: result.pullRequest?.url ?? null,
				pull_request_number: result.pullRequest?.number ?? null,
				conflict: result.pullRequest?.conflict ?? null,
				reason: null,
				names: [],
				message: null,
			};
		}),
	};
}
