// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { z } from "zod";
import { CORE_TOOLS } from "@/lib/ai/mcp/domains/core/tools";
import { HANDOFF_TOOLS } from "@/lib/ai/mcp/domains/handoff/contract";
import { PROJECTS_TOOLS } from "@/lib/ai/mcp/domains/projects/contract";
import { ENVIRONMENTS_TOOLS } from "@/lib/ai/mcp/domains/environments/contract";
import { DEPLOYMENTS_TOOLS } from "@/lib/ai/mcp/domains/deployments/contract";
import { LOGS_TOOLS } from "@/lib/ai/mcp/domains/logs/contract";
import { METRICS_TOOLS } from "@/lib/ai/mcp/domains/metrics/contract";
import { ACTIVITY_TOOLS } from "@/lib/ai/mcp/domains/activity/contract";
import { UPGRADES_TOOLS } from "@/lib/ai/mcp/domains/upgrades/contract";
import { BACKUPS_TOOLS } from "@/lib/ai/mcp/domains/backups/contract";
import { DRIFT_TOOLS } from "@/lib/ai/mcp/domains/drift/contract";
import { ACCESS_GROUP } from "@/lib/ai/mcp/identity/contract";
import { isDeniedToolName } from "@/lib/ai/tools/registry";

/**
 * The EXTERNAL tool contract: the tools an outside agent is offered over the remote MCP server,
 * declared as data — name, input and output schema, the four MCP annotations, the scope a token
 * needs, and the group a `?features=` URL selects.
 *
 * WHERE THE TOOLS ARE DECLARED. Since the beta seams change (#10663) each tool is declared in its
 * domain's module, `lib/ai/mcp/domains/<domain>/`: the core tools and the access group in
 * `domains/core/tools.ts` (their shared schema pieces in `domains/core/schemas.ts`), the kinds
 * `list_resources` and `get_resource` serve composed in `domains/kinds.ts`, and every other domain in
 * its own `contract.ts`. This file composes them into `EXTERNAL_TOOLS` in a fixed order — the core
 * tools first, exactly as they were listed before the split — and holds the rules every tool is
 * checked against. A domain lane edits its own directory, never this file.
 *
 * WHAT THIS FILE IS NOT. It registers nothing and holds no handler. The server
 * (`lib/ai/mcp/server.ts`) lists the declared tools below, each served by its handler
 * (`HANDLED_TOOL_NAMES` in `lib/ai/mcp/handlers.ts`: reads.ts, design.ts and handlers.ts). Each read
 * tool below names, in `replaces`, the in-app tools its handler answers through, and
 * `tests/lib/ai/mcp/surface.test.ts` fails when the union of those lists stops being exactly the set
 * of the in-app external projection (`buildExternalAgentTools()`) — so a tool added to, or removed
 * from, that projection has to be given a place here in the same change.
 *
 * Protocol facts are from the MCP specification, revision 2026-07-28 (`server/tools` and the schema
 * reference), read on 2026-11-17:
 *
 *   - All four annotations are hints with defaults that are wrong for most tools here when left
 *     out: `readOnlyHint` false, `destructiveHint` TRUE, `idempotentHint` false, `openWorldHint`
 *     TRUE. Every tool therefore states all four. `destructiveHint` and `idempotentHint` are
 *     "meaningful only when `readOnlyHint == false`"; a read-only tool still states them, as the
 *     values a client that ignores that sentence should read.
 *   - Annotations are not a control. A client "MUST consider tool annotations to be untrusted
 *     unless they come from trusted servers", and none is required to act on them. The scope and
 *     the approval record are what bound a call; nothing here does.
 *   - `inputSchema` has `type: "object"` at its root. `outputSchema` may be any JSON Schema in this
 *     revision; every one here is an object at the root anyway, which earlier revisions required.
 *   - The tool list "MAY vary by the authorization presented on the request", which is what lets
 *     `selectExternalTools` drop tools a token's scopes cannot call. It SHOULD be returned in a
 *     deterministic order; declaration order below is that order.
 *   - A tool name SHOULD be 1 to 128 characters of `A-Z a-z 0-9 _ - .`.
 */

/** The scopes an agent token can carry, narrowest first. A scope is a ceiling on the caller's own
 *  grants, never a grant; `apply` and `destroy` unlock only the REQUEST for an approval. */
export const AGENT_SCOPES = ["read", "design", "plan", "apply", "destroy"] as const;

/** One scope an agent token can carry. */
export type AgentScope = (typeof AGENT_SCOPES)[number];

/** The tool groups a `?features=` URL parameter selects between. */
export const TOOL_GROUPS = [
	"resources",
	"catalog",
	"docs",
	"usage",
	"design",
	"scan",
	"operations",
	"jobs",
	"feedback",
	ACCESS_GROUP,
] as const;

/** One `?features=` tool group. */
export type ToolGroup = (typeof TOOL_GROUPS)[number];

/** The `?features=` word that names every group, so every tool the token's scopes allow is listed. */
export const ALL_FEATURES = "all";

/**
 * When a tool is listed.
 *
 *   - `default`: on every connection whose scopes allow it. A connection that names no `?features=` is
 *     listed only these, so a cold agent reads a short list (A-20: at most 30 for an organization with
 *     no SSO or SCIM; `DEFAULT_LIST_LIMIT`).
 *   - `on_request`: only when the MCP URL names the tool's group in `?features=` (or `all`). The tool is
 *     not called on the golden path; the server instructions say how to list it.
 *
 * The `access` group is the one exception, decided per organization rather than per tool: it is
 * listed by default to an organization that uses SSO or SCIM (`SurfaceQuery.identityGovernance`).
 */
export type ToolListing = "default" | "on_request";

/** The most tools a connection that names no `?features=` may be listed (A-20, Z-11). */
export const DEFAULT_LIST_LIMIT = 30;

/**
 * What a tool does to the account. `write` tools are the ones `?readonly` removes. `meta` is a tool
 * that neither reads nor changes the account (feedback), so it needs no scope and survives
 * `?readonly`.
 */
export type ToolKind = "read" | "write" | "meta";

/** The four MCP tool annotations, all required here (see the header for the protocol defaults). */
export interface ExternalToolAnnotations {
	readOnlyHint: boolean;
	destructiveHint: boolean;
	idempotentHint: boolean;
	openWorldHint: boolean;
}

/** One declared external tool. */
export interface ExternalToolContract {
	/** Human-readable name for client UIs, unique, at most `TOOL_TITLE_MAX` characters. The server
	 *  sends it both as the tool's `title` and as `annotations.title` (`advertisedTitles`). */
	title: string;
	/** What the model reads to decide when to call the tool. */
	description: string;
	kind: ToolKind;
	/** The scope a token must carry to see and call the tool; `null` only for a `meta` tool. */
	scope: AgentScope | null;
	group: ToolGroup;
	annotations: ExternalToolAnnotations;
	inputSchema: z.ZodObject;
	outputSchema: z.ZodObject;
	/** The in-app tools (`lib/ai/tools/registry.ts` names) this tool stands for on the external
	 *  surface. Empty for a tool with no in-app counterpart served over MCP today. */
	replaces: readonly string[];
	/** When the tool is listed (see {@link ToolListing}). Absent means `default`, so a new tool counts
	 *  against {@link DEFAULT_LIST_LIMIT} until someone decides otherwise. */
	listing?: ToolListing;
}

/** The slice of a tool the contract rules are checked against. Scope and annotations are optional
 *  so that a candidate missing them can be handed to `toolContractViolations` and refused. */
export interface ToolContractCandidate {
	kind: ToolKind;
	scope?: AgentScope | null;
	annotations?: Partial<ExternalToolAnnotations>;
}

// ── the composed surface ──────────────────────────────────────────────────────────────────────────

/**
 * The external tool surface, in the order it is listed to a client: the core domain's tools (the 28
 * core tools, then the 20 tools of the access group), then each other domain's, in the fixed order
 * below.
 *
 * Of the 29 core tools, sixteen survive `?readonly` (the fourteen reads, `send_feedback` and
 * `list_more_tools`); thirteen are writes. Twenty-three are listed by default; the other six are
 * `on_request` (core/tools.ts says which and why). Listed or not, each is callable by name.
 */
export const EXTERNAL_TOOLS = {
	...CORE_TOOLS,
	...HANDOFF_TOOLS,
	...PROJECTS_TOOLS,
	...ENVIRONMENTS_TOOLS,
	...DEPLOYMENTS_TOOLS,
	...LOGS_TOOLS,
	...METRICS_TOOLS,
	...ACTIVITY_TOOLS,
	...UPGRADES_TOOLS,
	...BACKUPS_TOOLS,
	...DRIFT_TOOLS,
} satisfies Record<string, ExternalToolContract>;

export { LIST_ITEM_SCHEMAS, RESOURCE_SCHEMAS } from "@/lib/ai/mcp/domains/kinds";
export { USAGE_SCHEMAS } from "@/lib/ai/mcp/domains/core/kinds";

/** The name of a declared external tool. */
export type ExternalToolName = keyof typeof EXTERNAL_TOOLS;

/** A declared tool together with the name it is registered under. */
export interface NamedExternalTool extends ExternalToolContract {
	name: string;
}

/** The longest title a tool may have, in characters. Our limit, not the protocol's: a title is a label. */
export const TOOL_TITLE_MAX = 40;

/**
 * A tool's title in the two places a client may read it: the tool's own `title` (revision 2025-06-18
 * and later) and `annotations.title` (2025-03-26, and the Claude Connectors Directory). Both come
 * from the contract's one `title`, which is why `ExternalToolAnnotations` has no title of its own.
 */
export function advertisedTitles(tool: Pick<ExternalToolContract, "title" | "annotations">): {
	title: string;
	annotations: ExternalToolAnnotations & { title: string };
} {
	return { title: tool.title, annotations: { title: tool.title, ...tool.annotations } };
}

/** Every declared tool with its name, in listing order. */
export function listExternalTools(): NamedExternalTool[] {
	return Object.entries<ExternalToolContract>(EXTERNAL_TOOLS).map(([name, tool]) => ({
		name,
		...tool,
	}));
}

// ── the rules a tool must satisfy ─────────────────────────────────────────────────────────────────

const TOOL_NAME_PATTERN = /^[A-Za-z0-9_.-]{1,128}$/;
const HINTS = ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"] as const;
const WRITE_SCOPES: readonly (AgentScope | null | undefined)[] = [
	"design",
	"plan",
	"apply",
	"destroy",
];

/**
 * Lists every contract rule a tool breaks; an empty list means it may be registered.
 *
 * The rules: a name the protocol allows and the denylist does not refuse; all four annotations
 * stated; a `read` tool carries the `read` scope and says it is read-only; a `write` tool carries
 * one of the four write scopes and does not say it is read-only; a `meta` tool carries no scope.
 */
export function toolContractViolations(name: string, tool: ToolContractCandidate): string[] {
	const violations: string[] = [];
	if (!TOOL_NAME_PATTERN.test(name)) {
		violations.push("name must be 1 to 128 characters of A-Z a-z 0-9 _ - .");
	}
	if (isDeniedToolName(name)) {
		violations.push("name is on the AI tool denylist");
	}
	const missing = HINTS.filter((hint) => typeof tool.annotations?.[hint] !== "boolean");
	if (missing.length > 0) {
		violations.push(`annotations must state ${missing.join(", ")}`);
	}
	const readOnly = tool.annotations?.readOnlyHint;
	if (tool.kind === "read") {
		if (tool.scope !== "read") violations.push("a read tool must require the read scope");
		if (readOnly === false) violations.push("a read tool must not set readOnlyHint to false");
	}
	if (tool.kind === "write") {
		if (!WRITE_SCOPES.includes(tool.scope)) {
			violations.push("a write tool must require one of design, plan, apply, destroy");
		}
		if (readOnly === true) violations.push("a write tool must not set readOnlyHint to true");
	}
	if (tool.kind === "meta" && tool.scope != null) {
		violations.push("a meta tool must not require a scope");
	}
	return violations;
}

// ── URL scoping ───────────────────────────────────────────────────────────────────────────────────

/** What the MCP URL's query string asks for. */
export interface SurfaceQuery {
	/** `?readonly`: remove every write tool from the list. */
	readonly: boolean;
	/** `?project=<id>`: pin every call to one project. It narrows the token's project list and
	 *  never widens it. It does not change which tools are listed. */
	projectId: string | null;
	/** `?features=a,b`: list every tool of these groups, `on_request` ones included (`all` names every
	 *  group). `null`, no parameter, means the default list: every `default` tool. */
	features: ToolGroup[] | null;
	/**
	 * Not from the URL: whether the connection's organization uses SSO or SCIM. Only then does the
	 * default list carry the `access` group (A-20). The route reads it for each request
	 * (app/api/mcp/route.ts); `parseSurfaceQuery` leaves it out. Absent reads as false: a caller that
	 * did not ask is given the shorter list, never the longer one.
	 */
	identityGovernance?: boolean;
}

/** A parsed query, or the reason it was refused. */
export type SurfaceQueryResult =
	| { ok: true; query: SurfaceQuery }
	| { ok: false; error: string };

const featuresSchema = z.array(z.enum([...TOOL_GROUPS, ALL_FEATURES])).min(1);

/**
 * Reads the URL-scoping parameters off the MCP URL.
 *
 * `readonly` is on when the parameter is present with any value other than `false` or `0`, so the
 * bare `?readonly` works. An unknown group in `features`, or an empty `features` or `project`, is
 * refused rather than ignored: a mistyped narrowing that silently listed everything would read as
 * a narrowing that worked. `all` names every group.
 */
export function parseSurfaceQuery(params: URLSearchParams): SurfaceQueryResult {
	const readonlyParam = params.get("readonly");
	const readonly = readonlyParam !== null && readonlyParam !== "false" && readonlyParam !== "0";

	const projectId = params.get("project");
	if (projectId !== null && projectId.trim() === "") {
		return { ok: false, error: "project must name a project id." };
	}

	const featuresParam = params.get("features");
	if (featuresParam === null) {
		return { ok: true, query: { readonly, projectId, features: null } };
	}
	const parsed = featuresSchema.safeParse(
		featuresParam
			.split(",")
			.map((part) => part.trim())
			.filter((part) => part.length > 0),
	);
	if (!parsed.success) {
		return {
			ok: false,
			error: `features must be a comma-separated list of: ${[...TOOL_GROUPS, ALL_FEATURES].join(", ")}.`,
		};
	}
	const features: ToolGroup[] = parsed.data.includes(ALL_FEATURES)
		? [...TOOL_GROUPS]
		: TOOL_GROUPS.filter((group) => parsed.data.includes(group));
	return { ok: true, query: { readonly, projectId, features } };
}

/**
 * Whether `tool` is on the list a connection that names no `?features=` reads: a `default` tool, except
 * that the `access` group is listed only to an organization that uses SSO or SCIM.
 */
export function inDefaultList(tool: Pick<ExternalToolContract, "group" | "listing">, identityGovernance: boolean): boolean {
	if (tool.group === ACCESS_GROUP) return identityGovernance;
	return (tool.listing ?? "default") === "default";
}

/**
 * The tools to list for a request: the declared tools, minus writes under `readonly`, minus what the
 * URL did not ask for (with no `?features=`, every tool off the default list; with it, every group it
 * did not name), minus tools whose scope the token does not carry. A `meta` tool needs no scope.
 * Listing order is declaration order.
 *
 * This decides what is LISTED, nothing more. What a connection may CALL is
 * {@link callableExternalTools}: with no `?features=` it is every declared tool the scopes allow
 * (`?readonly` aside), listed or not, exactly as before the default list was shortened. A handler still
 * checks the scope on every call.
 */
export function selectExternalTools(selection: {
	query: SurfaceQuery;
	scopes: readonly AgentScope[];
}): NamedExternalTool[] {
	const { query, scopes } = selection;
	return listExternalTools().filter(
		(tool) =>
			!(query.readonly && tool.kind === "write") &&
			(query.features === null ? inDefaultList(tool, query.identityGovernance === true) : query.features.includes(tool.group)) &&
			(tool.scope === null || scopes.includes(tool.scope)),
	);
}

/**
 * The tools a connection's server registers: every declared tool except writes under `?readonly` and
 * tools whose scope the token does not carry, whatever the URL's groups. A call to one outside
 * {@link callableExternalTools} is answered with the `feature_not_selected` refusal, which tells the
 * agent what a person changes; a tool not registered at all is answered "not found" by the SDK.
 */
export function registeredExternalTools(selection: {
	query: SurfaceQuery;
	scopes: readonly AgentScope[];
}): NamedExternalTool[] {
	return selectExternalTools({ query: { ...selection.query, features: [...TOOL_GROUPS] }, scopes: selection.scopes });
}

/**
 * The tools a connection may call. With no `?features=`, every registered tool: the default list
 * shortens what is LISTED, never what is callable, so a connector installed before the list was
 * shortened (a cached list, saved instructions) keeps working. With `?features=`, only the named groups:
 * that narrowing is the operator's own.
 */
export function callableExternalTools(selection: {
	query: SurfaceQuery;
	scopes: readonly AgentScope[];
}): NamedExternalTool[] {
	return selection.query.features === null ? registeredExternalTools(selection) : selectExternalTools(selection);
}

// ── the reference table in TOOLS.md ───────────────────────────────────────────────────────────────

/** `true`/`false` as the single letter the reference table uses. */
function flag(value: boolean): string {
	return value ? "T" : "F";
}

/**
 * Renders the external tool table that `lib/ai/TOOLS.md` carries between its
 * `external-tools` markers. The test compares the file to this output, so the document is
 * regenerated from the contract rather than kept in step by hand.
 *
 * The `access` group is left out: each of its features documents its tools on its own CLI reference
 * page (apps/docs reference/cli/identity/), so adding one never edits this shared document.
 */
export function renderToolTable(): string {
	const rows = listExternalTools()
		.filter((tool) => tool.group !== ACCESS_GROUP)
		.map((tool) => {
			const hints = HINTS.map((hint) => flag(tool.annotations[hint])).join("/");
			const replaces = tool.replaces.length > 0 ? tool.replaces.map((n) => `\`${n}\``).join(", ") : "—";
			return `| \`${tool.name}\` | ${tool.title} | ${tool.scope ?? "—"} | ${tool.kind} | ${tool.group} | ${hints} | ${replaces} |`;
		});
	return [
		"| Tool | Title | Scope | Kind | Group | Hints (read-only/destructive/idempotent/open-world) | In-app tools it stands for |",
		"|---|---|---|---|---|---|---|",
		...rows,
	].join("\n");
}
