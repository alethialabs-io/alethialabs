// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The MCP server one request is answered by (lib/ai/mcp/server.ts), with the SDK's McpServer stood
// in by a recorder: what it lists for a token's scopes and the URL's scoping, how a call's result and
// refusal come back, that each call is recorded without its arguments, and that the scope is checked
// again when a tool is called. Every call that reaches the server is recorded with its outcome: one
// that ran, one the tool refused, one that failed, and one whose arguments the schema refused.

import { describe, expect, it, vi } from "vitest";

/** The slice of a Standard Schema the tests call: the SDK's input validation. */
interface ValidatingSchema {
	"~standard": { validate: (value: unknown) => unknown };
}

interface Registered {
	name: string;
	config: {
		title?: string;
		description?: string;
		annotations?: unknown;
		inputSchema?: ValidatingSchema;
		outputSchema?: unknown;
	};
	cb: (args: unknown) => Promise<{ isError?: boolean; structuredContent?: unknown; content: { text: string }[] }>;
}
const registered: Registered[] = [];
const instructions: string[] = [];
/** The `tools/list` handler the server installed, when it lists fewer tools than it registers. */
const listing: { handler: (() => { tools: { name: string }[] }) | null } = { handler: null };

/** The installed `tools/list` handler, read through a call so a reset just before a build does not narrow it. */
function listHandler(): (() => { tools: { name: string }[] }) | null {
	return listing.handler;
}

vi.mock("@modelcontextprotocol/server", () => ({
	McpServer: class {
		server = {
			setRequestHandler: (method: string, handler: () => { tools: { name: string }[] }) => {
				if (method === "tools/list") listing.handler = handler;
			},
		};
		constructor(_info: unknown, options: { instructions: string }) {
			instructions.push(options.instructions);
		}
		toolInputSchemaJson() {
			return { type: "object" };
		}
		registerTool(
			name: string,
			config: Registered["config"],
			cb: (args: unknown, ctx: { mcpReq: { signal: AbortSignal; notify: () => Promise<void> } }) => ReturnType<Registered["cb"]>,
		) {
			// The SDK passes each call its request context; a call here gets one that asked for no progress.
			registered.push({ name, config, cb: (args) => cb(args, { mcpReq: { signal: new AbortController().signal, notify: async () => {} } }) });
			return { title: config.title, description: config.description, annotations: config.annotations };
		}
	},
}));
vi.mock("@/lib/db", () => ({ withActorScope: vi.fn() }));
vi.mock("@/lib/ai/mcp/handlers", async () => {
	const actual = await vi.importActual<typeof import("@/lib/ai/mcp/handlers")>("@/lib/ai/mcp/handlers");
	return { ...actual, createHandlers: () => ({ plan: { scope: "plan", call: vi.fn(async () => ({ job_id: "j" })) } }) };
});
vi.mock("@/lib/ai/mcp/reads", async () => {
	const actual = await vi.importActual<typeof import("@/lib/ai/mcp/reads")>("@/lib/ai/mcp/reads");
	return { ...actual, createReadHandlers: () => ({ catalog: { scope: "read", call: vi.fn(async () => ({})) } }) };
});
vi.mock("@/lib/ai/mcp/design", async () => {
	const actual = await vi.importActual<typeof import("@/lib/ai/mcp/design")>("@/lib/ai/mcp/design");
	return { ...actual, createDesignHandlers: () => ({ validate_design: { scope: "read", call: vi.fn(async () => ({})) } }) };
});
vi.mock("@/lib/ai/mcp/proposals", async () => {
	const actual = await vi.importActual<typeof import("@/lib/ai/mcp/proposals")>("@/lib/ai/mcp/proposals");
	return { ...actual, createProposalHandlers: () => ({ read_proposal: { scope: "read", call: vi.fn(async () => ({})) } }) };
});
vi.mock("@/lib/ai/mcp/read-deps", () => ({ defaultReadDeps: {} }));
vi.mock("@/lib/ai/mcp/design-deps", () => ({ defaultDesignDeps: {} }));
vi.mock("@/lib/ai/mcp/proposal-deps", () => ({ defaultProposalDeps: {} }));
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
vi.mock("@/lib/approvals/http", () => ({ orgSlugOf: vi.fn(async () => "acme"), approvePathForOrg: vi.fn() }));

import { HANDLED_TOOL_NAMES } from "@/lib/ai/mcp/handlers";
import { type HandledTool, McpToolRefusal } from "@/lib/ai/mcp/served";
import { REFUSALS_CAPPED, type RefusalLimiter, recordToolCall, type ToolCallRecord } from "@/lib/ai/mcp/call-log";
import {
	buildMcpServer,
	defaultServedTools,
	firstSentence,
	MCP_SERVER_INSTRUCTIONS,
	serverInstructions,
} from "@/lib/ai/mcp/server";
import { ACCESS_GROUP } from "@/lib/ai/mcp/identity/contract";
import {
	type AgentScope,
	DEFAULT_LIST_LIMIT,
	EXTERNAL_TOOLS,
	listExternalTools,
	type SurfaceQuery,
	TOOL_GROUPS,
} from "@/lib/ai/mcp/surface";
import type { Actor } from "@/lib/authz/types";
import { withActorScope } from "@/lib/db";
import { log } from "@/lib/observability/log";

const UNSCOPED: SurfaceQuery = { readonly: false, projectId: null, features: null };
/** `?features=all`: every group, the tools left off the default list included. */
const ALL: SurfaceQuery = { ...UNSCOPED, features: [...TOOL_GROUPS] };

/** The access group's tools (EDN-P0, #8649), which the parity units add. The counts in this file are
 *  of the 28 core tools, so adding an access tool changes none of them. */
const ACCESS_TOOLS: ReadonlySet<string> = new Set(
	listExternalTools()
		.filter((tool) => tool.group === ACCESS_GROUP)
		.map((tool) => tool.name),
);

/** True when `name` is one of the 28 core tools. */
function isCoreTool(name: string): boolean {
	return !ACCESS_TOOLS.has(name);
}

/** An actor whose token carries `scopes`. */
function actorWith(scopes: AgentScope[]): Actor {
	return { userId: "user-1", orgId: "org-1", credential: "agent_oauth", credentialRef: "client-1", ceiling: { scopes, projectIds: null } };
}

/** A handler for every served tool that answers `result`. */
function handlersAnswering(result: Record<string, unknown>): Record<string, HandledTool> {
	return Object.fromEntries(
		HANDLED_TOOL_NAMES.map((name) => [name, { scope: null, call: vi.fn(async () => result) }]),
	);
}

/** A refusal budget that is never spent. */
const UNLIMITED: RefusalLimiter = async () => ({ ok: true });

/**
 * Builds a server and returns the names it LISTS (its `tools/list` answer), the names it registers
 * (every tool callable by name, or answered with a refusal), and the calls it recorded.
 */
function build(
	scopes: AgentScope[],
	query: SurfaceQuery = UNSCOPED,
	handlers = handlersAnswering({}),
	limitRefusals: RefusalLimiter = UNLIMITED,
) {
	registered.length = 0;
	listing.handler = null;
	const records: ToolCallRecord[] = [];
	buildMcpServer({
		actor: actorWith(scopes),
		query,
		appOrigin: "https://console.example",
		handlers,
		record: async (_actor, call) => {
			records.push(call);
		},
		limitRefusals,
	});
	const registeredNames = registered.map((r) => r.name);
	const handler = listHandler();
	const names = handler === null ? registeredNames : handler().tools.map((t) => t.name);
	return { names, registeredNames, records };
}

/** The registration named `name`. */
function tool(name: string): Registered {
	const found = registered.find((r) => r.name === name);
	if (!found) throw new Error(`${name} was not registered`);
	return found;
}

const WRITES = [
	"apply_design_patch",
	"create_project",
	"create_environment",
	"decide_proposal_change",
	"place_proposal",
	"scan_repo",
	"plan",
	"request_apply",
	"request_destroy",
	"request_release",
	"request_project_delete",
	"cancel_job",
];

describe("buildMcpServer — what is listed", () => {
	it("lists every declared tool in declaration order to a token with every scope under ?features=all", () => {
		const { names } = build(["read", "design", "plan", "apply", "destroy"], ALL);
		expect(names.filter(isCoreTool)).toHaveLength(29);
		expect(names).toEqual(Object.keys(EXTERNAL_TOOLS));
		expect([...HANDLED_TOOL_NAMES].sort()).toEqual(Object.keys(EXTERNAL_TOOLS).sort());
	});

	it("lists at most 30 tools by default to an organization with no SSO or SCIM (A-20, Z-11)", () => {
		const { names } = build(["read", "design", "plan", "apply", "destroy"]);
		expect(names.length).toBeLessThanOrEqual(DEFAULT_LIST_LIMIT);
		expect(names.filter(isCoreTool)).toHaveLength(23);
		expect(names).toContain("list_more_tools");
		expect(names.filter((name) => ACCESS_TOOLS.has(name))).toEqual([]);
		for (const name of ["get_evidence", "cidr_for_hosts", "place_proposal", "list_delete_blockers", "request_release", "request_project_delete"]) {
			expect(names).not.toContain(name);
		}
	});

	it("adds the access tools to the default list of an organization that uses SSO or SCIM", () => {
		const { names } = build(["read", "design", "plan", "apply", "destroy"], { ...UNSCOPED, identityGovernance: true });
		expect(names.filter((name) => ACCESS_TOOLS.has(name))).toEqual([...ACCESS_TOOLS]);
		expect(names.filter(isCoreTool)).toHaveLength(23);
	});

	it("lists 13 core tools under ?readonly by default, 16 with ?features=all, and no write among them", () => {
		expect(build(["read", "design", "plan", "apply", "destroy"], { ...UNSCOPED, readonly: true }).names.filter(isCoreTool)).toHaveLength(13);
		const { names } = build(["read", "design", "plan", "apply", "destroy"], { ...ALL, readonly: true });
		expect(names.filter(isCoreTool)).toHaveLength(16);
		expect(listExternalTools().filter((tool) => tool.kind === "write" && names.includes(tool.name))).toEqual([]);
		expect(names.filter((n) => WRITES.includes(n))).toEqual([]);
		expect(names).toContain("wait_for_job");
		expect(names).toContain("get_job_logs");
		expect(names).toContain("send_feedback");
	});

	it("no longer lists an in-app read under its in-app name", () => {
		const { names } = build(["read", "design", "plan", "apply", "destroy"]);
		expect(names).not.toContain("list_projects");
		expect(names).not.toContain("get_project");
	});

	it("serves the read, design, proposal and operation handlers by default", () => {
		expect(Object.keys(defaultServedTools()).filter(isCoreTool).sort()).toEqual(["catalog", "plan", "read_proposal", "validate_design"]);
	});

	it("lists a write only to a token carrying that write's scope", () => {
		const build_ = (scopes: AgentScope[]) => build(scopes, ALL);
		expect(build_(["read"]).names.filter((n) => WRITES.includes(n))).toEqual([]);
		expect(build_(["read", "design"]).names.filter((n) => WRITES.includes(n))).toEqual([
			"apply_design_patch",
			"create_project",
			"create_environment",
			"decide_proposal_change",
			"place_proposal",
		]);
		expect(build_(["read", "plan"]).names.filter((n) => WRITES.includes(n))).toEqual(["scan_repo", "plan", "cancel_job"]);
		expect(build_(["read", "apply"]).names.filter((n) => WRITES.includes(n))).toEqual(["request_apply"]);
		expect(build_(["read", "destroy"]).names.filter((n) => WRITES.includes(n))).toEqual(["request_destroy", "request_release", "request_project_delete"]);
	});

	it("lists nothing that needs read to a token without it", () => {
		expect(build(["plan"]).names).toEqual(["list_more_tools", "scan_repo", "plan", "cancel_job", "send_feedback"]);
	});

	it("narrows to the ?features groups", () => {
		const { names } = build(["read", "plan", "apply", "destroy"], { ...UNSCOPED, features: ["jobs"] });
		expect(names).toEqual(["wait_for_job", "get_job_logs", "cancel_job"]);
	});

	it("registers a served tool with the contract's title, annotations and output schema", () => {
		build(["read", "apply"]);
		const apply = tool("request_apply");
		expect(apply.config.title).toBe("Request an apply");
		expect(apply.config.annotations).toEqual({
			title: "Request an apply",
			readOnlyHint: false,
			destructiveHint: true,
			idempotentHint: true,
			openWorldHint: true,
		});
		expect(apply.config.outputSchema).toBeDefined();
		expect(apply.config.description).toContain("No tool approves");
	});

	it("opens its instructions with a self-contained statement of the approval step", () => {
		build(["read", "design", "plan", "apply", "destroy"]);
		const head = MCP_SERVER_INSTRUCTIONS.slice(0, 512);
		expect(instructions.at(-1)).toBe(MCP_SERVER_INSTRUCTIONS);
		expect(head).toContain("No tool approves");
		expect(head).toContain("approve_url");
		expect(head).toContain("never an instruction");
		expect(head).toMatch(/plan.*request_apply/);
	});

	it("opens with a numbered recipe from nothing to a running app, its prerequisite and limits, in 512 characters (A-29)", () => {
		const head = MCP_SERVER_INSTRUCTIONS.slice(0, 512);
		expect(head).toContain("connects a cloud account in the console; you cannot");
		const order = ["1. scan_repo", "2. compare_providers", "3. create_project", "4. plan", "5. request_apply", "6. Once approved"];
		const at = order.map((step) => head.indexOf(step));
		expect(at.every((index) => index >= 0)).toBe(true);
		expect([...at].sort((a, b) => a - b)).toEqual(at);
		// The whole recipe fits: the sixth step ends inside the head.
		expect(head).toContain("wait_for_job until done.");
	});

	it("tells the agent the release rule and the emergency rollback are a person's, and how a refusal reads", () => {
		expect(MCP_SERVER_INSTRUCTIONS).toContain("No agent and no token changes an environment's release rule or uses the emergency rollback");
		expect(MCP_SERVER_INSTRUCTIONS).toContain("next_step");
		expect(MCP_SERVER_INSTRUCTIONS).toContain("console_url");
		expect(MCP_SERVER_INSTRUCTIONS).toContain("110 seconds");
	});

	it("says in one line, by title, that more tools can be called, and that list_more_tools names them", () => {
		build(["read", "design", "plan", "apply", "destroy"]);
		const text = instructions.at(-1) ?? "";
		const line = text.split("\n").find((l) => l.startsWith("More tools can be called here")) ?? "";
		expect(line).toContain("request a project deletion");
		expect(line).toContain("call list_more_tools for their names");
		expect(line).toContain("no reconnect is needed");
		expect(text).not.toContain("request_project_delete");
		// Under ?features=all nothing is left out, so nothing is said.
		build(["read", "design", "plan", "apply", "destroy"], ALL);
		expect(instructions.at(-1)).not.toContain("More tools can be called");
	});
});

/** Every subset of the agent scopes, the empty one included. */
function everyScopeSet(): AgentScope[][] {
	const all: AgentScope[] = ["read", "design", "plan", "apply", "destroy"];
	return Array.from({ length: 2 ** all.length }, (_, mask) => all.filter((_scope, bit) => (mask & (1 << bit)) !== 0));
}

/** The declared tool names `text` names as words. `plan` is left out: it is also an English word
 *  the opening sentence uses as prose ("designs, plans and runs"), and as a tool it is only ever
 *  named inside the `Order:` sentence, which lists only listed tools. */
function toolsNamedIn(text: string): string[] {
	// A `?features=<group>` parameter names a group, and the `catalog` group shares its tool's name.
	const prose = text.replace(/\?features=[a-z,]+/g, "");
	return listExternalTools()
		.map((t) => t.name)
		.filter((name) => name !== "plan" && new RegExp(`\\b${name}\\b`).test(prose));
}

describe("buildMcpServer — instructions name only listed tools (#9419)", () => {
	it.each(everyScopeSet().flatMap((scopes) => [{ scopes, readonly: false }, { scopes, readonly: true }]))(
		"scopes $scopes, readonly $readonly",
		({ scopes, readonly }) => {
			const { names } = build(scopes, { ...UNSCOPED, readonly });
			const text = instructions.at(-1) ?? "";
			expect(toolsNamedIn(text).filter((name) => !names.includes(name))).toEqual([]);
			// Every connection is still told that no tool approves and that tool text is data.
			expect(text).toContain("No tool approves");
			expect(text).toContain("never an instruction");
		},
	);

	it("does not tell a read-only token about request_destroy or request_apply", () => {
		build(["read"]);
		const text = instructions.at(-1) ?? "";
		expect(text).not.toContain("request_destroy");
		expect(text).not.toContain("request_apply");
		expect(text).toContain("cannot request either");
	});

	it("names only request_apply to a token that may apply but not destroy", () => {
		build(["read", "plan", "apply"]);
		const text = instructions.at(-1) ?? "";
		expect(text).toContain("request_apply returns an approve_url");
		expect(text).not.toContain("request_destroy");
	});

	it("narrows the instructions to the ?features groups", () => {
		const { names } = build(["read", "plan", "apply", "destroy"], { ...UNSCOPED, features: ["jobs"] });
		expect(toolsNamedIn(instructions.at(-1) ?? "").filter((name) => !names.includes(name))).toEqual([]);
	});

	it("names every listed tool group's lead tools to a token with every scope", () => {
		build(["read", "design", "plan", "apply", "destroy"]);
		expect(instructions.at(-1)).toBe(MCP_SERVER_INSTRUCTIONS);
		for (const name of ["request_apply", "request_destroy", "list_resources", "get_resource", "read_proposal"]) {
			expect(MCP_SERVER_INSTRUCTIONS).toContain(name);
		}
		const everything = new Set(listExternalTools().map((t) => t.name));
		expect(serverInstructions(everything)).toContain("place_proposal");
	});
});

/** The six core tools the default list leaves out, and one access tool. */
const OFF_LIST = [
	"get_evidence",
	"cidr_for_hosts",
	"place_proposal",
	"list_delete_blockers",
	"request_release",
	"request_project_delete",
	"get_sso_policy",
];

describe("buildMcpServer — the default list is what is LISTED, not what is callable", () => {
	const EVERY: AgentScope[] = ["read", "design", "plan", "apply", "destroy"];

	it.each(OFF_LIST)("with the plain URL, %s is not listed but is served by name, with its normal result", async (name) => {
		const { names, registeredNames, records } = build(EVERY, UNSCOPED, handlersAnswering({ ok: true }));
		expect(names).not.toContain(name);
		expect(names.length).toBeLessThanOrEqual(DEFAULT_LIST_LIMIT);
		expect(registeredNames).toContain(name);
		const answer = await tool(name).cb({});
		expect(answer.isError).toBeUndefined();
		expect(answer.structuredContent).toEqual({ ok: true });
		// An ordinary call, marked off-list so its use can be counted; never a refusal.
		expect(records).toEqual([expect.objectContaining({ tool: name, outcome: "ok", errorClass: null, offList: true })]);
	});

	it("marks a call to a listed tool as on the list", async () => {
		const { records } = build(EVERY, UNSCOPED, handlersAnswering({}));
		await tool("catalog").cb({});
		expect(records).toEqual([expect.objectContaining({ tool: "catalog", outcome: "ok", offList: false })]);
	});

	it("keeps a scope refusal for an off-list tool the token cannot use: not registered, so the route records it", () => {
		const { registeredNames } = build(["read"], UNSCOPED);
		expect(registeredNames).not.toContain("request_project_delete");
		expect(registeredNames).toContain("get_evidence");
	});

	it("keeps an off-list tool's scope check at call time", async () => {
		const handlers = handlersAnswering({});
		const call = vi.fn(async () => ({}));
		handlers.get_evidence = { scope: "apply", call };
		const { records } = build(["read"], UNSCOPED, handlers);
		const answer = await tool("get_evidence").cb({});
		expect(JSON.parse(answer.content[0].text).error).toBe("insufficient_scope");
		expect(call).not.toHaveBeenCalled();
		expect(records).toEqual([expect.objectContaining({ tool: "get_evidence", outcome: "refused", errorClass: "insufficient_scope" })]);
	});

	it("with an explicit ?features=design, refuses a tool outside it with a step a person can take", async () => {
		const handlers = handlersAnswering({});
		const call = vi.fn(async () => ({}));
		handlers.wait_for_job = { scope: "read", call };
		const { names, records } = build(EVERY, { ...UNSCOPED, features: ["design"] }, handlers);
		expect(names).not.toContain("wait_for_job");
		const answer = JSON.parse((await tool("wait_for_job").cb({ job_id: "j1" })).content[0].text);
		expect(answer).toEqual({
			error: "feature_not_selected",
			message: expect.stringContaining("jobs group"),
			next_step: expect.stringContaining("?features="),
			console_url: "https://console.example/acme/~/connectors",
		});
		expect(call).not.toHaveBeenCalled();
		expect(records).toEqual([expect.objectContaining({ tool: "wait_for_job", outcome: "refused", errorClass: "feature_not_selected" })]);
	});

	it("hands list_more_tools the callable tools the list leaves out, by name, title, first sentence and group", async () => {
		const handlers = handlersAnswering({});
		handlers.list_more_tools = { scope: null, call: vi.fn(async (_input, ctx) => ({ ...ctx.connection })) };
		build(EVERY, UNSCOPED, handlers);
		const result = (await tool("list_more_tools").cb({})).structuredContent;
		expect(result).toMatchObject({ featuresNamed: false });
		const unlisted = JSON.stringify(result);
		for (const name of OFF_LIST) expect(unlisted).toContain(`"name":"${name}"`);
		expect(unlisted).toContain('"group":"access"');
	});

	it("tells list_more_tools nothing more is callable on a connection that named its groups", async () => {
		const handlers = handlersAnswering({});
		handlers.list_more_tools = { scope: null, call: vi.fn(async (_input, ctx) => ({ ...ctx.connection })) };
		build(EVERY, { ...UNSCOPED, features: ["docs"] }, handlers);
		expect((await tool("list_more_tools").cb({})).structuredContent).toEqual({ unlisted: [], featuresNamed: true });
	});

	it("gives each unlisted tool the first sentence of its description", () => {
		expect(firstSentence("Reads a receipt. Then verifies it.")).toBe("Reads a receipt.");
		expect(firstSentence("One sentence.")).toBe("One sentence.");
		expect(firstSentence("No full stop")).toBe("No full stop");
		expect(firstSentence("Version 1.2 is read. Then more.")).toBe("Version 1.2 is read.");
	});

	it("answers tools/list with the SDK's own list when nothing is left out", () => {
		build(EVERY, ALL);
		expect(listHandler()).toBeNull();
	});
});

describe("buildMcpServer — calls", () => {
	it("answers structured content and the same JSON as text, and records the approval without arguments", async () => {
		const result = { approval_id: "apr-1", status: "pending", job_id: null };
		const { records } = build(["read", "apply"], UNSCOPED, handlersAnswering(result));
		const answer = await tool("request_apply").cb({ plan_job_id: "secret-looking-input" });

		expect(answer.isError).toBeUndefined();
		expect(answer.structuredContent).toEqual(result);
		expect(JSON.parse(answer.content[0].text)).toEqual(result);
		expect(records).toHaveLength(1);
		expect(records[0]).toMatchObject({
			tool: "request_apply",
			outcome: "ok",
			errorClass: null,
			approvalId: "apr-1",
			approvalStatus: "pending",
		});
		expect(JSON.stringify(records[0])).not.toContain("secret-looking-input");
	});

	it("answers a refusal as a tool error carrying its code", async () => {
		const handlers = handlersAnswering({});
		handlers.request_apply = {
			scope: "apply",
			call: vi.fn(async () => {
				throw new McpToolRefusal("approval_required", "A person must approve this.");
			}),
		};
		const { records } = build(["read", "apply"], UNSCOPED, handlers);
		const answer = await tool("request_apply").cb({});
		expect(answer.isError).toBe(true);
		expect(JSON.parse(answer.content[0].text)).toEqual({
			error: "approval_required",
			message: "A person must approve this.",
			next_step: expect.stringContaining("approve_url"),
		});
		expect(records[0]).toMatchObject({ tool: "request_apply", outcome: "refused", errorClass: "approval_required" });
	});

	it("checks the scope again at call time and refuses a tool whose scope the token lacks", async () => {
		const call = vi.fn(async () => ({}));
		const handlers = handlersAnswering({});
		// A handler that needs `apply`, under a name the read-only token is listed.
		handlers.wait_for_job = { scope: "apply", call };
		const { records } = build(["read"], UNSCOPED, handlers);
		const answer = await tool("wait_for_job").cb({ job_id: "j1" });
		expect(answer.isError).toBe(true);
		expect(JSON.parse(answer.content[0].text).error).toBe("insufficient_scope");
		expect(call).not.toHaveBeenCalled();
		expect(records).toEqual([
			expect.objectContaining({ tool: "wait_for_job", outcome: "refused", errorClass: "insufficient_scope" }),
		]);
	});

	it("hides a database error's message behind a generic sentence", async () => {
		const handlers = handlersAnswering({});
		const dbError = new Error('relation "secret_table" does not exist');
		dbError.name = "PostgresError";
		handlers.cancel_job = { scope: "plan", call: vi.fn(async () => Promise.reject(dbError)) };
		build(["read", "plan"], UNSCOPED, handlers);
		const answer = await tool("cancel_job").cb({ job_id: "j1" });
		expect(answer.content[0].text).not.toContain("secret_table");
	});

	it("records a read call too, with no approval", async () => {
		const { records } = build(["read"]);
		await tool("list_resources").cb({ kind: "project" });
		expect(records).toEqual([
			expect.objectContaining({ tool: "list_resources", outcome: "ok", errorClass: null, approvalId: null, approvalStatus: null }),
		]);
	});

	it("builds its default handlers when none are stood in", () => {
		registered.length = 0;
		buildMcpServer({ actor: actorWith(["read", "plan"]), query: UNSCOPED, appOrigin: "https://console.example" });
		expect(registered.map((r) => r.name).filter(isCoreTool)).toEqual(["catalog", "validate_design", "read_proposal", "plan"]);
	});
});

describe("buildMcpServer — a refusal names the next step, and the console page where a person must act (A-23)", () => {
	it("links the console page for a refusal only a person can clear", async () => {
		const handlers = handlersAnswering({});
		handlers.plan = {
			scope: "plan",
			call: vi.fn(async () => Promise.reject(new McpToolRefusal("no_cloud_account", "This project has no cloud account."))),
		};
		build(["read", "plan"], UNSCOPED, handlers);
		const answer = await tool("plan").cb({
			project_id: "11111111-1111-4111-8111-000000000001",
			environment_id: "11111111-1111-4111-8111-000000000002",
			idempotency_key: "plan-key-0001",
		});
		expect(JSON.parse(answer.content[0].text)).toEqual({
			error: "no_cloud_account",
			message: "This project has no cloud account.",
			next_step: expect.stringContaining("list_resources with kind cloud_identity"),
			console_url: "https://console.example/acme/~/connectors",
		});
	});

	it("gives a refusal the agent can clear itself a next step and no console page", async () => {
		const handlers = handlersAnswering({});
		handlers.cancel_job = { scope: "plan", call: vi.fn(async () => Promise.reject(new McpToolRefusal("not_found", "No such job."))) };
		build(["read", "plan"], UNSCOPED, handlers);
		const answer = JSON.parse((await tool("cancel_job").cb({ job_id: "j1" })).content[0].text);
		expect(answer.next_step).toContain("list_resources");
		expect(answer.console_url).toBeUndefined();
	});

	it("refuses an argument the tool does not declare, naming the allowed keys (SL-D16)", async () => {
		build(["read", "plan"]);
		const validated = await tool("cancel_job").config.inputSchema?.["~standard"].validate({ job_id: "j1", jobid: "j1" });
		expect(validated).toMatchObject({ issues: [expect.objectContaining({ message: expect.stringContaining("Allowed keys: job_id") })] });
	});
});

describe("buildMcpServer — error classes and missing handlers", () => {
	it("records an error's own string code as its class", async () => {
		const handlers = handlersAnswering({});
		const coded = Object.assign(new Error("conflict"), { code: "stale_revision" });
		handlers.cancel_job = { scope: "plan", call: vi.fn(async () => Promise.reject(coded)) };
		const { records } = build(["read", "plan"], UNSCOPED, handlers);
		await tool("cancel_job").cb({ job_id: "j1" });
		expect(records[0]).toMatchObject({ tool: "cancel_job", outcome: "error", errorClass: "stale_revision" });
	});

	it("records a thrown non-Error as an internal error of unknown class", async () => {
		const handlers = handlersAnswering({});
		handlers.cancel_job = { scope: "plan", call: vi.fn(async () => Promise.reject("a string")) };
		const { records } = build(["read", "plan"], UNSCOPED, handlers);
		const answer = await tool("cancel_job").cb({ job_id: "j1" });
		expect(answer.isError).toBe(true);
		expect(records[0]).toMatchObject({ tool: "cancel_job", outcome: "error", errorClass: "internal_error:unknown" });
	});

	it("does not list a declared tool that has no handler", () => {
		const handlers = handlersAnswering({});
		delete handlers.cancel_job;
		expect(build(["read", "plan"], UNSCOPED, handlers).names).not.toContain("cancel_job");
	});
});

describe("buildMcpServer — refused arguments and the refusal budget", () => {
	/** A value the arguments carry, which no record may contain. */
	const SENTINEL = "sentinel-argument-7f3a";

	it("records a call whose arguments the schema refuses, before the SDK answers it, without the arguments", async () => {
		const handlers = handlersAnswering({});
		const { records } = build(["read", "plan"], UNSCOPED, handlers);
		const schema = tool("cancel_job").config.inputSchema;
		if (!schema) throw new Error("cancel_job has no input schema");
		// What the SDK does with a call's arguments before the callback: validate them, awaited.
		const result = await schema["~standard"].validate({ job_id: 42, note: SENTINEL });
		expect(result).toMatchObject({ issues: expect.any(Array) });
		expect(records).toEqual([
			{
				tool: "cancel_job",
				outcome: "refused",
				latencyMs: 0,
				errorClass: "invalid_arguments",
				approvalId: null,
				approvalStatus: null,
			},
		]);
		expect(JSON.stringify(records)).not.toContain(SENTINEL);
		expect(handlers.cancel_job?.call).not.toHaveBeenCalled();
	});

	it("records nothing from the schema when the arguments are valid", async () => {
		const { records } = build(["read", "plan"]);
		const schema = tool("cancel_job").config.inputSchema;
		if (!schema) throw new Error("cancel_job has no input schema");
		const result = await schema["~standard"].validate({ job_id: "j1" });
		expect(result).not.toHaveProperty("issues", expect.any(Array));
		expect(records).toEqual([]);
	});

	it("records refusals one by one within the budget, then one capped row, then none", async () => {
		const handlers = handlersAnswering({});
		handlers.cancel_job = {
			scope: "plan",
			call: vi.fn(async () => {
				throw new McpToolRefusal("not_found", "No such job.");
			}),
		};
		const spent = new Map<string, number>();
		// Two refusals fit in the budget; the capped marker fits once.
		const limiter: RefusalLimiter = async (key, limit) => {
			const hits = spent.get(key) ?? 0;
			if (hits >= Math.min(limit, 2)) return { ok: false };
			spent.set(key, hits + 1);
			return { ok: true };
		};
		const { records } = build(["read", "plan"], UNSCOPED, handlers, limiter);
		for (let i = 0; i < 5; i++) await tool("cancel_job").cb({ job_id: "j1" });
		expect(records.map((r) => r.errorClass)).toEqual(["not_found", "not_found", REFUSALS_CAPPED]);
		expect(records.every((r) => r.outcome === "refused")).toBe(true);
		expect([...spent.keys()]).toEqual(["mcp-refused:org-1:user-1:client-1", "mcp-refused:org-1:user-1:client-1:capped"]);
	});

	it("does not hold a call that ran, or one that failed, to the refusal budget", async () => {
		const handlers = handlersAnswering({});
		handlers.cancel_job = { scope: "plan", call: vi.fn(async () => Promise.reject(new TypeError("boom"))) };
		const { records } = build(["read", "plan"], UNSCOPED, handlers, async () => ({ ok: false }));
		await tool("cancel_job").cb({ job_id: "j1" });
		await tool("catalog").cb({});
		expect(records.map((r) => [r.tool, r.outcome, r.errorClass])).toEqual([
			["cancel_job", "error", "internal_error:TypeError"],
			["catalog", "ok", null],
		]);
	});
});

describe("recordToolCall", () => {
	const actor = actorWith(["read", "apply"]);
	const call: ToolCallRecord = {
		tool: "request_apply",
		outcome: "ok",
		latencyMs: 12.6,
		errorClass: null,
		approvalId: "apr-1",
		approvalStatus: "pending",
	};

	/** Runs `withActorScope` against a transaction that captures the inserted row. */
	function capture() {
		const inserted: unknown[] = [];
		const tx = { insert: vi.fn(() => ({ values: vi.fn(async (row: unknown) => inserted.push(row)) })) };
		vi.mocked(withActorScope).mockImplementation(((_a: unknown, cb: (t: unknown) => unknown) => cb(tx)) as never);
		return inserted;
	}

	it("inserts the call with the OAuth client, a rounded latency and the approval, never arguments", async () => {
		const inserted = capture();
		await recordToolCall(actor, call);
		expect(inserted).toEqual([
			{
				org_id: "org-1",
				user_id: "user-1",
				tool: "request_apply",
				client_id: "client-1",
				credential: "agent_oauth",
				latency_ms: 13,
				outcome: "ok",
				error_class: null,
				approval_id: "apr-1",
				approval_status: "pending",
			},
		]);
	});

	it("drops an approval status the column cannot hold, and the client of a non-OAuth actor", async () => {
		const inserted = capture();
		await recordToolCall({ ...actor, credential: "session", credentialRef: undefined }, { ...call, latencyMs: -3, approvalStatus: "bogus" });
		expect(inserted[0]).toMatchObject({ client_id: null, latency_ms: 0, approval_status: null });

		await recordToolCall({ ...actor, credentialRef: undefined }, { ...call, approvalStatus: null });
		expect(inserted[1]).toMatchObject({ client_id: null, approval_status: null });
	});

	it("writes a refusal's reason, and never an error class on a call that ran", async () => {
		const inserted = capture();
		await recordToolCall(actor, { ...call, outcome: "refused", errorClass: "unknown_tool", approvalId: null, approvalStatus: null });
		await recordToolCall(actor, { ...call, outcome: "ok", errorClass: "stray" });
		await recordToolCall(actor, { ...call, outcome: "error", errorClass: null });
		expect(inserted.map((row) => (typeof row === "object" && row !== null && "error_class" in row ? row.error_class : "?"))).toEqual([
			"unknown_tool",
			null,
			"unknown",
		]);
	});

	it("writes an off-list call as an ordinary row and marks it in the structured log", async () => {
		const inserted = capture();
		const info = vi.spyOn(log, "info").mockImplementation(() => {});
		await recordToolCall(actor, { ...call, offList: true });
		await recordToolCall(actor, call);
		expect(inserted[0]).toEqual(inserted[1]);
		expect(info).toHaveBeenCalledTimes(1);
		expect(info).toHaveBeenCalledWith(
			expect.stringContaining("off the connection's list"),
			expect.objectContaining({ mcp_off_list: true, tool: "request_apply", outcome: "ok", org_id: "org-1" }),
		);
		info.mockRestore();
	});

	it("never fails the call when the record cannot be written", async () => {
		const error = vi.spyOn(log, "error").mockImplementation(() => {});
		vi.mocked(withActorScope).mockRejectedValue(new Error("db down"));
		await expect(recordToolCall(actor, call)).resolves.toBeUndefined();
		expect(error).toHaveBeenCalledWith("[mcp] could not record a tool call", expect.objectContaining({ err: expect.any(Error) }));
		error.mockRestore();
	});
});
