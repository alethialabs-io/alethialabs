// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// The served MCP tool list, pinned byte for byte (beta seams, #10663). The declared contract was split
// out of lib/ai/mcp/surface.ts into per-domain modules (lib/ai/mcp/domains/<domain>/); this proves the
// split served exactly what it served before. It asks the real route (app/api/mcp/route.ts), through
// the real server and the declared contract, for `server/discover` and `tools/list` under a token
// holding every scope — the default list (no `?features=`, an organization with no SSO or SCIM; A-20),
// `?features=all` (every declared tool) and `?readonly` — and compares the answers with
// golden/served-tools/: one file per tool (its definition exactly as `tools/list` serves it), and
// _list.json for the rest (the discover answer, each list's tool order, the docs table). One file per tool keeps the lanes
// that each add a tool from colliding in one golden. What is stood in is what
// tests/mcp-compat/remote-route-conformance.test.ts stands in: OAuth, the actor, the plan check and
// the handlers.
//
// An intended change to the tool list regenerates the golden and shows the diff in the same PR:
//   UPDATE_GOLDEN=1 pnpm -F console exec vitest run tests/mcp-compat/served-tools-snapshot.test.ts
// A missing golden fails, and so does a golden file for a tool no longer served; neither is created
// or removed silently.

import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

const MCP_URL = "https://alethialabs.io/api/mcp";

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

import { resolveMcpActor } from "@/lib/ai/mcp/actor";
import { renderToolTable } from "@/lib/ai/mcp/surface";
import type { Actor } from "@/lib/authz/types";

/** The one modern revision. */
const MODERN = "2026-07-28";

/** A token holding every agent scope. */
const FULL_ACTOR: Actor = {
	userId: "user-1",
	orgId: "org-1",
	credential: "agent_oauth",
	credentialRef: "client-1",
	ceiling: { scopes: ["read", "design", "plan", "apply", "destroy"], projectIds: null },
};

/** Answers one modern JSON-RPC request through the route's exported handler, as Next would call it. */
async function modernExchange(id: number, method: string, url = MCP_URL): Promise<{ status: number; body: unknown }> {
	const { POST } = await import("@/app/api/mcp/route");
	const res = await POST(
		new Request(url, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				accept: "application/json, text/event-stream",
				"mcp-protocol-version": MODERN,
				"mcp-method": method,
			},
			body: JSON.stringify({
				jsonrpc: "2.0",
				id,
				method,
				params: {
					_meta: {
						"io.modelcontextprotocol/protocolVersion": MODERN,
						"io.modelcontextprotocol/clientInfo": { name: "alethia-served-snapshot", version: "0" },
						"io.modelcontextprotocol/clientCapabilities": {},
					},
				},
			}),
		}),
	);
	return { status: res.status, body: await res.json() };
}

const GOLDEN_DIR = new URL("./golden/served-tools/", import.meta.url);

/** Asserts `actual` equals golden/served-tools/<name> byte for byte; with UPDATE_GOLDEN=1 rewrites it. */
function expectGolden(actual: string, name: string): void {
	const file = new URL(name, GOLDEN_DIR);
	if (process.env.UPDATE_GOLDEN === "1") {
		writeFileSync(file, actual);
		return;
	}
	// The file name rides along, so a failure says which golden drifted.
	expect({ file: name, content: actual }).toEqual({ file: name, content: readFileSync(file, "utf8") });
}

/** Pretty JSON with a trailing newline, the form every golden file is written in. */
function pretty(value: unknown): string {
	return `${JSON.stringify(value, null, 2)}\n`;
}

const listed = z.object({ name: z.string() }).loose();
const toolsListBody = z.object({ result: z.object({ tools: z.array(listed) }).loose() }).loose();

describe("the served MCP tool list", () => {
	it("is byte-identical to the pinned golden: every tool's definition, discover, each list's order and the docs table", async () => {
		vi.mocked(resolveMcpActor).mockResolvedValue({ ok: true, actor: FULL_ACTOR });
		const discover = await modernExchange(1, "server/discover");
		const full = await modernExchange(2, "tools/list", `${MCP_URL}?features=all`);
		const byDefault = await modernExchange(4, "tools/list");
		const readonly = await modernExchange(3, "tools/list", `${MCP_URL}?readonly`);
		const tools = toolsListBody.parse(full.body).result.tools;
		const defaultTools = toolsListBody.parse(byDefault.body).result.tools;
		const readonlyTools = toolsListBody.parse(readonly.body).result.tools;
		if (process.env.UPDATE_GOLDEN === "1") {
			rmSync(GOLDEN_DIR, { recursive: true, force: true });
			mkdirSync(GOLDEN_DIR, { recursive: true });
		}
		expectGolden(
			pretty({
				discover,
				tools: { status: full.status, order: tools.map((tool) => tool.name) },
				default: { status: byDefault.status, order: defaultTools.map((tool) => tool.name) },
				readonly: { status: readonly.status, order: readonlyTools.map((tool) => tool.name) },
				table: renderToolTable(),
			}),
			"_list.json",
		);
		for (const tool of tools) expectGolden(pretty(tool), `${tool.name}.json`);
		const pinned = readdirSync(GOLDEN_DIR).filter((file) => file !== "_list.json");
		expect(pinned.sort()).toEqual(tools.map((tool) => `${tool.name}.json`).sort());
		// The default and ?readonly lists serve the same definitions as the full one, only fewer of them.
		for (const tool of [...defaultTools, ...readonlyTools]) {
			expect(pretty(tool)).toBe(readFileSync(new URL(`${tool.name}.json`, GOLDEN_DIR), "utf8"));
		}
	});
});
