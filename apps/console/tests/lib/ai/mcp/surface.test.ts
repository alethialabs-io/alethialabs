// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The external tool contract (lib/ai/mcp/surface.ts) is data; the server (lib/ai/mcp/server.ts) serves
// part of it. The tests here are what stop it from drifting away from the things it describes:
//
//   1. THE LIVE SURFACE. Every declared tool has a handler (`HANDLED_TOOL_NAMES`), so the server lists
//      exactly the declared tools (tests/lib/ai/mcp/server.test.ts asserts the listing: 29 tools, 16
//      under `?readonly`). Each declared read answers through the in-app tools it `replaces`, and
//      those are exactly the tools of the external in-app projection (`buildExternalAgentTools()`).
//   2. THE RULES. Every declared tool passes `toolContractViolations`, and a tool missing a scope
//      or an annotation is refused by it.
//   3. THE SCHEMAS. Each one is an object at the JSON Schema root, and a sample of every
//      per-kind shape survives its tool's output schema unchanged.
//   4. THE DOCUMENT. `lib/ai/TOOLS.md` carries exactly the table the contract renders.
//   5. THE ACCESS GROUP (EDN-P0, #8649). The identity-governance tools are declared by five feature
//      modules under lib/ai/mcp/identity/, one per parity unit. The counts above are of the 29 CORE
//      tools, so a unit that adds an access tool changes none of them; every access tool is held to
//      `accessContractViolations` (reads need `read`; a write only requests a change a person
//      approves; no secret either way), and the change-request plumbing is exercised here directly.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

vi.mock("server-only", () => ({}));
vi.mock("@/app/server/actions/aws/identities");
vi.mock("@/app/server/actions/cloud-resources");
vi.mock("@/app/server/actions/clusters");
vi.mock("@/app/server/actions/connectors");
vi.mock("@/app/server/actions/jobs");
vi.mock("@/lib/rpc/procedures/jobs");
vi.mock("@/lib/ai/mcp/domains/core/facts", () => ({ readJobProgress: vi.fn(), readCloudAccountState: vi.fn() }));
vi.mock("@/lib/pricing/region-prices");
vi.mock("@/app/server/actions/projects");
vi.mock("@/app/server/actions/runners");
vi.mock("@/app/server/actions/scanner");
vi.mock("@/lib/rpc/procedures/projects");
vi.mock("@/lib/ai/mcp/approval-store", () => ({
	findOwnApproval: vi.fn(),
	requestOwnApproval: vi.fn(),
	readOwnOrgApproval: vi.fn(),
	destroyPlanFor: vi.fn(),
}));
vi.mock("@/lib/ai/mcp/job-logs", () => ({ readJobLogPage: vi.fn() }));
vi.mock("@/lib/ai/mcp/feedback", () => ({ sendAgentFeedback: vi.fn() }));

import { HANDLED_TOOL_NAMES } from "@/lib/ai/mcp/handlers";
import { ACCESS_TOOL_NAMES, createAccessHandlers } from "@/lib/ai/mcp/identity";
import {
	ACCESS_CHANGE_REQUEST,
	ACCESS_CHANGE_SCOPE,
	ACCESS_GROUP,
	ACCESS_READ,
	ACCESS_READ_SCOPE,
	accessChangeInput,
	accessChangeRequestOutput,
	accessContractViolations,
	isSecretFieldName,
} from "@/lib/ai/mcp/identity/contract";
import { type AccessChangeRequest, type AccessHandlerDeps, servedAccessChange } from "@/lib/ai/mcp/identity/served";
import { McpToolRefusal } from "@/lib/ai/mcp/served";
import { provisionJobStatus } from "@/lib/db/schema/enums";
import {
	AGENT_SCOPES,
	DEFAULT_LIST_LIMIT,
	EXTERNAL_TOOLS,
	callableExternalTools,
	inDefaultList,
	registeredExternalTools,
	LIST_ITEM_SCHEMAS,
	RESOURCE_SCHEMAS,
	TOOL_GROUPS,
	TOOL_TITLE_MAX,
	USAGE_SCHEMAS,
	listExternalTools,
	parseSurfaceQuery,
	renderToolTable,
	selectExternalTools,
	toolContractViolations,
	type AgentScope,
	type ExternalToolContract,
	type ExternalToolName,
	type NamedExternalTool,
	type SurfaceQuery,
	type ToolContractCandidate,
} from "@/lib/ai/mcp/surface";
import { buildExternalAgentTools } from "@/lib/ai/tools";
import { isExternalTool } from "@/lib/ai/tools/registry";
import { createAccessChangeStore } from "@/lib/approvals/access-change/store";
import type { Actor } from "@/lib/authz/types";

/** The thirteen tools `?readonly` removes, in listing order. */
const WRITE_TOOLS: ExternalToolName[] = [
	"apply_design_patch",
	"create_project",
	"create_environment",
	"open_change_pull_request",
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

/** The query a URL with no scoping parameters parses to. */
const UNSCOPED: SurfaceQuery = { readonly: false, projectId: null, features: null };
/** `?features=all`: every group, the tools left off the default list included. */
const ALL: SurfaceQuery = { ...UNSCOPED, features: [...TOOL_GROUPS] };

/** Parses a query string and returns the query, failing the test if it was refused. */
function parsed(search: string): SurfaceQuery {
	const result = parseSurfaceQuery(new URLSearchParams(search));
	if (!result.ok) throw new Error(`expected "${search}" to parse, got: ${result.error}`);
	return result.query;
}

/** Parses a query string and returns the refusal, failing the test if it was accepted. */
function refusal(search: string): string {
	const result = parseSurfaceQuery(new URLSearchParams(search));
	if (result.ok) throw new Error(`expected "${search}" to be refused`);
	return result.error;
}

/** The names a tool selection lists. */
function names(tools: { name: string }[]): string[] {
	return tools.map((tool) => tool.name);
}

/** True when a tool is one of the 29 core tools, i.e. not in the `access` group. */
function isCore(tool: { group: string }): boolean {
	return tool.group !== ACCESS_GROUP;
}

/** The 29 core tools, in listing order. */
function coreTools(): NamedExternalTool[] {
	return listExternalTools().filter(isCore);
}

/** A connected agent acting for a person, with every scope. */
function actorFixture(): Actor {
	return {
		userId: "user-1",
		orgId: "org-1",
		credential: "agent_oauth",
		credentialRef: "client-1",
		ceiling: { scopes: [...AGENT_SCOPES], projectIds: null },
	};
}

/** The groups that have a core tool: every group but `access`, whose tools the parity units add. */
const CORE_GROUPS = TOOL_GROUPS.filter((group) => group !== ACCESS_GROUP);


/** An alert as list_resources and get_resource answer it. */
const ALERT_SAMPLE = {
	id: "al1",
	signal: "system.deploy.failed",
	title: "Deploy failed",
	severity: "critical",
	status: "open",
	subject: "env:e1",
	events: 2,
	project_id: "p1",
	project: "shop",
	environment_id: "e1",
	environment: "prod",
	first_at: "2026-12-26T10:00:00Z",
	last_at: "2026-12-26T10:30:00Z",
	acknowledged_at: null,
	snoozed_until: null,
	resolved_at: null,
	resolved_reason: null,
	console_url: "https://console.example/acme/~/alerts?alert=al1",
};

describe("external tool contract — the live surface", () => {
	it("has a handler for every declared tool, and none for anything undeclared", () => {
		const access: readonly string[] = ACCESS_TOOL_NAMES;
		expect(HANDLED_TOOL_NAMES.filter((name) => !access.includes(name))).toHaveLength(29);
		expect([...HANDLED_TOOL_NAMES].sort()).toEqual(Object.keys(EXTERNAL_TOOLS).sort());
	});

	it("stands for exactly the tools of the external in-app projection", () => {
		const projected = Object.keys(buildExternalAgentTools());
		const declared = listExternalTools().flatMap((tool) => [...tool.replaces]);

		// Non-vacuous: the projection really does hold a read surface.
		expect(projected.length).toBeGreaterThan(0);
		expect([...declared].sort()).toEqual([...projected].sort());
	});

	it("gives each in-app tool one home, on a read tool, and only if it is externally visible", () => {
		const declared = listExternalTools().flatMap((tool) => [...tool.replaces]);
		expect(new Set(declared).size).toBe(declared.length);

		const standIns = listExternalTools().filter((tool) => tool.replaces.length > 0);
		expect(standIns.map((tool) => tool.kind)).toEqual(standIns.map(() => "read"));
		expect(declared.filter((inApp) => !isExternalTool(inApp))).toEqual([]);
	});
});

describe("external tool contract — the declared tools", () => {
	it("declares 29 core tools: 14 reads, 13 writes, tool discovery and feedback", () => {
		const tools = coreTools();
		expect(tools).toHaveLength(29);
		expect(names(tools)).toEqual(Object.keys(EXTERNAL_TOOLS).slice(0, 29));
		expect(names(tools.filter((tool) => tool.kind === "write"))).toEqual(WRITE_TOOLS);
		expect(names(tools.filter((tool) => tool.kind === "meta"))).toEqual(["list_more_tools", "send_feedback"]);
		expect(tools.filter((tool) => tool.kind === "read")).toHaveLength(14);
	});

	it("breaks no contract rule", () => {
		const broken = listExternalTools()
			.map((tool) => ({ name: tool.name, violations: toolContractViolations(tool.name, tool) }))
			.filter((entry) => entry.violations.length > 0);
		expect(broken).toEqual([]);
	});

	it("uses only declared scopes and groups, and every scope and core group is used", () => {
		const tools = listExternalTools();
		const scopes = new Set(tools.map((tool) => tool.scope).filter((scope) => scope !== null));
		expect([...scopes].sort()).toEqual([...AGENT_SCOPES].sort());
		expect([...new Set(coreTools().map((tool) => tool.group))].sort()).toEqual([...CORE_GROUPS].sort());
		const declaredGroups: readonly string[] = TOOL_GROUPS;
		expect(tools.filter((tool) => !declaredGroups.includes(tool.group))).toEqual([]);
	});

	it("gates each write behind the scope the spec names", () => {
		const scopeOf = Object.fromEntries(
			listExternalTools().map((tool) => [tool.name, tool.scope]),
		);
		expect(scopeOf).toMatchObject({
			apply_design_patch: "design",
			create_project: "design",
			create_environment: "design",
			open_change_pull_request: "design",
			read_proposal: "read",
			list_delete_blockers: "read",
			decide_proposal_change: "design",
			place_proposal: "design",
			scan_repo: "plan",
			plan: "plan",
			cancel_job: "plan",
			request_apply: "apply",
			request_destroy: "destroy",
			request_release: "destroy",
			request_project_delete: "destroy",
			send_feedback: null,
		});
	});

	it("marks the approval requests destructive and every read non-destructive", () => {
		expect(EXTERNAL_TOOLS.request_apply.annotations.destructiveHint).toBe(true);
		expect(EXTERNAL_TOOLS.request_destroy.annotations.destructiveHint).toBe(true);
		expect(EXTERNAL_TOOLS.request_release.annotations.destructiveHint).toBe(true);
		expect(EXTERNAL_TOOLS.request_project_delete.annotations.destructiveHint).toBe(true);
		const reads = listExternalTools().filter((tool) => tool.kind === "read");
		expect(reads.map((tool) => ({ name: tool.name, ...tool.annotations }))).toEqual(
			reads.map((tool) => ({
				name: tool.name,
				readOnlyHint: true,
				destructiveHint: false,
				idempotentHint: true,
				openWorldHint: false,
			})),
		);
	});

	it("marks a write destructive unless it only adds", () => {
		// The protocol: `destructiveHint: false` means "the tool performs only additive updates". A tool
		// that replaces or removes a design's content, a staged change or an open pull request's file is
		// not one, though none of them reaches the cloud.
		const additive = coreTools()
			.filter((tool) => tool.kind !== "read" && !tool.annotations.destructiveHint)
			.map((tool) => tool.name);
		// `list_more_tools` is a read-only meta tool (readOnlyHint), not a write.
		expect(additive).toEqual(["list_more_tools", "create_project", "create_environment", "scan_repo", "plan", "send_feedback"]);
	});

	it("requires an idempotency key on every write that creates something", () => {
		const keyed = coreTools()
			.filter((tool) => "idempotency_key" in tool.inputSchema.shape)
			.map((tool) => tool.name);
		expect(keyed).toEqual(["apply_design_patch", "create_project", "scan_repo", "plan"]);
	});

	it("keys create_environment on the project and the name rather than a caller's key", () => {
		// `(project_id, name)` is unique, so a repeat finds what the first call made and answers
		// `exists` (lib/ai/mcp/design-deps.ts); it writes a record only, so it is closed-world.
		expect("idempotency_key" in EXTERNAL_TOOLS.create_environment.inputSchema.shape).toBe(false);
		expect(EXTERNAL_TOOLS.create_environment.annotations).toEqual({
			readOnlyHint: false,
			destructiveHint: false,
			idempotentHint: true,
			openWorldHint: false,
		});
	});

	it("keys open_change_pull_request on the staged state rather than a caller's key", () => {
		// The writer keys its render on the project, the synced commit and a digest of the staged rows
		// (lib/git/change-pr/keys.ts), so a repeat answers with the same render without a key; the tool
		// says so with idempotentHint, and touches GitHub, so it is open-world.
		expect("idempotency_key" in EXTERNAL_TOOLS.open_change_pull_request.inputSchema.shape).toBe(false);
		expect(EXTERNAL_TOOLS.open_change_pull_request.annotations).toEqual({
			readOnlyHint: false,
			destructiveHint: true,
			idempotentHint: true,
			openWorldHint: true,
		});
	});
});

describe("external tool contract — toolContractViolations", () => {
	const annotations = {
		readOnlyHint: false,
		destructiveHint: true,
		idempotentHint: true,
		openWorldHint: true,
	};

	it("accepts a complete write tool", () => {
		expect(toolContractViolations("do_thing", { kind: "write", scope: "plan", annotations })).toEqual(
			[],
		);
	});

	it("refuses a write tool with no scope", () => {
		const noScope: ToolContractCandidate = { kind: "write", annotations };
		const readScope: ToolContractCandidate = { kind: "write", scope: "read", annotations };
		const nullScope: ToolContractCandidate = { kind: "write", scope: null, annotations };
		for (const candidate of [noScope, readScope, nullScope]) {
			expect(toolContractViolations("do_thing", candidate)).toEqual([
				"a write tool must require one of design, plan, apply, destroy",
			]);
		}
	});

	it("refuses a tool with no annotations, naming every missing hint", () => {
		expect(toolContractViolations("do_thing", { kind: "write", scope: "plan" })).toEqual([
			"annotations must state readOnlyHint, destructiveHint, idempotentHint, openWorldHint",
		]);
	});

	it("refuses a tool that leaves one hint to the protocol default", () => {
		expect(
			toolContractViolations("do_thing", {
				kind: "write",
				scope: "plan",
				annotations: { readOnlyHint: false, idempotentHint: true, openWorldHint: true },
			}),
		).toEqual(["annotations must state destructiveHint"]);
	});

	it("refuses a write tool that calls itself read-only", () => {
		expect(
			toolContractViolations("do_thing", {
				kind: "write",
				scope: "plan",
				annotations: { ...annotations, readOnlyHint: true },
			}),
		).toEqual(["a write tool must not set readOnlyHint to true"]);
	});

	it("refuses a read tool with another scope or without the read-only hint", () => {
		expect(toolContractViolations("see_thing", { kind: "read", scope: "plan", annotations })).toEqual([
			"a read tool must require the read scope",
			"a read tool must not set readOnlyHint to false",
		]);
	});

	it("refuses a meta tool that requires a scope, and accepts one that does not", () => {
		expect(toolContractViolations("note", { kind: "meta", scope: "read", annotations })).toEqual([
			"a meta tool must not require a scope",
		]);
		expect(toolContractViolations("note", { kind: "meta", scope: null, annotations })).toEqual([]);
		expect(toolContractViolations("note", { kind: "meta", annotations })).toEqual([]);
	});

	it("refuses a name the protocol does not allow", () => {
		for (const name of ["", "has space", "comma,name", "x".repeat(129)]) {
			expect(toolContractViolations(name, { kind: "meta", annotations })).toEqual([
				"name must be 1 to 128 characters of A-Z a-z 0-9 _ - .",
			]);
		}
		expect(toolContractViolations("x".repeat(128), { kind: "meta", annotations })).toEqual([]);
		expect(toolContractViolations("admin.tools-v2_list", { kind: "meta", annotations })).toEqual([]);
	});

	it("refuses a name on the AI tool denylist", () => {
		expect(
			toolContractViolations("get_kubeconfig", {
				kind: "read",
				scope: "read",
				annotations: { ...annotations, readOnlyHint: true },
			}),
		).toEqual(["name is on the AI tool denylist"]);
	});
});

describe("external tool contract — schemas", () => {
	it("every input and output schema is an object at the JSON Schema root", () => {
		const tools = listExternalTools();
		const roots = tools.map((tool) => ({
			name: tool.name,
			inputIsObject: tool.inputSchema instanceof z.ZodObject,
			outputIsObject: tool.outputSchema instanceof z.ZodObject,
			input: z.toJSONSchema(tool.inputSchema, { io: "input" }).type,
			output: z.toJSONSchema(tool.outputSchema, { io: "output" }).type,
		}));
		expect(roots).toEqual(
			tools.map((tool) => ({
				name: tool.name,
				inputIsObject: true,
				outputIsObject: true,
				input: "object",
				output: "object",
			})),
		);
	});

	it("gives every tool a title of its own that fits a directory listing", () => {
		const titles = listExternalTools().map((tool) => tool.title);
		expect(titles.filter((title) => title.trim().length === 0)).toEqual([]);
		expect(titles.filter((title) => title.length > TOOL_TITLE_MAX)).toEqual([]);
		const folded = titles.map((title) => title.toLowerCase());
		expect(titles.filter((_, i) => folded.indexOf(folded[i]) !== i)).toEqual([]);
	});

	it("titles a request tool as a request, and no other tool as one", () => {
		const misread = listExternalTools()
			.filter((tool) => tool.name.startsWith("request_") !== tool.title.startsWith("Request "))
			.map((tool) => tool.name);
		expect(misread).toEqual([]);
	});

	it("every tool has a description, and names its arguments in snake_case", () => {
		const tools = listExternalTools();
		expect(
			tools.filter((tool) => tool.description.length <= 20).map((tool) => tool.name),
		).toEqual([]);
		const badArguments = tools.flatMap((tool) =>
			Object.keys(tool.inputSchema.shape)
				.filter((key) => !/^[a-z][a-z0-9_]*$/.test(key))
				.map((key) => `${tool.name}.${key}`),
		);
		expect(badArguments).toEqual([]);
	});

	it("wait_for_job takes exactly one of job_id and approval_id, and at most 110 seconds (A-22)", () => {
		const input = EXTERNAL_TOOLS.wait_for_job.inputSchema;
		expect(input.safeParse({ job_id: "j1" }).success).toBe(true);
		expect(input.safeParse({ approval_id: "a1", timeout_s: 110 }).success).toBe(true);
		expect(input.safeParse({}).success).toBe(false);
		expect(input.safeParse({ job_id: "j1", approval_id: "a1" }).success).toBe(false);
		expect(input.safeParse({ job_id: "j1", timeout_s: 111 }).success).toBe(false);
	});

	it("an approval request returns its status, an 8-character digest prefix, and a job only once consumed", () => {
		const output = EXTERNAL_TOOLS.request_apply.outputSchema;
		const pending = {
			approval_id: "apr_1",
			status: "pending",
			approve_url: "https://console.example/approvals/apr_1",
			digest_prefix: "9f3c1a7e",
			expires_at: "2026-11-17T12:00:00Z",
			job_id: null,
		};
		expect(output.parse(pending)).toEqual(pending);
		expect(output.parse({ ...pending, status: "consumed", job_id: "job_1" }).job_id).toBe("job_1");
		expect(output.safeParse({ ...pending, digest_prefix: "9f3c" }).success).toBe(false);
		expect(output.safeParse({ ...pending, status: "queued" }).success).toBe(false);
		expect(EXTERNAL_TOOLS.request_destroy.outputSchema).toBe(output);
	});

	it("request_apply names a plan; request_destroy names the environment, whose applied plan the server finds", () => {
		expect(Object.keys(EXTERNAL_TOOLS.request_apply.inputSchema.shape)).toEqual(["plan_job_id", "reason"]);
		expect(Object.keys(EXTERNAL_TOOLS.request_destroy.inputSchema.shape)).toEqual([
			"project_id",
			"environment_id",
			"reason",
		]);
	});

	it("tells the calling model, in each approval tool, that a person approves and no tool does", () => {
		for (const name of ["request_apply", "request_destroy", "request_release", "request_project_delete"] as const) {
			const { description } = EXTERNAL_TOOLS[name];
			expect(description).toContain("No tool approves");
			expect(description).toContain("wait_for_job");
			expect(description).toContain("call request_");
		}
	});

	it("apply_design_patch takes add, remove and replace operations and at least one of them", () => {
		const input = EXTERNAL_TOOLS.apply_design_patch.inputSchema;
		const base = { project_id: "p1", base_revision: 3, idempotency_key: "key-12345" };
		const op = { op: "replace", path: "/cluster/node_max", value: 5 };
		expect(input.safeParse({ ...base, patch: [op] }).success).toBe(true);
		expect(input.safeParse({ ...base, patch: [] }).success).toBe(false);
		expect(input.safeParse({ ...base, patch: [{ ...op, op: "move" }] }).success).toBe(false);
		expect(input.safeParse({ ...base, patch: [op], idempotency_key: "short" }).success).toBe(false);
	});

	it("validate_design accepts any JSON object, so problems come back as data", () => {
		const input = EXTERNAL_TOOLS.validate_design.inputSchema;
		expect(input.safeParse({ design: { anything: [1, "two", null, { deep: true }] } }).success).toBe(
			true,
		);
		expect(input.safeParse({ design: "not an object" }).success).toBe(false);
	});

	it("each list_resources item shape survives the tool's output schema unchanged", () => {
		const samples = {
			project: {
				id: "p1",
				name: "api",
				slug: "api",
				status: "ACTIVE",
				provider: "hetzner",
				region: "fsn1",
				environment: "staging",
			},
			job: {
				id: "j1",
				type: "PLAN",
				status: "SUCCESS",
				project: "api",
				environment_id: "e1",
				provider: "hetzner",
				created_at: "2026-11-17T10:00:00Z",
				completed_at: null,
			},
			runner: {
				id: "r1",
				name: "runner-1",
				operator: "managed",
				status: "ONLINE",
				version: "1.2.3",
				online: true,
			},
			cluster: {
				id: "c1",
				project_id: "p1",
				name: "api",
				region: "fsn1",
				environment: "staging",
				status: "ACTIVE",
				provider: "hetzner",
				cluster: {
					name: "api-staging",
					endpoint: "https://10.0.0.1:6443",
					version: "1.33",
					argocd_url: null,
					status: "ACTIVE",
				},
				databases: [{ name: "main", engine: "postgres", endpoint: null }],
				caches: [{ name: "cache", engine: "valkey" }],
				dns: { domain: "example.com", enabled: true },
				control_plane_nodes: { count: 3, healthy: 2, read_at: "2026-12-30T10:00:00.000Z" },
				version_state: "not_read",
				version_running: null,
				version_designed: "1.33",
				version_read_at: null,
				version_last_read_at: "2026-12-30T10:00:00.000Z",
				version_drift: "unknown",
				version_drift_level: null,
				node_pools_differing: [],
				support_end: null,
				support_plan: null,
				support_days_left: null,
				support_warning: null,
				support_source: null,
				support_source_url: null,
				support_as_of: null,
				version_note: "kubectl version: the API server did not answer",
			},
			connector: {
				slug: "github",
				name: "GitHub",
				category: "git",
				status: "available",
				connected: false,
				token_health: null,
				health: null,
				accounts: [],
			},
			cloud_identity: { id: "ci1", name: "prod", display_id: "1234", provider: "aws" },
			approval: {
				id: "a1",
				status: "pending",
				operation: "destroy",
				project_id: "p1",
				project: "api",
				environment_id: null,
				environment: null,
				plan_job_id: null,
				digest_prefix: "abcd1234",
				requested_by: null,
				requested_through: "service_token",
				requested_through_name: "ci",
				created_at: "2026-12-26T10:00:00Z",
				expires_at: "2026-12-26T11:00:00Z",
				decided_at: null,
				decided_by: null,
				consumed_job_id: null,
				approve_url: "https://console.example/approvals/a1",
			},
			alert: ALERT_SAMPLE,
			agent_connection: {
				id: "g1",
				client_id: "client-1",
				name: "Claude Code",
				verified: true,
				scopes: ["read", "plan"],
				project_ids: null,
				connected_at: "2026-12-26T10:00:00Z",
				current: true,
			},
		} satisfies Record<keyof typeof LIST_ITEM_SCHEMAS, object>;

		expect(Object.keys(samples).sort()).toEqual(Object.keys(LIST_ITEM_SCHEMAS).sort());
		const output = EXTERNAL_TOOLS.list_resources.outputSchema;
		for (const [kind, item] of Object.entries(samples)) {
			const result = { kind, items: [item], truncated: false, next_cursor: null };
			expect(output.parse(result)).toEqual(result);
		}
		// A field that belongs to no kind is refused rather than dropped.
		expect(
			output.safeParse({
				kind: "runner",
				items: [{ ...samples.runner, token: "secret" }],
				truncated: false,
				next_cursor: null,
			}).success,
		).toBe(false);
	});

	it("each get_resource shape survives the tool's output schema unchanged", () => {
		const samples = {
			project: {
				id: "p1",
				name: "api",
				status: "ACTIVE",
				region: "fsn1",
				provider: "hetzner",
				environment: "staging",
				environment_id: "e1",
				environments: [{ id: "e1", name: "staging", stage: "staging", status: "ACTIVE", is_default: true }],
				components: { cluster: { version: "1.33" }, databases: [] },
			},
			design: {
				project_id: "p1",
				environment_id: "e1",
				revision: 4,
				design: { nodes: [], edges: [] },
			},
			job: {
				id: "j1",
				type: "PLAN",
				status: "FAILED",
				error: "boom",
				project_id: "p1",
				environment_id: "e1",
				created_at: "2026-11-17T10:00:00Z",
				completed_at: "2026-11-17T10:02:00Z",
			},
			drift: {
				has_data: true,
				in_sync: false,
				drifted: [{ address: "x" }],
				scanned_at: null,
				truncated: true,
				omitted: 3,
				console_url: "https://console.example/acme/~/evidence",
			},
			cloud_inventory: { cloud_identity_id: "ci1", inventory: { networks: [] }, truncated: false, omitted: 0, console_url: null },
			scan: { scan_status: "PENDING", stack: null, proposed: null },
			approval: {
				id: "a1",
				status: "pending",
				operation: "deploy",
				project_id: "p1",
				project: "shop",
				environment_id: "e1",
				environment: "prod",
				plan_job_id: "j1",
				digest_prefix: "abcd1234",
				requested_by: "Ada",
				requested_through: "agent_oauth",
				requested_through_name: "Claude Code",
				created_at: "2026-12-26T10:00:00Z",
				expires_at: "2026-12-26T11:00:00Z",
				decided_at: null,
				decided_by: null,
				consumed_job_id: null,
				approve_url: "https://console.example/acme/~/approvals?selected=a1",
				note: "ship it",
				decision_reason: null,
			},
			alert: { ...ALERT_SAMPLE, summary: "The deploy failed at apply." },
		} satisfies Record<keyof typeof RESOURCE_SCHEMAS, object>;

		expect(Object.keys(samples).sort()).toEqual(Object.keys(RESOURCE_SCHEMAS).sort());
		const output = EXTERNAL_TOOLS.get_resource.outputSchema;
		for (const [kind, resource] of Object.entries(samples)) {
			const result = { kind, resource };
			expect(output.parse(result)).toEqual(result);
		}
	});

	it("each get_usage shape survives the tool's output schema unchanged", () => {
		const samples = {
			runner_minutes: {
				plan: "pro",
				used_minutes: 47,
				included_minutes: 200,
				overage_minutes: 0,
				overage_cost: { amount_minor: 0, currency: "usd" },
				running_jobs: 1,
				max_concurrent_jobs: 2,
				period_start: "2026-11-01T00:00:00Z",
				period_end: "2026-12-01T00:00:00Z",
			},
			ai: {
				enabled: true,
				tier: "pro",
				session_used: 1,
				session_budget: 10,
				session_reset_at: null,
				weekly_used: 3,
				weekly_budget: 50,
				weekly_reset_at: "2026-11-23T00:00:00Z",
				purchased_balance: null,
			},
			billing: {
				hosted: true,
				has_org: true,
				plan: "pro",
				status: "active",
				state: "active",
				seats: 5,
				member_count: 4,
				unit_amount: { amount_minor: 2900, currency: "eur" },
				cancel_at_period_end: false,
				current_period_end: "2026-12-01T00:00:00Z",
			},
		} satisfies Record<keyof typeof USAGE_SCHEMAS, object>;

		expect(Object.keys(samples).sort()).toEqual(Object.keys(USAGE_SCHEMAS).sort());
		const output = EXTERNAL_TOOLS.get_usage.outputSchema;
		for (const [kind, usage] of Object.entries(samples)) {
			const result = { kind, usage };
			expect(output.parse(result)).toEqual(result);
		}
	});
});

describe("external tool contract — URL scoping", () => {
	it("parses a URL with no scoping parameters to the unscoped query", () => {
		expect(parsed("")).toEqual(UNSCOPED);
	});

	it("turns readonly on for the bare parameter and off only for false or 0", () => {
		expect(parsed("readonly").readonly).toBe(true);
		expect(parsed("readonly=true").readonly).toBe(true);
		expect(parsed("readonly=1").readonly).toBe(true);
		expect(parsed("readonly=false").readonly).toBe(false);
		expect(parsed("readonly=0").readonly).toBe(false);
	});

	it("reads the project pin and the feature groups", () => {
		expect(parsed("project=p1&features=design,%20jobs")).toEqual({
			readonly: false,
			projectId: "p1",
			features: ["design", "jobs"],
		});
	});

	it("reads ?features=all as every group", () => {
		expect(parsed("features=all").features).toEqual([...TOOL_GROUPS]);
		expect(parsed("features=jobs,all").features).toEqual([...TOOL_GROUPS]);
	});

	it("leaves identity governance to the route: the URL cannot ask for the access tools by default", () => {
		expect(parsed("identityGovernance=true").identityGovernance).toBeUndefined();
	});

	it("refuses an unknown or empty feature list and an empty project", () => {
		expect(refusal("features=design,nope")).toContain("features must be");
		expect(refusal("features=")).toContain("features must be");
		expect(refusal("project=")).toBe("project must name a project id.");
		expect(refusal("project=%20")).toBe("project must name a project id.");
	});

	it("lists all 29 core tools to a token with every scope under ?features=all", () => {
		expect(selectExternalTools({ query: ALL, scopes: AGENT_SCOPES }).filter(isCore)).toHaveLength(29);
	});

	it("lists 23 core tools by default, and no more than 30 in all to an organization with no SSO or SCIM (A-20)", () => {
		const listed = selectExternalTools({ query: UNSCOPED, scopes: AGENT_SCOPES });
		expect(listed.filter(isCore)).toHaveLength(23);
		expect(names(listed)).toContain("list_more_tools");
		expect(listed.length).toBeLessThanOrEqual(DEFAULT_LIST_LIMIT);
		expect(listed.filter((tool) => !isCore(tool))).toEqual([]);
	});

	it("with no ?features=, can call every tool the scopes allow, listed or not; with ?features=, only the named groups", () => {
		const every = names(listExternalTools());
		expect(names(callableExternalTools({ query: UNSCOPED, scopes: AGENT_SCOPES }))).toEqual(every);
		expect(names(registeredExternalTools({ query: UNSCOPED, scopes: AGENT_SCOPES }))).toEqual(every);
		const design = { ...UNSCOPED, features: ["design" as const] };
		expect(names(callableExternalTools({ query: design, scopes: AGENT_SCOPES }))).toEqual(
			names(selectExternalTools({ query: design, scopes: AGENT_SCOPES })),
		);
		// Registered still, so a call outside the named groups is answered with what a person changes.
		expect(names(registeredExternalTools({ query: design, scopes: AGENT_SCOPES }))).toEqual(every);
		// The scopes and ?readonly narrow what is callable exactly as they narrow what is listed.
		const readOnly = names(callableExternalTools({ query: { ...UNSCOPED, readonly: true }, scopes: AGENT_SCOPES }));
		expect(readOnly).toEqual(names(selectExternalTools({ query: { ...ALL, readonly: true }, scopes: AGENT_SCOPES })));
		expect(names(callableExternalTools({ query: UNSCOPED, scopes: ["read"] }))).toEqual(
			names(selectExternalTools({ query: ALL, scopes: ["read"] })),
		);
	});

	it("keeps the default list at 30 or fewer whatever the other domains declare", () => {
		// Every tool any domain adds is counted here: a new default tool past the limit fails this.
		const defaults = listExternalTools().filter((tool) => inDefaultList(tool, false));
		expect(defaults.length).toBeLessThanOrEqual(DEFAULT_LIST_LIMIT);
	});

	it("adds the access group to the default list only for an organization that uses SSO or SCIM", () => {
		const governed = selectExternalTools({ query: { ...UNSCOPED, identityGovernance: true }, scopes: AGENT_SCOPES });
		expect(governed.filter((tool) => !isCore(tool)).length).toBeGreaterThan(0);
	});

	it("lists 16 core tools under readonly with ?features=all, none of them a write", () => {
		const listed = selectExternalTools({
			query: { ...ALL, readonly: true },
			scopes: AGENT_SCOPES,
		});
		expect(listed.filter(isCore)).toHaveLength(16);
		expect(listed.filter((tool) => tool.kind === "write")).toEqual([]);
		expect(names(listed).filter((name) => WRITE_TOOLS.some((write) => write === name))).toEqual([]);
		expect(names(listed)).toContain("send_feedback");
	});

	it("lists a read-scoped token the same tools without readonly as readonly lists", () => {
		const readScope: AgentScope[] = ["read"];
		expect(names(selectExternalTools({ query: UNSCOPED, scopes: readScope }))).toEqual(
			names(selectExternalTools({ query: { ...UNSCOPED, readonly: true }, scopes: AGENT_SCOPES })),
		);
		expect(names(selectExternalTools({ query: ALL, scopes: readScope }))).toEqual(
			names(selectExternalTools({ query: { ...ALL, readonly: true }, scopes: AGENT_SCOPES })),
		);
	});

	it("lists a write only to a token carrying that write's scope", () => {
		const planOnly = names(selectExternalTools({ query: UNSCOPED, scopes: ["read", "plan"] }));
		expect(planOnly).toContain("plan");
		expect(planOnly).toContain("cancel_job");
		expect(planOnly).not.toContain("request_apply");
		expect(planOnly).not.toContain("request_destroy");
		expect(planOnly).not.toContain("request_release");
		expect(planOnly).not.toContain("request_project_delete");
		expect(planOnly).not.toContain("create_project");

		const noScopes = names(selectExternalTools({ query: UNSCOPED, scopes: [] }));
		expect(noScopes).toEqual(["list_more_tools", "send_feedback"]);

		// An access change request needs the apply scope, so a read-and-plan token is offered none.
		const access: readonly string[] = ACCESS_TOOL_NAMES;
		const accessWrites = listExternalTools().filter((tool) => access.includes(tool.name) && tool.kind === "write");
		expect(accessWrites.filter((tool) => planOnly.includes(tool.name))).toEqual([]);
	});

	it("narrows the list to the named feature groups, in listing order", () => {
		const listed = selectExternalTools({
			query: { ...UNSCOPED, features: ["jobs", "docs"] },
			scopes: AGENT_SCOPES,
		});
		expect(names(listed)).toEqual(["search_docs", "list_more_tools", "wait_for_job", "get_job_logs", "cancel_job"]);
	});
});

describe("external tool contract — TOOLS.md", () => {
	it("carries exactly the table the contract renders", () => {
		const doc = readFileSync(join(__dirname, "../../../../lib/ai/TOOLS.md"), "utf8");
		const start = "<!-- external-tools:start -->\n";
		const end = "\n<!-- external-tools:end -->";
		const from = doc.indexOf(start);
		const to = doc.indexOf(end);

		expect(from).toBeGreaterThanOrEqual(0);
		expect(to).toBeGreaterThan(from);
		expect(doc.slice(from + start.length, to)).toBe(renderToolTable());
	});
});

describe("external tool contract — the access group (EDN-P0)", () => {
	/** A complete access read, as a feature module declares one. */
	const read: ExternalToolContract = {
		title: "Read the SSO policy",
		description: "Whether SSO is enforced, and which members it would lock out.",
		kind: "read",
		scope: ACCESS_READ_SCOPE,
		group: ACCESS_GROUP,
		annotations: ACCESS_READ,
		inputSchema: z.object({}),
		outputSchema: z.object({ enforced: z.boolean(), locked_out: z.array(z.object({ email: z.string() })) }),
		replaces: [],
	};

	/** A complete access write: a change request a person approves. */
	const write = {
		title: "Request an SSO policy change",
		description: "Ask a person to turn SSO enforcement on or off.",
		kind: "write",
		scope: ACCESS_CHANGE_SCOPE,
		group: ACCESS_GROUP,
		annotations: ACCESS_CHANGE_REQUEST,
		inputSchema: accessChangeInput({ enforced: z.boolean() }),
		outputSchema: accessChangeRequestOutput,
		replaces: [],
	} satisfies ExternalToolContract;

	it("lists, handles and holds to the rule exactly the tools the feature modules declare", () => {
		const declared = listExternalTools().filter((tool) => !isCore(tool));
		expect(names(declared)).toEqual([...ACCESS_TOOL_NAMES]);
		expect(Object.keys(createAccessHandlers()).sort()).toEqual([...ACCESS_TOOL_NAMES].sort());
		const broken = declared
			.map((tool) => ({ name: tool.name, violations: accessContractViolations(tool) }))
			.filter((entry) => entry.violations.length > 0);
		expect(broken).toEqual([]);
	});

	it("accepts a complete read and a complete change request, under the general rules too", () => {
		expect(accessContractViolations(read)).toEqual([]);
		expect(accessContractViolations(write)).toEqual([]);
		expect(toolContractViolations("get_sso_policy", read)).toEqual([]);
		expect(toolContractViolations("request_sso_policy_change", write)).toEqual([]);
	});

	it("refuses a read that asks for more than the read scope", () => {
		expect(accessContractViolations({ ...read, scope: "apply" })).toEqual([
			"an access read must require the read scope",
		]);
	});

	it("refuses a write that could make the change instead of requesting it", () => {
		expect(accessContractViolations({ ...write, outputSchema: z.object({ enforced: z.boolean() }) })).toEqual([
			"an access write must return accessChangeRequestOutput: it requests a change, never makes one",
		]);
		expect(accessContractViolations({ ...write, scope: "design" })).toEqual([
			"an access change request must require the apply scope",
		]);
		expect(accessContractViolations({ ...write, inputSchema: z.object({ enforced: z.boolean() }) })).toEqual([
			"an access write must take a reason and an idempotency key (accessChangeInput)",
		]);
	});

	it("refuses a secret in either direction, at any depth", () => {
		expect(
			accessContractViolations({
				...read,
				outputSchema: z.object({ credentials: z.array(z.object({ id: z.string(), bearer_token: z.string() })) }),
			}),
		).toEqual(["an access tool must not carry a secret: bearer_token"]);
		expect(
			accessContractViolations({
				...write,
				inputSchema: accessChangeInput({ url: z.string(), signing_secret: z.string() }),
			}),
		).toEqual(["an access tool must not carry a secret: signing_secret"]);
	});

	it("refuses an output with an open record, which could carry a field nobody named", () => {
		expect(
			accessContractViolations({ ...read, outputSchema: z.object({ config: z.record(z.string(), z.string()) }) }),
		).toEqual(["an access tool's output must name every field it can carry"]);
	});

	it("refuses a tool outside the access group, and a meta tool", () => {
		expect(accessContractViolations({ ...read, group: "resources" })).toEqual([
			"an access tool must be in the access group",
		]);
		expect(accessContractViolations({ ...read, kind: "meta", scope: null })).toEqual([
			"an access tool must be a read or a change request",
		]);
	});

	it("reads a field as a secret by its words, not by a substring", () => {
		for (const name of ["client_secret", "password", "bearer", "token", "api_key", "privateKey", "SCIM_TOKEN"]) {
			expect(isSecretFieldName(name)).toBe(true);
		}
		for (const name of [
			"token_prefix",
			"key_id",
			"idempotency_key",
			"public_key",
			"expires_at",
			"credentials",
			"second_factor",
			"tokens_issued",
		]) {
			expect(isSecretFieldName(name)).toBe(false);
		}
	});

	it("refuses every name for enrolling a second factor, which is console-only", () => {
		for (const name of ["enrol_totp", "enroll_passkey", "register_webauthn", "start_enrolment"]) {
			expect(toolContractViolations(name, read)).toEqual(["name is on the AI tool denylist"]);
		}
		expect(toolContractViolations("list_member_second_factors", read)).toEqual([]);
	});

	it("serves a write by recording a change request, and answers with that request", async () => {
		const recorded: AccessChangeRequest[] = [];
		const deps: AccessHandlerDeps = {
			requestChange: async (_actor, request) => {
				recorded.push(request);
				return {
					id: "apr_1",
					status: "pending",
					digest_prefix: "abcd1234",
					expires_at: "2026-12-04T13:00:00.000Z",
					approve_path: "/acme/approvals?approval=apr_1",
					// The store answers the RECORDED summary (EDN-P1): a repeated key's first request.
					summary: request.summary,
				};
			},
		};
		const handler = servedAccessChange("sso_policy", "request_sso_policy_change", write, deps, (input) => ({
			summary: input.enforced ? "Turn SSO enforcement on." : "Turn SSO enforcement off.",
			change: { enforced: input.enforced },
		}));
		const ctx = { actor: actorFixture(), appOrigin: "https://alethialabs.io" };

		const result = await handler.call({ enforced: true, idempotency_key: "key-0001", reason: "audit" }, ctx);

		expect(handler.scope).toBe("apply");
		expect(result).toEqual({
			approval_id: "apr_1",
			status: "pending",
			approve_url: "https://alethialabs.io/acme/approvals?approval=apr_1",
			digest_prefix: "abcd1234",
			summary: "Turn SSO enforcement on.",
			expires_at: "2026-12-04T13:00:00.000Z",
		});
		expect(recorded).toEqual([
			{
				feature: "sso_policy",
				tool: "request_sso_policy_change",
				summary: "Turn SSO enforcement on.",
				change: { enforced: true },
				reason: "audit",
				idempotencyKey: "mcp:access:key-0001",
			},
		]);
	});

	it("refuses a change request while no write path is registered for the setting, and never makes the change", async () => {
		// The store over a family table with nothing registered: what a setting whose parity unit has not
		// landed gets. The default table cannot stand in for it once every unit has registered its family.
		const unregistered = createAccessChangeStore(() => null);
		const handler = servedAccessChange("sso_policy", "request_sso_policy_change", write, unregistered, () => ({
			summary: "Turn SSO enforcement on.",
			change: { enforced: true },
		}));
		const ctx = { actor: actorFixture(), appOrigin: "https://alethialabs.io" };
		const call = handler.call({ enforced: true, idempotency_key: "key-0001" }, ctx);
		await expect(call).rejects.toBeInstanceOf(McpToolRefusal);
		await expect(call).rejects.toMatchObject({ code: "approval_unavailable" });
	});
});

// Agent-path QA, 2026-12-24: a model reads only the schema and the description. A job status typed as
// a bare string gave it nothing to branch on, `stage` promised a step it never reported, and
// list_resources said "truncated" without saying how to see the rest; it now pages by cursor.
describe("the descriptions a model decides from", () => {
	/** The enum's values every description of a job status must name. */
	const JOB_STATUSES = provisionJobStatus.enumValues;

	it("names every job status wherever a job's status is reported", () => {
		const described = [
			LIST_ITEM_SCHEMAS.job.shape.status.description,
			RESOURCE_SCHEMAS.job.shape.status.description,
			EXTERNAL_TOOLS.wait_for_job.outputSchema.shape.status.description,
		];
		for (const text of described) {
			for (const status of JOB_STATUSES) expect(text).toContain(status);
		}
	});

	it("names every approval status wait_for_job can report", () => {
		const text = EXTERNAL_TOOLS.wait_for_job.outputSchema.shape.status.description ?? "";
		for (const status of EXTERNAL_TOOLS.request_apply.outputSchema.shape.status.options) {
			expect(text).toContain(status);
		}
	});

	it("reports a stage that is never empty (A-22)", () => {
		const stage = EXTERNAL_TOOLS.wait_for_job.outputSchema.shape.stage;
		expect(stage.safeParse(null).success).toBe(false);
		expect(stage.safeParse("").success).toBe(false);
		expect(stage.description).toContain("never empty");
	});

	it("tells a model how to reach items past a truncated list: the next page's cursor", () => {
		expect(EXTERNAL_TOOLS.list_resources.description).toContain("when next_cursor is not null, pass it as cursor");
		expect(EXTERNAL_TOOLS.list_resources.outputSchema.shape.next_cursor.description).toContain("Pass it as cursor");
	});

	it("says how to change a region, and that AWS and Alibaba refuse a move over resources", () => {
		expect(EXTERNAL_TOOLS.apply_design_patch.description).toContain("/project/region");
		expect(EXTERNAL_TOOLS.apply_design_patch.description).toMatch(/AWS and Alibaba/);
	});
});
