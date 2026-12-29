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
	}): Promise<DesignWriteResult<{ projectId: string }> | { ok: false; error: string; keyReused: true }>;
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
				errors,
			});
			// A key is bound to the WHOLE request it was first sent with, not to the name: a repeat of the
			// same request is answered with what it made, and the same key with any other request is
			// refused, never treated as new. A row from before request hashes were recorded is matched
			// on its name, which is all it recorded.
			const requestHash = deps.requestHash({ name: input.name.trim(), design: input.design });
			const keyed = await deps.findKeyedCreate(ctx.actor, keyHash);
			if (keyed !== null) {
				const sameRequest =
					keyed.requestHash === null
						? keyed.projectName.toLowerCase() === input.name.trim().toLowerCase()
						: keyed.requestHash === requestHash;
				if (sameRequest) {
					return { status: "created" as const, project_id: keyed.projectId, revision: keyed.revision, errors: [] };
				}
				return invalid([keyReused]);
			}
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
			const project = isRecord(input.design.project) ? input.design.project : {};
			const validated = validateDesign({ ...input.design, project: { ...project, project_name: input.name } });
			if (!validated.ok) return invalid(validated.errors);
			const created = await deps.createProject({ design: validated.design, keyHash, requestHash });
			if (!created.ok && "keyReused" in created) return invalid([keyReused]);
			if (!created.ok) return invalid([writeRefusal("", created.error)]);
			const { projectId } = created.value;
			const revision = (await deps.findKeyedWrite(ctx.actor, projectId, keyHash)) ?? 0;
			return { status: "created" as const, project_id: projectId, revision, errors: [] };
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
