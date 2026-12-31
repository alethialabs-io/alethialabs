// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// Conformance of the remote MCP endpoint (app/api/mcp/route.ts) at the wire, revision by revision
// (AGT-L6, #6863; spec §4.8).
//
// WHAT IS REAL HERE. The route module, the MCP SDK's `createMcpHandler` with the posture the route
// passes it, and `buildMcpServer` with the declared tool contract (lib/ai/mcp/surface.ts) — so the
// tool list, the instructions, the input and output schemas and the era rejection are the ones a
// client meets. Each request is a raw JSON-RPC POST, written the way the revision's own wire format
// says, not through an SDK client: a client is not an SDK, and the SDK's own client would agree with
// its server by construction.
//
// WHAT IS STOOD IN. OAuth (`requireMcpAuth` hands the route fixed claims), the actor resolution, the
// plan check and the tool handlers. Those have their own tests (tests/app/api/mcp-route-audience.test.ts,
// tests/lib/ai/mcp/*). A green run here therefore says "a client speaking revision X gets these
// answers from this route"; it says NOTHING about OAuth discovery, CIMD, or any named client.
//
// The route serves both generations (#7982): 2026-07-28 through the SDK's modern path, and the
// 2025-era revisions 2025-11-25, 2025-06-18 and 2025-03-26 through its stateless fallback. The
// 2024 revisions keep the modern-only refusal. Each era is driven through the route itself.

import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

const MCP_URL = "https://alethialabs.io/api/mcp";
/** The URL that lists every declared tool: with no `?features=` the default list leaves some out (A-20). */
const EVERY_TOOL_URL = `${MCP_URL}?features=all`;

vi.mock("@better-auth/mcp", () => ({
	mcp: vi.fn(() => ({ id: "mcp" })),
	// The route hands this its token handler; the stand-in calls it with verified-looking claims.
	requireMcpAuth:
		(_auth: unknown, handler: (req: Request, claims: Record<string, unknown>) => Promise<Response>) =>
		(req: Request) =>
			handler(req, { sub: "user-1", azp: "client-1", scope: "read design plan apply destroy" }),
}));
vi.mock("@/lib/auth", () => ({ auth: {}, mcpResourceUrl: "https://alethialabs.io/api/mcp" }));
vi.mock("@/lib/ai/mcp/actor", () => ({ resolveMcpActor: vi.fn() }));
vi.mock("@/lib/billing/ai-guard", () => ({ isAiSurfaceEnabled: vi.fn(async () => true) }));
// No sign-in policy gate (the community build): the route asks it about the token's approving session.
vi.mock("@/lib/enterprise", () => ({ getEnterprise: () => null }));

// The server is the real one; only its handlers and its call record are stood in.
vi.mock("@/lib/ai/mcp/server", async () => {
	const actual = await vi.importActual<typeof import("@/lib/ai/mcp/server")>("@/lib/ai/mcp/server");
	const { standInHandlers } = await import("./stand-in-handlers");
	return {
		...actual,
		buildMcpServer: (ctx: Parameters<typeof actual.buildMcpServer>[0]) =>
			actual.buildMcpServer({ ...ctx, handlers: standInHandlers(), record: async () => {} }),
	};
});

// What the real server module imports and nothing here reaches.
vi.mock("@/lib/db", () => ({ withActorScope: vi.fn() }));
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

import { SUPPORTED_PROTOCOL_VERSIONS } from "@modelcontextprotocol/server";
import { resolveMcpActor } from "@/lib/ai/mcp/actor";
import { GEMINI_FUNCTION_NAME, strictClientViolations } from "@/lib/ai/mcp/portable-schema";
import { MCP_SERVER_INSTRUCTIONS } from "@/lib/ai/mcp/server";
import { ACCESS_GROUP } from "@/lib/ai/mcp/identity/contract";
import { EXTERNAL_TOOLS, listExternalTools } from "@/lib/ai/mcp/surface";
import type { Actor } from "@/lib/authz/types";
import { STAND_IN_ANSWERS } from "./stand-in-handlers";

/** The access group's tools (EDN-P0, #8649), which the parity units add. The counts in this file are
 *  of the 29 core tools, so adding an access tool changes none of them. */
const ACCESS_TOOLS: ReadonlySet<string> = new Set(
	listExternalTools()
		.filter((tool) => tool.group === ACCESS_GROUP)
		.map((tool) => tool.name),
);

/** True when `name` is one of the 29 core tools. */
function isCoreTool(name: string): boolean {
	return !ACCESS_TOOLS.has(name);
}

/** The one modern revision, the revision of the per-request `_meta` envelope. */
const MODERN = "2026-07-28";

/**
 * Every 2025-era revision a client might open with, written out rather than read from the SDK: the
 * matrix is a statement of what was tested, and a list derived from the SDK would move under it.
 * The SDK's list is checked against this one below, so a revision the SDK learns is noticed here.
 */
const LEGACY_REVISIONS = ["2024-10-07", "2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"];

/** The 2025-era revisions the route serves: the same three the local `alethia mcp` serves. */
const SERVED_LEGACY_REVISIONS = ["2025-03-26", "2025-06-18", "2025-11-25"];

/** The 2024 revisions the route still refuses. */
const REFUSED_LEGACY_REVISIONS = LEGACY_REVISIONS.filter((version) => !SERVED_LEGACY_REVISIONS.includes(version));

/** A token holding every agent scope; the route resolves to it unless a test says otherwise. */
const FULL_ACTOR: Actor = {
	userId: "user-1",
	orgId: "org-1",
	credential: "agent_oauth",
	credentialRef: "client-1",
	ceiling: { scopes: ["read", "design", "plan", "apply", "destroy"], projectIds: null },
};

const rpcError = z.object({ code: z.number(), message: z.string(), data: z.unknown().optional() });
const rpcResponse = z.object({
	jsonrpc: z.literal("2.0"),
	id: z.union([z.string(), z.number(), z.null()]),
	result: z.record(z.string(), z.unknown()).optional(),
	error: rpcError.optional(),
});
const listedTool = z
	.object({
		name: z.string(),
		title: z.string(),
		annotations: z.object({ title: z.string() }).loose(),
		inputSchema: z.object({ type: z.literal("object") }).loose(),
	})
	.loose();
const toolsListResult = z.object({ tools: z.array(listedTool) }).loose();
/** The name and both titles of each listed tool, as the wire carries them. */
function wireTitles(result: unknown): { name: string; title: string; annotated: string }[] {
	return toolsListResult
		.parse(result)
		.tools.map((tool) => ({ name: tool.name, title: tool.title, annotated: tool.annotations.title }));
}

/** What `wireTitles` must read: the contract's one title in both places. */
const CONTRACT_TITLES = listExternalTools().map(({ name, title }) => ({ name, title, annotated: title }));

const callResult = z
	.object({ isError: z.boolean().optional(), structuredContent: z.record(z.string(), z.unknown()).optional() })
	.loose();
const discoverResult = z
	.object({ supportedVersions: z.array(z.string()), capabilities: z.object({ tools: z.object({}).loose() }).loose(), instructions: z.string() })
	.loose();

/** The 2026-07-28 per-request envelope a modern client puts in every request's `_meta`. */
function envelope(version: string): Record<string, unknown> {
	return {
		"io.modelcontextprotocol/protocolVersion": version,
		"io.modelcontextprotocol/clientInfo": { name: "alethia-conformance", version: "0" },
		"io.modelcontextprotocol/clientCapabilities": {},
	};
}

/** Answers one POST through the route's exported handler, as Next would call it. */
async function postToRoute(body: unknown, headers: Record<string, string>, url = MCP_URL): Promise<Response> {
	const { POST } = await import("@/app/api/mcp/route");
	return POST(
		new Request(url, {
			method: "POST",
			headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
			body: JSON.stringify(body),
		}),
	);
}

/** A modern request: the envelope in `_meta`, and the standard headers that must agree with it. */
function modernRequest(id: number, method: string, params: Record<string, unknown> = {}, version = MODERN) {
	const headers: Record<string, string> = { "mcp-protocol-version": version, "mcp-method": method };
	const name = params.name;
	if (method === "tools/call" && typeof name === "string") headers["mcp-name"] = name;
	return { body: { jsonrpc: "2.0", id, method, params: { ...params, _meta: envelope(version) } }, headers };
}

/** The JSON-RPC response a 2026-07-28 exchange answered with. */
async function modernExchange(id: number, method: string, params: Record<string, unknown> = {}, url = EVERY_TOOL_URL) {
	const { body, headers } = modernRequest(id, method, params);
	const res = await postToRoute(body, headers, url);
	return { status: res.status, rpc: rpcResponse.parse(await res.json()) };
}

/** A 2025-era `initialize`, as a client opening with `version` sends it. */
function legacyInitialize(version: string) {
	return {
		body: {
			jsonrpc: "2.0",
			id: 1,
			method: "initialize",
			params: { protocolVersion: version, capabilities: {}, clientInfo: { name: "alethia-conformance", version: "0" } },
		},
		headers: { "mcp-protocol-version": version },
	};
}

/** Points the route's actor resolution at `actor`. */
function resolveTo(actor: Actor): void {
	vi.mocked(resolveMcpActor).mockResolvedValue({ ok: true, actor });
}

describe("the tested revision list", () => {
	it("covers every 2025-era revision the SDK knows, so a new one is noticed", () => {
		for (const version of SUPPORTED_PROTOCOL_VERSIONS) {
			expect(LEGACY_REVISIONS).toContain(version);
		}
	});
});

describe("remote route — the 2024 revisions are refused with the revision that is served", () => {
	it.each(REFUSED_LEGACY_REVISIONS)("initialize at %s is answered 400, -32022, naming 2026-07-28", async (version) => {
		resolveTo(FULL_ACTOR);
		const { body, headers } = legacyInitialize(version);
		const res = await postToRoute(body, headers);
		expect(res.status).toBe(400);
		const rpc = rpcResponse.parse(await res.json());
		expect(rpc.id).toBe(1);
		expect(rpc.error?.code).toBe(-32022);
		expect(rpc.error?.data).toEqual({ supported: [MODERN], requested: version });
	});

	it("initialize at a 2024 revision is refused without its header too: the body alone decides", async () => {
		resolveTo(FULL_ACTOR);
		const res = await postToRoute(legacyInitialize("2024-11-05").body, {});
		expect(res.status).toBe(400);
		expect(rpcResponse.parse(await res.json()).error?.code).toBe(-32022);
	});

	it("initialize at a 2024 revision inside a batch is refused", async () => {
		resolveTo(FULL_ACTOR);
		const res = await postToRoute([legacyInitialize("2024-10-07").body], {});
		expect(res.status).toBe(400);
	});

	it("a tools/list naming a 2024 revision in its header is refused, so skipping initialize does not get in", async () => {
		resolveTo(FULL_ACTOR);
		const res = await postToRoute({ jsonrpc: "2.0", id: 7, method: "tools/list" }, { "mcp-protocol-version": "2024-11-05" });
		expect(res.status).toBe(400);
		expect(rpcResponse.parse(await res.json()).error?.code).toBe(-32022);
	});

	it("exports POST only: there is no GET (SSE) or DELETE (session) handler", async () => {
		const route = await import("@/app/api/mcp/route");
		expect(Object.keys(route).filter((key) => ["GET", "DELETE", "PUT", "PATCH"].includes(key))).toEqual([]);
		expect(typeof route.POST).toBe("function");
	});
});

describe("remote route — the 2025-era revisions are served, stateless", () => {
	/**
	 * The headers a client at `version` sends after `initialize`. 2025-03-26 has no
	 * MCP-Protocol-Version header (2025-06-18 added it), so a server must assume that revision.
	 */
	function legacyHeaders(version: string): Record<string, string> {
		return version === "2025-03-26" ? {} : { "mcp-protocol-version": version };
	}

	/** One 2025-era POST through the route, its body read as JSON or as the first SSE event. */
	async function legacyExchange(version: string, body: unknown, url = EVERY_TOOL_URL) {
		const res = await postToRoute(body, legacyHeaders(version), url);
		return { status: res.status, rpc: rpcResponse.parse(parseSseOrJson(await res.text())) };
	}

	it.each(SERVED_LEGACY_REVISIONS)("initialize at %s agrees on that revision and carries the instructions", async (version) => {
		resolveTo(FULL_ACTOR);
		const res = await postToRoute(legacyInitialize(version).body, { "mcp-protocol-version": version });
		expect(res.status).toBe(200);
		const rpc = rpcResponse.parse(parseSseOrJson(await res.text()));
		expect(rpc.id).toBe(1);
		expect(rpc.result?.protocolVersion).toBe(version);
		expect(rpc.result?.instructions).toBe(MCP_SERVER_INSTRUCTIONS);
	});

	it.each(SERVED_LEGACY_REVISIONS)("at %s: tools/list, a read call, request_apply and wait_for_job are served", async (version) => {
		resolveTo(FULL_ACTOR);
		const list = await legacyExchange(version, { jsonrpc: "2.0", id: 2, method: "tools/list" });
		expect(list.status).toBe(200);
		const names = toolsListResult.parse(list.rpc.result).tools.map((tool) => tool.name);
		expect(names).toEqual(Object.keys(EXTERNAL_TOOLS));
		expect(names.filter(isCoreTool)).toHaveLength(29);
		expect(wireTitles(list.rpc.result)).toEqual(CONTRACT_TITLES);

		const read = await legacyExchange(version, {
			jsonrpc: "2.0",
			id: 3,
			method: "tools/call",
			params: { name: "validate_design", arguments: { design: {} } },
		});
		expect(callResult.parse(read.rpc.result).structuredContent).toEqual(STAND_IN_ANSWERS.validate_design);

		const request = await legacyExchange(version, {
			jsonrpc: "2.0",
			id: 4,
			method: "tools/call",
			params: { name: "request_apply", arguments: { plan_job_id: "plan-1" } },
		});
		expect(callResult.parse(request.rpc.result).structuredContent).toEqual(STAND_IN_ANSWERS.request_apply);

		const wait = await legacyExchange(version, {
			jsonrpc: "2.0",
			id: 5,
			method: "tools/call",
			params: { name: "wait_for_job", arguments: { approval_id: "appr-1" } },
		});
		expect(callResult.parse(wait.rpc.result).structuredContent).toEqual(STAND_IN_ANSWERS.wait_for_job);
	});

	it("a 2025-era tools/list under ?readonly lists the 16 tools that survive it", async () => {
		resolveTo(FULL_ACTOR);
		const { rpc } = await legacyExchange("2025-06-18", { jsonrpc: "2.0", id: 6, method: "tools/list" }, `${EVERY_TOOL_URL}&readonly`);
		const names = toolsListResult.parse(rpc.result).tools.map((tool) => tool.name);
		expect(names.filter(isCoreTool)).toHaveLength(16);
		expect(names).not.toContain("request_apply");
	});

	it("a 2025-era token without the apply scope is not listed request_apply", async () => {
		resolveTo({ ...FULL_ACTOR, ceiling: { scopes: ["read"], projectIds: null } });
		const { rpc } = await legacyExchange("2025-11-25", { jsonrpc: "2.0", id: 7, method: "tools/list" });
		const names = toolsListResult.parse(rpc.result).tools.map((tool) => tool.name);
		expect(names).not.toContain("request_apply");
		expect(names).toContain("wait_for_job");
	});

	it("a 2025-era call whose arguments break the tool's input schema is refused, not run", async () => {
		resolveTo(FULL_ACTOR);
		const { rpc } = await legacyExchange("2025-06-18", {
			jsonrpc: "2.0",
			id: 8,
			method: "tools/call",
			params: { name: "request_apply", arguments: {} },
		});
		const refused = rpc.error !== undefined || callResult.parse(rpc.result).isError === true;
		expect(refused).toBe(true);
	});

	it("a 2025-era notification is acknowledged 202", async () => {
		resolveTo(FULL_ACTOR);
		const res = await postToRoute({ jsonrpc: "2.0", method: "notifications/initialized" }, { "mcp-protocol-version": "2025-06-18" });
		expect(res.status).toBe(202);
	});

	it("the 2025-era leg runs behind the same actor resolution: a refused actor gets no MCP answer", async () => {
		vi.mocked(resolveMcpActor).mockResolvedValue({ ok: false, reason: "agent_access_disabled" });
		const res = await postToRoute(legacyInitialize("2025-06-18").body, { "mcp-protocol-version": "2025-06-18" });
		expect(res.status).toBe(403);
	});
});

describe("remote route — 2026-07-28, the sequence spec §4.8 names", () => {
	it("server/discover advertises exactly 2026-07-28, the tools capability and the instructions", async () => {
		resolveTo(FULL_ACTOR);
		// The default list's instructions: the URL names no `?features=`.
		const { status, rpc } = await modernExchange(1, "server/discover", {}, MCP_URL);
		expect(status).toBe(200);
		const result = discoverResult.parse(rpc.result);
		expect(result.supportedVersions).toEqual([MODERN]);
		expect(result.instructions).toBe(MCP_SERVER_INSTRUCTIONS);
	});

	it("tools/list with no ?features= lists at most 30 tools, and no access tool, to an organization with no SSO or SCIM (A-20)", async () => {
		resolveTo(FULL_ACTOR);
		const { status, rpc } = await modernExchange(2, "tools/list", {}, MCP_URL);
		expect(status).toBe(200);
		const names = toolsListResult.parse(rpc.result).tools.map((tool) => tool.name);
		expect(names.length).toBeLessThanOrEqual(30);
		expect(names.filter((name) => !isCoreTool(name))).toEqual([]);
		expect(names).toContain("scan_repo");
		expect(names).not.toContain("request_project_delete");
	});

	it.each(["get_evidence", "cidr_for_hosts", "place_proposal", "list_delete_blockers", "request_release", "request_project_delete", "get_sso_policy"])(
		"with no ?features=, %s is left off tools/list but a call by name reaches its handler",
		async (name) => {
			resolveTo(FULL_ACTOR);
			const listed = toolsListResult.parse((await modernExchange(2, "tools/list", {}, MCP_URL)).rpc.result).tools.map((t) => t.name);
			expect(listed).not.toContain(name);
			const { rpc } = await modernExchange(3, "tools/call", { name, arguments: {} }, MCP_URL);
			// Never the SDK's "not found": the stand-in handler ran and answered with its own refusal, or the
			// tool's input schema answered first. Either way the tool was served.
			expect(rpc.error).toBeUndefined();
			const result = callResult.loose().parse(rpc.result);
			expect(result.isError).toBe(true);
			expect(JSON.stringify(result)).not.toContain("not found");
		},
	);

	it("the default tools/list describes each tool exactly as the SDK's own list does", async () => {
		resolveTo(FULL_ACTOR);
		const tools = z.object({ tools: z.array(z.object({ name: z.string() }).loose()) }).loose();
		// The plain URL leaves tools out, so the server answers tools/list itself; ?features=all is the SDK's.
		const short = tools.parse((await modernExchange(2, "tools/list", {}, MCP_URL)).rpc.result).tools;
		const full = new Map(tools.parse((await modernExchange(3, "tools/list")).rpc.result).tools.map((t) => [t.name, t]));
		expect(short.length).toBeGreaterThan(0);
		for (const tool of short) expect(JSON.stringify(tool)).toBe(JSON.stringify(full.get(tool.name)));
	});

	it("with ?features=design, a call to a tool outside it is refused with a step a person can take", async () => {
		resolveTo(FULL_ACTOR);
		const { rpc } = await modernExchange(4, "tools/call", { name: "wait_for_job", arguments: { job_id: "j1" } }, `${MCP_URL}?features=design`);
		expect(rpc.error).toBeUndefined();
		const text = JSON.stringify(rpc.result);
		expect(text).toContain("feature_not_selected");
		expect(text).toContain("next_step");
		expect(text).toContain("?features=");
	});

	it("tools/list advertises every input schema closed, so a client is told unknown keys are refused (SL-D16)", async () => {
		resolveTo(FULL_ACTOR);
		const { rpc } = await modernExchange(2, "tools/list");
		const tools = z.object({ tools: z.array(z.object({ name: z.string(), inputSchema: z.record(z.string(), z.unknown()) }).loose()) }).loose().parse(rpc.result).tools;
		expect(tools.filter((tool) => tool.inputSchema.additionalProperties !== false).map((tool) => tool.name)).toEqual([]);
	});

	it("tools/list lists the 29 declared tools, each with an object input schema", async () => {
		resolveTo(FULL_ACTOR);
		const { status, rpc } = await modernExchange(2, "tools/list");
		expect(status).toBe(200);
		const names = toolsListResult.parse(rpc.result).tools.map((tool) => tool.name);
		expect(names).toEqual(Object.keys(EXTERNAL_TOOLS));
		expect(names.filter(isCoreTool)).toHaveLength(29);
	});

	it("tools/list sends every tool's title at the top level and in its annotations", async () => {
		resolveTo(FULL_ACTOR);
		const { rpc } = await modernExchange(2, "tools/list");
		expect(wireTitles(rpc.result)).toEqual(CONTRACT_TITLES);
	});

	it("tools/list under ?readonly lists the 16 tools that survive it", async () => {
		resolveTo(FULL_ACTOR);
		const { rpc } = await modernExchange(3, "tools/list", {}, `${EVERY_TOOL_URL}&readonly`);
		const names = toolsListResult.parse(rpc.result).tools.map((tool) => tool.name);
		expect(names.filter(isCoreTool)).toHaveLength(16);
		expect(names).not.toContain("request_apply");
	});

	it("a read call returns its result as structuredContent", async () => {
		resolveTo(FULL_ACTOR);
		const { rpc } = await modernExchange(4, "tools/call", { name: "validate_design", arguments: { design: {} } });
		const result = callResult.parse(rpc.result);
		expect(result.isError).not.toBe(true);
		expect(result.structuredContent).toEqual(STAND_IN_ANSWERS.validate_design);
	});

	it("request_apply returns the pending approval, and wait_for_job reports it decided", async () => {
		resolveTo(FULL_ACTOR);
		const request = await modernExchange(5, "tools/call", { name: "request_apply", arguments: { plan_job_id: "plan-1" } });
		const pending = callResult.parse(request.rpc.result);
		expect(pending.structuredContent).toEqual(STAND_IN_ANSWERS.request_apply);

		const wait = await modernExchange(6, "tools/call", { name: "wait_for_job", arguments: { approval_id: "appr-1" } });
		expect(callResult.parse(wait.rpc.result).structuredContent).toEqual(STAND_IN_ANSWERS.wait_for_job);
	});

	it("a call whose arguments break the tool's input schema is refused, not run", async () => {
		resolveTo(FULL_ACTOR);
		const { rpc } = await modernExchange(7, "tools/call", { name: "request_apply", arguments: {} });
		// The SDK answers a schema failure as a tool error the model can read and correct.
		const refused = rpc.error !== undefined || callResult.parse(rpc.result).isError === true;
		expect(refused).toBe(true);
	});

	it("a token without the apply scope is not listed request_apply", async () => {
		resolveTo({ ...FULL_ACTOR, ceiling: { scopes: ["read"], projectIds: null } });
		const { rpc } = await modernExchange(8, "tools/list");
		const names = toolsListResult.parse(rpc.result).tools.map((tool) => tool.name);
		expect(names).not.toContain("request_apply");
		expect(names).toContain("wait_for_job");
	});

	it("an envelope naming a revision this server does not serve is refused -32022", async () => {
		resolveTo(FULL_ACTOR);
		const { body, headers } = modernRequest(9, "tools/list", {}, "2099-01-01");
		const res = await postToRoute(body, headers);
		expect(res.status).toBe(400);
		const rpc = rpcResponse.parse(await res.json());
		expect(rpc.error?.code).toBe(-32022);
		expect(rpc.error?.data).toEqual({ supported: [MODERN], requested: "2099-01-01" });
	});

	it("an envelope whose MCP-Protocol-Version header is missing is refused, not served", async () => {
		resolveTo(FULL_ACTOR);
		const { body } = modernRequest(10, "tools/list");
		const res = await postToRoute(body, { "mcp-method": "tools/list" });
		expect(res.status).toBeGreaterThanOrEqual(400);
		expect(rpcResponse.parse(await res.json()).error).toBeDefined();
	});
});

describe("remote route — every listed schema is portable to a strict client (Gemini, #8148)", () => {
	const jsonSchema = z.record(z.string(), z.unknown());
	const schemasOfTool = z
		.object({ name: z.string(), inputSchema: jsonSchema, outputSchema: jsonSchema.optional() })
		.loose();

	/** Every tool the route lists at `version`, read from the wire. */
	async function listedTools(version: string) {
		if (version === MODERN) {
			const { rpc } = await modernExchange(20, "tools/list");
			return z.object({ tools: z.array(schemasOfTool) }).loose().parse(rpc.result).tools;
		}
		const res = await postToRoute({ jsonrpc: "2.0", id: 20, method: "tools/list" }, { "mcp-protocol-version": version }, EVERY_TOOL_URL);
		const rpc = rpcResponse.parse(parseSseOrJson(await res.text()));
		return z.object({ tools: z.array(schemasOfTool) }).loose().parse(rpc.result).tools;
	}

	it.each([MODERN, "2025-11-25"])("at %s: no input or output schema has a $ref loop of required fields", async (version) => {
		resolveTo(FULL_ACTOR);
		const tools = await listedTools(version);
		expect(tools.filter((tool) => isCoreTool(tool.name))).toHaveLength(29);
		const found = tools.flatMap((tool) => [
			...strictClientViolations(tool.inputSchema, "input").map((v) => `${tool.name} inputSchema ${v.at}: ${v.message}`),
			...(tool.outputSchema ? strictClientViolations(tool.outputSchema, "output") : []).map(
				(v) => `${tool.name} outputSchema ${v.at}: ${v.message}`,
			),
		]);
		expect(found).toEqual([]);
	});

	it("every tool name is one the Gemini API accepts as a function name", async () => {
		resolveTo(FULL_ACTOR);
		const names = (await listedTools(MODERN)).map((tool) => tool.name);
		expect(names.filter((name) => !GEMINI_FUNCTION_NAME.test(name))).toEqual([]);
	});

	it("the free-form design is still advertised as an object, and still validated as one", async () => {
		resolveTo(FULL_ACTOR);
		const validate = (await listedTools(MODERN)).find((tool) => tool.name === "validate_design");
		expect(validate?.inputSchema.properties).toMatchObject({ design: { type: "object" } });

		const nested = await modernExchange(21, "tools/call", {
			name: "validate_design",
			arguments: { design: { a: [1, "two", null, { b: { c: true } }] } },
		});
		expect(callResult.parse(nested.rpc.result).isError).not.toBe(true);

		const notAnObject = await modernExchange(22, "tools/call", { name: "validate_design", arguments: { design: [1, 2] } });
		const refused = notAnObject.rpc.error !== undefined || callResult.parse(notAnObject.rpc.result).isError === true;
		expect(refused).toBe(true);
	});
});

/** A response body that is either one JSON value or an SSE stream whose first `data:` line is one. */
function parseSseOrJson(text: string): unknown {
	const trimmed = text.trim();
	if (trimmed.startsWith("{")) return JSON.parse(trimmed);
	const dataLine = trimmed.split("\n").find((line) => line.startsWith("data:"));
	if (dataLine === undefined) throw new Error(`no JSON-RPC message in: ${trimmed.slice(0, 200)}`);
	return JSON.parse(dataLine.slice("data:".length));
}
