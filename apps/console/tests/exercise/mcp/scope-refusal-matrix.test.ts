// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// The token and scope refusal matrix of the remote MCP route (product exercise PX-L4, #9382; wave spec
// §4.3, "Refusal matrix"), in process. The nightly asks the token half again over real HTTP against a
// running console (scripts/exercise/mcp-matrix.mjs).
//
// THE MATRIX. {no token, expired, revoked, another org's, project-scoped to another project, valid} ×
// {each scope set: read, design, plan, apply, destroy, all of them; and the two a token can carry that
// grant nothing: `access` alone, and OIDC scopes alone} × {no narrowing, `?readonly`, each
// `?features=` group, both together} × every declared tool, listed and then called.
//
// ASSERTED, per cell:
//   · a refused token is refused at HTTP — 401 or 403, with a reason — for the listing and for every
//     call, and nothing is reached or recorded (no actor, so no row);
//   · a valid token's listing is exactly the tools its scopes and the URL allow (oracle: each tool's
//     declared kind, group and scope, read from the contract);
//   · the listing and the call agree: a listed tool, called with valid arguments, reaches its handler;
//     with no `?features=`, so does a tool the default list leaves out, called by name (the list is
//     what is listed, not what is callable); a tool outside the groups a `?features=` names is refused
//     by the server (`feature_not_selected`); a tool the scopes or `?readonly` take away is refused by
//     name and reaches nothing;
//   · every call is recorded once in agent_tool_calls by the REAL recorder (lib/ai/mcp/call-log.ts,
//     #9453): a reached one as `refused` with the handler's code, a refused one with why
//     (read_only_connection, feature_not_selected, insufficient_scope) — and no row carries an argument;
//   · refusals are recorded under a per-credential budget: past it, ONE `refusals_capped` row.
//
// WHAT IS REAL. The route, the actor resolution (lib/ai/mcp/actor.ts) over stood-in grant, membership
// and kill-switch reads, the SDK, buildMcpServer and the declared contract. WHAT IS STOOD IN. The
// OAuth library's own token check (no token / expired: the nightly measures the real one), and the tool
// handlers (tests/exercise/mcp/stand-ins.ts), which refuse with `px_reached` once a call gets past
// every check; the database the recorder inserts into, and the rate-limit store (an in-memory count).

import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentGrant, GrantBinding } from "@/lib/agents/grant-binding";

const state = vi.hoisted(() => {
	/** Bearer → verified claims. A bearer not in the map is an expired or forged token. */
	const tokens = new Map<string, Record<string, unknown>>();
	/** OAuth client id → the person's grant binding to it. */
	const grants = new Map<string, GrantBinding>();
	/** Every agent_tool_calls row the real recorder inserted. */
	const records: Array<{ [key: string]: unknown }> = [];
	/** Hits per rate-limit key; reset per test. */
	const hits = new Map<string, number>();
	return { tokens, grants, records, hits };
});

/** The 401 the OAuth library answers a missing or unverifiable bearer with (stood in; see header). */
function libraryUnauthorized(error: string): Response {
	return new Response(JSON.stringify({ error }), {
		status: 401,
		headers: {
			"content-type": "application/json",
			"www-authenticate": `Bearer error="invalid_token", resource_metadata="https://alethialabs.io/.well-known/oauth-protected-resource/api/mcp"`,
		},
	});
}

vi.mock("@better-auth/mcp", () => ({
	mcp: vi.fn(() => ({ id: "mcp" })),
	requireMcpAuth:
		(_auth: unknown, handler: (req: Request, claims: Record<string, unknown>) => Promise<Response>) =>
		async (req: Request) => {
			const header = req.headers.get("authorization");
			if (header === null || !header.startsWith("Bearer ")) return libraryUnauthorized("A bearer token is required.");
			const claims = state.tokens.get(header.slice("Bearer ".length));
			if (claims === undefined) return libraryUnauthorized("The access token is expired or invalid.");
			return handler(req, claims);
		},
}));
vi.mock("@/lib/auth", () => ({ auth: {}, mcpResourceUrl: "https://alethialabs.io/api/mcp" }));
vi.mock("@/lib/billing/ai-guard", () => ({ isAiSurfaceEnabled: vi.fn(async () => true) }));
vi.mock("@/lib/enterprise", () => ({ getEnterprise: () => null }));

// The reads behind the REAL resolveMcpActor: the grant, the person's membership, the kill switch.
vi.mock("@/lib/agents/grant-binding", () => ({
	readGrantBinding: vi.fn(async (_userId: string, clientId: string) => state.grants.get(clientId) ?? { kind: "none" }),
	releaseUngrantedConsent: vi.fn(async () => undefined),
}));
vi.mock("@/lib/auth/scope", () => ({
	// The person is an active member of org-granted only; any other org falls back to their personal one.
	getActiveScope: vi.fn(async (userId: string, orgId?: string) => ({
		userId,
		orgId: orgId === "org-granted" ? orgId : "org-personal",
	})),
}));
vi.mock("@/lib/approvals/context", () => ({ readAgentPolicy: vi.fn(async () => ({ agentAccessEnabled: true })) }));
vi.mock("@/lib/db", () => ({
	getServiceDb: vi.fn(),
	withScope: vi.fn(async (_scope: unknown, fn: (tx: unknown) => unknown) => fn({})),
	// recordToolCall's insert, captured.
	withActorScope: vi.fn(async (_actor: unknown, fn: (tx: unknown) => unknown) =>
		fn({
			insert: () => ({
				values: async (row: { [key: string]: unknown }) => {
					state.records.push(row);
				},
			}),
		}),
	),
}));
vi.mock("@/lib/rate-limit", () => ({
	checkRateLimit: vi.fn(async (key: string, limit: number) => {
		const hits = (state.hits.get(key) ?? 0) + 1;
		if (hits > limit) return { ok: false, remaining: 0 };
		state.hits.set(key, hits);
		return { ok: true, remaining: limit - hits };
	}),
}));

// The real server, with stand-in handlers; calls are recorded by the real recorder.
vi.mock("@/lib/ai/mcp/server", async () => {
	const actual = await vi.importActual<typeof import("@/lib/ai/mcp/server")>("@/lib/ai/mcp/server");
	const { matrixHandlers } = await import("./stand-ins");
	return {
		...actual,
		buildMcpServer: (ctx: Parameters<typeof actual.buildMcpServer>[0]) =>
			actual.buildMcpServer({ ...ctx, handlers: matrixHandlers("refuse") }),
	};
});

// What the real server module imports and nothing here reaches.
vi.mock("@/lib/ai/mcp/read-deps", () => ({ defaultReadDeps: {} }));
vi.mock("@/lib/ai/mcp/design-deps", () => ({ defaultDesignDeps: {} }));
vi.mock("@/lib/ai/mcp/feedback", () => ({ sendAgentFeedback: vi.fn() }));
vi.mock("@/app/server/actions/projects", () => ({ planProject: vi.fn(), provisionProject: vi.fn(), destroyProject: vi.fn() }));
vi.mock("@/app/server/actions/jobs", () => ({ cancelJob: vi.fn() }));
vi.mock("@/app/server/actions/scanner", () => ({ scanRepo: vi.fn() }));
vi.mock("@/lib/rpc/procedures/jobs", () => ({ readJobStatus: vi.fn() }));
vi.mock("@/lib/ai/mcp/domains/core/facts", () => ({ readJobProgress: vi.fn(), readCloudAccountState: vi.fn() }));
vi.mock("@/lib/ai/mcp/approval-store", () => ({
	findOwnApproval: vi.fn(),
	requestOwnApproval: vi.fn(),
	readOwnOrgApproval: vi.fn(),
	destroyPlanFor: vi.fn(),
}));
vi.mock("@/lib/ai/mcp/job-logs", () => ({ readJobLogPage: vi.fn() }));

import { unknownArguments } from "@/lib/ai/mcp/portable-schema";
import { AGENT_SCOPES, type AgentScope, inDefaultList, listExternalTools, type NamedExternalTool, TOOL_GROUPS } from "@/lib/ai/mcp/surface";
import { MCP_URL, listedTools, outcomeOf, refusalReason, rpc } from "./route-client";
import { ARGUMENT_SENTINEL, generateValid, isJsonObject, type JsonValue, seededRandom } from "./schema-gen";
import { REACHED_CODE, reached } from "./stand-ins";

const DECLARED = listExternalTools();

/** The scope sets a token is minted with. Each grant gives the same scopes the token carries. */
const SCOPE_SETS: ReadonlyArray<{ label: string; scopes: readonly AgentScope[] }> = [
	...AGENT_SCOPES.map((scope) => ({ label: scope, scopes: [scope] })),
	{ label: "all", scopes: AGENT_SCOPES },
];

/** One URL narrowing. */
interface Surface {
	label: string;
	query: string;
	readonly: boolean;
	features: readonly string[] | null;
}

/** Every narrowing a valid token is listed and called under. */
const SURFACES: readonly Surface[] = [
	{ label: "plain", query: "", readonly: false, features: null },
	{ label: "readonly", query: "?readonly", readonly: true, features: null },
	...TOOL_GROUPS.map((group) => ({ label: `features=${group}`, query: `?features=${group}`, readonly: false, features: [group] })),
	{ label: "readonly+features=operations,access", query: "?readonly&features=operations,access", readonly: true, features: ["operations", "access"] },
];

/**
 * Why the server does not register `tool` at all, from its declared kind and scope: a write on a
 * `?readonly` connection, or a scope the token lacks. Null when it is registered. The SDK answers a call
 * to an unregistered tool "not found", and the route records why.
 */
function whyUnregistered(tool: NamedExternalTool, scopes: readonly AgentScope[], surface: Surface): string | null {
	if (surface.readonly && tool.kind === "write") return "read_only_connection";
	return tool.scope === null || scopes.includes(tool.scope) ? null : "insufficient_scope";
}

/** Whether `tool` is in the groups the URL selects: with no `?features=`, the default list (A-20). */
function inSelection(tool: NamedExternalTool, surface: Surface): boolean {
	// The default list leaves out the on_request tools and, for an organization with no SSO or SCIM (this
	// one), the access group.
	return surface.features === null ? inDefaultList(tool, false) : surface.features.includes(tool.group);
}

/** Whether `tool` is listed to `scopes` under `surface`. */
function shouldList(tool: NamedExternalTool, scopes: readonly AgentScope[], surface: Surface): boolean {
	return whyUnregistered(tool, scopes, surface) === null && inSelection(tool, surface);
}

/**
 * What a call to `tool` meets: `served` reaches its handler; `outside_features` is refused by the server
 * (`feature_not_selected`) because the URL named groups that leave it out; otherwise the reason it is not
 * registered. The default list governs the LISTING only: with no `?features=`, a registered tool off it
 * is served by name.
 */
function callFate(tool: NamedExternalTool, scopes: readonly AgentScope[], surface: Surface): string {
	const unregistered = whyUnregistered(tool, scopes, surface);
	if (unregistered !== null) return unregistered;
	if (surface.features !== null && !surface.features.includes(tool.group)) return "outside_features";
	return "served";
}

/** The columns an agent_tool_calls row may carry (lib/ai/mcp/call-log.ts). None is an argument. */
const RECORD_COLUMNS = [
	"approval_id",
	"approval_status",
	"client_id",
	"credential",
	"error_class",
	"latency_ms",
	"org_id",
	"outcome",
	"tool",
	"user_id",
];

/** Asserts `rows` is exactly one refused row for `tool` with `reason`, carrying no argument. */
function expectOneRefusedRow(rows: ReadonlyArray<{ [key: string]: unknown }>, tool: string, reason: string): void {
	expect(rows, `${tool}: rows recorded`).toHaveLength(1);
	const row = rows[0] ?? {};
	expect(Object.keys(row).sort(), `${tool}: record columns`).toEqual(RECORD_COLUMNS);
	expect(row.tool, `${tool}: recorded tool`).toBe(tool);
	expect(row.outcome, `${tool}: recorded outcome`).toBe("refused");
	expect(row.error_class, `${tool}: recorded reason`).toBe(reason);
	expect(row.org_id, `${tool}: recorded org`).toBe("org-granted");
	expect(JSON.stringify(row), `${tool}: an argument was recorded`).not.toContain(ARGUMENT_SENTINEL);
}

let mintCounter = 0;

/** Mints a token: its claims, and the grant its client holds. Returns the bearer. */
function mint(scopeClaim: string, grant: GrantBinding): string {
	mintCounter++;
	const clientId = `client-${mintCounter}`;
	const bearer = `px-token-${mintCounter}`;
	state.tokens.set(bearer, { sub: "user-1", azp: clientId, scope: scopeClaim });
	state.grants.set(clientId, grant);
	return bearer;
}

/** A live grant in org-granted with `scopes`, over `projectIds` (null: every project). */
function live(scopes: readonly AgentScope[], projectIds: readonly string[] | null = null): GrantBinding {
	const grant: AgentGrant = { orgId: "org-granted", scopes, projectIds };
	return { kind: "live", grant };
}

/** One valid argument object per tool, found by seed against the tool's own validator. */
const validArgs = new Map<string, { [key: string]: JsonValue }>();

beforeAll(async () => {
	const bearer = mint(`openid ${AGENT_SCOPES.join(" ")}`, live(AGENT_SCOPES));
	const tools = listedTools(await rpc(1, "tools/list", {}, { url: `${MCP_URL}?features=all`, authorization: `Bearer ${bearer}` }));
	if (tools === null) throw new Error("a full-scope token was not answered a tool list");
	for (const listed of tools) {
		const tool = DECLARED.find((t) => t.name === listed.name);
		if (!tool) continue;
		for (let seed = 1; seed <= 200; seed++) {
			const args = generateValid(listed.inputSchema, listed.inputSchema, seededRandom(seed));
			if (isJsonObject(args) && tool.inputSchema.safeParse(args).success && unknownArguments(tool.inputSchema, args).length === 0) {
				validArgs.set(tool.name, args);
				break;
			}
		}
	}
});

beforeEach(() => {
	reached.length = 0;
	state.records.length = 0;
	state.hits.clear();
});

describe("refusal matrix — the denominator", () => {
	it("has valid arguments for every declared tool", () => {
		expect(DECLARED.length).toBeGreaterThanOrEqual(46);
		expect(DECLARED.filter((tool) => !validArgs.has(tool.name)).map((tool) => tool.name)).toEqual([]);
	});
});

/** One token that must be refused at HTTP, with the status and the words its refusal carries. */
interface RefusedToken {
	label: string;
	authorization: (scopes: readonly AgentScope[]) => string | undefined;
	query: string;
	status: number;
	reason: RegExp;
}

const REFUSED_TOKENS: readonly RefusedToken[] = [
	{ label: "no token", authorization: () => undefined, query: "", status: 401, reason: /bearer token is required/i },
	{ label: "expired", authorization: () => "Bearer px-expired-token", query: "", status: 401, reason: /expired or invalid/i },
	{
		label: "revoked",
		authorization: (scopes) => `Bearer ${mint(`openid ${scopes.join(" ")}`, { kind: "revoked" })}`,
		query: "",
		status: 401,
		reason: /disconnected/i,
	},
	{
		label: "another org's",
		authorization: (scopes) =>
			`Bearer ${mint(`openid ${scopes.join(" ")}`, { kind: "live", grant: { orgId: "org-foreign", scopes, projectIds: null } })}`,
		query: "",
		status: 403,
		reason: /not one you are an active member of/i,
	},
	{
		label: "project-scoped to another project",
		authorization: (scopes) => `Bearer ${mint(`openid ${scopes.join(" ")}`, live(scopes, ["proj-a"]))}`,
		query: "?project=proj-b",
		status: 403,
		reason: /not granted the project/i,
	},
];

describe("refusal matrix — tokens that are refused at HTTP", () => {
	const cells = REFUSED_TOKENS.flatMap((token) =>
		SCOPE_SETS.flatMap((set) =>
			[SURFACES[0], SURFACES[1]].flatMap((surface) => (surface ? [{ token, set, surface }] : [])),
		),
	);
	it.each(cells.map((cell): [string, (typeof cells)[number]] => [`${cell.token.label} × ${cell.set.label} × ${cell.surface.label}`, cell]))(
		"%s: the listing and every call are refused with a reason; nothing is reached or recorded",
		async (_label, { token, set, surface }) => {
			const authorization = token.authorization(set.scopes);
			const query = token.query === "" ? surface.query : surface.query === "" ? token.query : `${surface.query}&${token.query.slice(1)}`;
			const url = `${MCP_URL}${query}`;
			const list = await rpc(1, "tools/list", {}, { url, authorization });
			expect(list.status).toBe(token.status);
			expect(refusalReason(outcomeOf(list))).toMatch(token.reason);
			if (list.status === 401) expect(list.headers.get("www-authenticate")).toMatch(/^Bearer /);
			for (const tool of DECLARED) {
				const call = await rpc(2, "tools/call", { name: tool.name, arguments: validArgs.get(tool.name) ?? {} }, { url, authorization });
				expect(call.status, `${tool.name}`).toBe(token.status);
				expect(refusalReason(outcomeOf(call)), `${tool.name}`).toMatch(token.reason);
			}
			expect(reached).toEqual([]);
			expect(state.records).toEqual([]);
		},
	);
});

describe("refusal matrix — tokens whose scopes grant no tool", () => {
	it.each([
		["access alone (not an agent scope)", "openid access"],
		["OIDC scopes alone", "openid profile email"],
	])("%s: 403 insufficient_scope, naming every scope to grant, for the listing and every call", async (_label, claim) => {
		const authorization = `Bearer ${mint(claim, live(AGENT_SCOPES))}`;
		for (const [i, tool] of [null, ...DECLARED].entries()) {
			const answer =
				tool === null
					? await rpc(1, "tools/list", {}, { authorization })
					: await rpc(i, "tools/call", { name: tool.name, arguments: validArgs.get(tool.name) ?? {} }, { authorization });
			expect(answer.status).toBe(403);
			expect(answer.headers.get("www-authenticate")).toMatch(/error="insufficient_scope"/);
			expect(refusalReason(outcomeOf(answer))).toContain(AGENT_SCOPES.join(", "));
		}
		expect(reached).toEqual([]);
		expect(state.records).toEqual([]);
	});

	it("a grant that leaves none of the token's scopes is refused 403 the same way", async () => {
		const authorization = `Bearer ${mint("openid apply destroy", live(["read"]))}`;
		const answer = await rpc(1, "tools/list", {}, { authorization });
		expect(answer.status).toBe(403);
		expect(answer.headers.get("www-authenticate")).toMatch(/error="insufficient_scope"/);
	});

	it("an unknown ?features= group is refused 400 naming the groups, not silently widened", async () => {
		const authorization = `Bearer ${mint(`openid ${AGENT_SCOPES.join(" ")}`, live(AGENT_SCOPES))}`;
		const answer = await rpc(1, "tools/list", {}, { url: `${MCP_URL}?features=resources,not_a_group`, authorization });
		expect(answer.status).toBe(400);
		expect(refusalReason(outcomeOf(answer))).toContain(TOOL_GROUPS.join(", "));
	});
});

describe("refusal matrix — valid tokens: the listing and the call agree", () => {
	const cells = SCOPE_SETS.flatMap((set) => SURFACES.map((surface) => ({ set, surface })));
	it.each(cells.map((cell): [string, (typeof cells)[number]] => [`${cell.set.label} × ${cell.surface.label}`, cell]))(
		"%s",
		async (_label, { set, surface }) => {
			const authorization = `Bearer ${mint(`openid ${set.scopes.join(" ")}`, live(set.scopes))}`;
			const url = `${MCP_URL}${surface.query}`;
			const expected = DECLARED.filter((tool) => shouldList(tool, set.scopes, surface)).map((tool) => tool.name);
			const list = await rpc(1, "tools/list", {}, { url, authorization });
			expect(list.status).toBeLessThan(500);
			// A selection with no tool is answered as an error today, not an empty list (the filed finding
			// held by the expected failure below); either way it lists nothing.
			if (expected.length > 0) expect(list.status).toBe(200);
			const listed = (listedTools(list) ?? []).map((tool) => tool.name);
			expect(listed).toEqual(expected);

			for (const [i, tool] of DECLARED.entries()) {
				const before = reached.length;
				const recordsBefore = state.records.length;
				const outcome = outcomeOf(
					await rpc(i + 2, "tools/call", { name: tool.name, arguments: validArgs.get(tool.name) ?? {} }, { url, authorization }),
				);
				const reachedNow = reached.slice(before);
				const recordsNow = state.records.slice(recordsBefore);
				const fate = callFate(tool, set.scopes, surface);
				if (listed.includes(tool.name)) expect(fate, `${tool.name} listed but not callable`).toBe("served");
				if (fate === "served") {
					// Listed, or off the default list and called by name: either way it reaches its handler.
					expect(outcome.kind, `${tool.name} callable, not reached: ${refusalReason(outcome)}`).toBe("tool_error");
					expect(refusalReason(outcome), `${tool.name}`).toContain(REACHED_CODE);
					expect(reachedNow.map((call) => call.tool), `${tool.name}`).toEqual([tool.name]);
					// The stand-in refuses once reached, so the real recorder writes a refusal with its code.
					expectOneRefusedRow(recordsNow, tool.name, REACHED_CODE);
				} else if (fate === "outside_features") {
					// Outside the groups the URL named: refused by the server with what a person changes.
					expect(outcome.kind, `${tool.name} outside ?features=, not refused`).toBe("tool_error");
					expect(refusalReason(outcome), `${tool.name}`).toContain("feature_not_selected");
					expect(reachedNow, `${tool.name} outside ?features=, reached`).toEqual([]);
					expectOneRefusedRow(recordsNow, tool.name, "feature_not_selected");
				} else {
					// Not listed, called anyway: refused with a reason (by name, when the server has any tool),
					// before anything runs, and recorded once with why it was not listed.
					expect(["rpc_error", "http_error"], `${tool.name} unlisted, not refused`).toContain(outcome.kind);
					expect(refusalReason(outcome).length, `${tool.name} refused without a reason`).toBeGreaterThan(0);
					if (expected.length > 0) expect(refusalReason(outcome), `${tool.name}`).toContain(tool.name);
					expect(reachedNow, `${tool.name} unlisted, reached`).toEqual([]);
					expectOneRefusedRow(recordsNow, tool.name, fate);
				}
			}
		},
	);

	it("a token pinned to its own granted project is served", async () => {
		const authorization = `Bearer ${mint(`openid ${AGENT_SCOPES.join(" ")}`, live(AGENT_SCOPES, ["proj-a"]))}`;
		const list = await rpc(1, "tools/list", {}, { url: `${MCP_URL}?project=proj-a&features=all`, authorization });
		expect(list.status).toBe(200);
		expect((listedTools(list) ?? []).map((tool) => tool.name)).toEqual(DECLARED.map((tool) => tool.name));
	});
});

describe("refusal matrix — the refusal record is bounded", () => {
	it("past 60 refusals a minute, one credential gets ONE refusals_capped row and then none, while every call is still refused", async () => {
		const authorization = `Bearer ${mint("openid read", live(["read"]))}`;
		for (let i = 0; i < 75; i++) {
			const outcome = outcomeOf(
				await rpc(i + 1, "tools/call", { name: "request_apply", arguments: validArgs.get("request_apply") ?? {} }, { authorization }),
			);
			expect(outcome.kind, `call ${i}`).toBe("rpc_error");
		}
		expect(reached).toEqual([]);
		const reasons = state.records.map((row) => row.error_class);
		expect(reasons.filter((reason) => reason === "insufficient_scope")).toHaveLength(60);
		expect(reasons.filter((reason) => reason === "refusals_capped")).toHaveLength(1);
		expect(state.records).toHaveLength(61);
		expect(state.records.every((row) => row.outcome === "refused" && row.tool === "request_apply")).toBe(true);
	});

	it("an unreadable tool name is recorded as <unreadable>, never as sent", async () => {
		const authorization = `Bearer ${mint("openid read", live(["read"]))}`;
		const name = `<script>${ARGUMENT_SENTINEL}</script>`;
		const outcome = outcomeOf(await rpc(1, "tools/call", { name, arguments: {} }, { authorization }));
		expect(outcome.kind).toBe("rpc_error");
		expect(state.records).toHaveLength(1);
		expect(state.records[0]?.tool).toBe("<unreadable>");
		expect(state.records[0]?.error_class).toBe("unknown_tool");
		expect(JSON.stringify(state.records)).not.toContain(ARGUMENT_SENTINEL);
	});
});

describe("refusal matrix — a selection with no tool", () => {
	// Once a finding: a token and URL that select no tool (a design-only token under ?features=resources)
	// were answered tools/list with an error, because a server with no tool registered had no tools/list
	// handler, and MCP clients treat that as a broken server. The server now registers the tools outside
	// the named groups (to refuse them with what a person changes) and lists only the selection, so an
	// empty selection is an empty list.
	it("lists an empty tool list, 200", async () => {
		const authorization = `Bearer ${mint("openid design", live(["design"]))}`;
		const list = await rpc(1, "tools/list", {}, { url: `${MCP_URL}?features=resources`, authorization });
		expect(list.status).toBe(200);
		expect(listedTools(list)).toEqual([]);
	});
});

describe("refusal matrix — what a refused unlisted call tells the agent", () => {
	// FINDING (filed through scripts/exercise/file-findings.mjs; see the PR): a tool left out of the list
	// for want of a scope is answered "Tool <name> not found", not "this needs the <scope> scope". The
	// server's own scope sentence (lib/ai/mcp/server.ts, `insufficient_scope`) is unreachable, because
	// the tool is never registered for that token. Expected to fail until the refusal names the scope.
	it.fails("an unlisted tool called anyway names the scope it needs", async () => {
		const authorization = `Bearer ${mint("openid read", live(["read"]))}`;
		const outcome = outcomeOf(
			await rpc(1, "tools/call", { name: "request_apply", arguments: validArgs.get("request_apply") ?? {} }, { authorization }),
		);
		expect(refusalReason(outcome)).toMatch(/apply scope/i);
	});
});
