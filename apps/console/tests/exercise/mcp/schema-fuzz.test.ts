// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// Schema fuzz of every declared remote MCP tool (product exercise PX-L4, #9382; wave spec §4.3).
//
// For each of the declared tools (listExternalTools(): 46 at the time of writing, 26 core and 20
// access), the JSON Schema the route ADVERTISES in `tools/list` drives a seeded generator of valid
// arguments (with prompt-injection, markup, SQL and unicode free text) and of invalid ones (a missing
// required property, a wrong type, null, past every length and numeric bound, a non-integer, a
// non-member of an enum, an extra property, a non-object root). Each is sent through the route.
//
// THE ORACLE is the tool's own zod schema plus its refusal of a key the schema does not name — the
// validator the server runs. Asserted:
//   · no answer is a 5xx or a non-JSON-RPC body; every refusal names a reason;
//   · a call the validator refuses never reaches the handler (no partial write can follow);
//   · a call it accepts reaches the handler once, with exactly the parsed input, and its result is
//     the handler's answer, matching the declared output shape;
//   · at least one advertised-valid sample is accepted per tool, so no tool is uncallable from what
//     it advertises;
//   · every mutation the ADVERTISED schema forbids is refused, so the advertised schema and the
//     validator do not drift apart;
//   · every call that reaches the server writes one agent_tool_calls row through the REAL recorder
//     (lib/ai/mcp/call-log.ts, #9453): `ok` for a call that ran, `refused` with `invalid_arguments`
//     for one the validator turned away — and no row ever carries an argument.
//
// WHAT IS STOOD IN: OAuth and the actor (a full-scope token), and the tool handlers (stand-ins that
// record being reached — tests/exercise/mcp/stand-ins.ts). The route, the SDK, buildMcpServer, the
// advertised schemas and recordToolCall are the real ones. A red case prints its seed.

import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => {
	const inserted: unknown[] = [];
	/** Hits per rate-limit key, reset per test: the refusal budget is per minute, a test is not. */
	const hits = new Map<string, number>();
	return { inserted, hits };
});

vi.mock("@better-auth/mcp", () => ({
	mcp: vi.fn(() => ({ id: "mcp" })),
	requireMcpAuth:
		(_auth: unknown, handler: (req: Request, claims: Record<string, unknown>) => Promise<Response>) =>
		(req: Request) =>
			handler(req, { sub: "user-1", azp: "client-1", scope: "read design plan apply destroy" }),
}));
vi.mock("@/lib/auth", () => ({ auth: {}, mcpResourceUrl: "https://alethialabs.io/api/mcp" }));
vi.mock("@/lib/ai/mcp/actor", () => ({
	resolveMcpActor: vi.fn(async () => ({
		ok: true,
		actor: {
			userId: "user-1",
			orgId: "org-1",
			credential: "agent_oauth",
			credentialRef: "client-1",
			ceiling: { scopes: ["read", "design", "plan", "apply", "destroy"], projectIds: null },
		},
	})),
}));
vi.mock("@/lib/billing/ai-guard", () => ({ isAiSurfaceEnabled: vi.fn(async () => true) }));
vi.mock("@/lib/enterprise", () => ({ getEnterprise: () => null }));

// The real server, with the matrix's stand-in handlers and the REAL call record.
vi.mock("@/lib/ai/mcp/server", async () => {
	const actual = await vi.importActual<typeof import("@/lib/ai/mcp/server")>("@/lib/ai/mcp/server");
	const { matrixHandlers } = await import("./stand-ins");
	return {
		...actual,
		buildMcpServer: (ctx: Parameters<typeof actual.buildMcpServer>[0]) =>
			actual.buildMcpServer({ ...ctx, handlers: matrixHandlers("answer") }),
	};
});

// recordToolCall's database: every row it would insert is captured.
vi.mock("@/lib/db", () => ({
	withActorScope: vi.fn(async (_actor: unknown, fn: (tx: unknown) => unknown) =>
		fn({
			insert: () => ({
				values: async (row: unknown) => {
					db.inserted.push(row);
				},
			}),
		}),
	),
}));

// The refusal budget's limiter (lib/rate-limit.ts) over an in-memory count, so the cap is the real
// arithmetic and no database is needed.
vi.mock("@/lib/rate-limit", () => ({
	checkRateLimit: vi.fn(async (key: string, limit: number) => {
		const hits = (db.hits.get(key) ?? 0) + 1;
		if (hits > limit) return { ok: false, remaining: 0 };
		db.hits.set(key, hits);
		return { ok: true, remaining: limit - hits };
	}),
}));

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
import { listExternalTools, type NamedExternalTool } from "@/lib/ai/mcp/surface";
import { type CallOutcome, type ListedTool, listedTools, MCP_URL, outcomeOf, refusalReason, rpc } from "./route-client";
import {
	ARGUMENT_SENTINEL,
	generateValid,
	isJsonObject,
	isRecord,
	type JsonValue,
	mutationsOf,
	seededRandom,
	stringsIn,
	withoutSentinel,
} from "./schema-gen";
import { plannedOutputs, reached } from "./stand-ins";

/** Advertised-valid samples per tool. */
const VALID_SAMPLES = 24;

/** Seeds tried to synthesise one valid output per tool. */
const OUTPUT_SEEDS = 200;

/** The columns an agent_tool_calls row may carry (lib/ai/mcp/call-log.ts, recordToolCall). None is an argument. */
const RECORD_COLUMNS: ReadonlySet<string> = new Set([
	"org_id",
	"user_id",
	"tool",
	"client_id",
	"credential",
	"latency_ms",
	"outcome",
	"error_class",
	"approval_id",
	"approval_status",
]);

/** A stable seed per tool, so a red case names a reproducible value. */
function seedOf(name: string, i: number): number {
	let h = 2166136261;
	for (const ch of name) h = Math.imul(h ^ ch.charCodeAt(0), 16777619);
	return (h ^ (i * 0x9e3779b1)) >>> 0;
}

const DECLARED = listExternalTools();
/** The URL that lists every declared tool: the default list leaves some out (A-20). */
const EVERY_TOOL_URL = `${MCP_URL}?features=all`;
let advertised = new Map<string, ListedTool>();

beforeAll(async () => {
	const answer = await rpc(1, "tools/list", {}, { url: EVERY_TOOL_URL });
	if (answer.status !== 200) throw new Error(`tools/list answered ${answer.status}`);
	const tools = listedTools(answer);
	if (tools === null) throw new Error(`tools/list did not answer a tool list: ${JSON.stringify(answer.body).slice(0, 300)}`);
	advertised = new Map(tools.map((tool) => [tool.name, tool]));

	// One valid output per tool, synthesised from its ADVERTISED output schema and checked by its own.
	for (const tool of DECLARED) {
		const schema = advertised.get(tool.name)?.outputSchema;
		if (!schema) continue;
		for (let i = 0; i < OUTPUT_SEEDS; i++) {
			// Outputs carry no sentinel: a result's id may be recorded (approval_id), an argument may not.
			const value = withoutSentinel(generateValid(schema, schema, seededRandom(seedOf(`${tool.name}:out`, i))));
			if (isRecord(value) && tool.outputSchema.safeParse(value).success) {
				plannedOutputs.set(tool.name, value);
				break;
			}
		}
	}
});

beforeEach(() => {
	db.hits.clear();
});

/** True when the outcome is a refusal that says why. */
function refusedWithReason(outcome: CallOutcome): boolean {
	return outcome.kind !== "result" && refusalReason(outcome).trim().length > 0;
}

/** Calls `tool` with `args` and checks the route-level invariants every call shares. */
async function callAndCheck(tool: NamedExternalTool, args: JsonValue, label: string) {
	const reachedBefore = reached.length;
	const rowsBefore = db.inserted.length;
	const answer = await rpc(2, "tools/call", { name: tool.name, arguments: args }, { url: EVERY_TOOL_URL });
	const outcome = outcomeOf(answer);
	expect(answer.status, `${label}: a 5xx or other HTTP failure`).toBeLessThan(500);
	expect(answer.rpc, `${label}: the body is not a JSON-RPC response`).not.toBeNull();
	const reachedNow = reached.slice(reachedBefore);
	const rows = db.inserted.slice(rowsBefore);
	// Every row the real recorder wrote: its columns only, and no argument in any of them.
	const argumentStrings = stringsIn(args).filter((s) => s.length >= 12);
	for (const row of rows) {
		expect(isRecord(row), `${label}: the recorded row is not an object`).toBe(true);
		if (!isRecord(row)) continue;
		expect(Object.keys(row).filter((key) => !RECORD_COLUMNS.has(key)), `${label}: unexpected record columns`).toEqual([]);
		const serialised = JSON.stringify(row);
		expect(serialised.includes(ARGUMENT_SENTINEL), `${label}: agent_tool_calls recorded an argument`).toBe(false);
		expect(argumentStrings.filter((s) => serialised.includes(s)), `${label}: agent_tool_calls recorded an argument`).toEqual([]);
	}
	return { outcome, reachedNow, rows: rows.filter(isRecord) };
}

/** The one row a call that ran writes: `ok`, under its tool, no error. */
function expectRanRow(rows: ReadonlyArray<{ [key: string]: unknown }>, tool: string, label: string): void {
	expect(rows, `${label}: a call that ran is recorded exactly once`).toHaveLength(1);
	expect(rows[0]?.tool, `${label}`).toBe(tool);
	expect(rows[0]?.outcome, `${label}`).toBe("ok");
	expect(rows[0]?.error_class, `${label}`).toBeNull();
}

/**
 * The row a call the validator refused writes: `refused`, `invalid_arguments`. An object the schema
 * refuses always gets one; a non-object `arguments` may be turned away by the protocol layer before
 * the schema is asked, which records nothing — but never anything else.
 */
function expectRefusedRow(
	rows: ReadonlyArray<{ [key: string]: unknown }>,
	tool: string,
	args: JsonValue,
	label: string,
): void {
	if (isJsonObject(args)) expect(rows, `${label}: a refused call is recorded exactly once`).toHaveLength(1);
	else expect(rows.length, `${label}: a refused call is recorded at most once`).toBeLessThanOrEqual(1);
	for (const row of rows) {
		expect(row.tool, `${label}`).toBe(tool);
		expect(row.outcome, `${label}`).toBe("refused");
		expect(row.error_class, `${label}`).toBe("invalid_arguments");
	}
}

describe("schema fuzz — the denominator", () => {
	it("lists every declared tool, each with an advertised input and output schema", () => {
		expect([...advertised.keys()]).toEqual(DECLARED.map((tool) => tool.name));
		expect(DECLARED.length).toBeGreaterThanOrEqual(46);
		for (const tool of DECLARED) {
			expect(advertised.get(tool.name)?.outputSchema, `${tool.name} advertises no output schema`).toBeTruthy();
		}
	});

	it("synthesises a valid output for every tool from its advertised output schema", () => {
		expect(DECLARED.filter((tool) => !plannedOutputs.has(tool.name)).map((tool) => tool.name)).toEqual([]);
	});
});

/**
 * The server's own verdict on `args`: the tool's zod schema, and no key the schema does not name
 * (SL-D16: a key zod would strip is refused instead; lib/ai/mcp/portable-schema.ts).
 */
function validatorVerdict(tool: NamedExternalTool, args: unknown) {
	const parsed = tool.inputSchema.safeParse(args);
	if (parsed.success && unknownArguments(tool.inputSchema, args).length > 0) return { success: false as const };
	return parsed;
}

describe("schema fuzz — every declared tool", () => {
	it.each(DECLARED.map((tool): [string, NamedExternalTool] => [tool.name, tool]))("%s", async (name, tool) => {
		const schema = advertised.get(name)?.inputSchema;
		if (!schema) throw new Error(`${name} is not listed`);

		// 1. Advertised-valid samples: accepted exactly when the validator accepts them.
		let base: { [key: string]: JsonValue } | null = null;
		let accepted = 0;
		for (let i = 0; i < VALID_SAMPLES; i++) {
			const seed = seedOf(name, i);
			const args = generateValid(schema, schema, seededRandom(seed));
			const label = `${name} valid seed=${seed}`;
			const verdict = validatorVerdict(tool, args);
			const { outcome, reachedNow, rows } = await callAndCheck(tool, args, label);
			if (verdict.success) {
				accepted++;
				expectRanRow(rows, name, label);
				if (base === null && isJsonObject(args)) base = args;
				expect(outcome.kind, `${label}: accepted by the validator, refused by the route: ${refusalReason(outcome)}`).toBe("result");
				expect(reachedNow, `${label}: the handler was not reached exactly once`).toHaveLength(1);
				expect(reachedNow[0]?.input, `${label}: the handler saw other input than the validator parsed`).toEqual(verdict.data);
				if (outcome.kind === "result") {
					expect(outcome.structuredContent, `${label}: the result is not the handler's answer`).toEqual(plannedOutputs.get(name));
				}
			} else {
				expect(refusedWithReason(outcome), `${label}: refused by the validator, not refused with a reason by the route`).toBe(true);
				expect(reachedNow, `${label}: a refused call reached the handler`).toHaveLength(0);
				expectRefusedRow(rows, name, args, label);
			}
		}
		expect(accepted, `${name}: none of ${VALID_SAMPLES} advertised-valid samples was accepted`).toBeGreaterThan(0);
		if (base === null) throw new Error(`${name}: no accepted sample to mutate`);

		// 2. Mutations of an accepted sample.
		const drift: string[] = [];
		for (const mutation of mutationsOf(base, schema)) {
			const label = `${name} ${mutation.label}`;
			const verdict = validatorVerdict(tool, mutation.args);
			const { outcome, reachedNow, rows } = await callAndCheck(tool, mutation.args, label);
			if (mutation.advertisedForbids && verdict.success) drift.push(mutation.label);
			if (verdict.success && isRecord(mutation.args)) {
				expect(outcome.kind, `${label}: accepted by the validator, refused by the route: ${refusalReason(outcome)}`).toBe("result");
				expect(reachedNow, `${label}: the handler was not reached exactly once`).toHaveLength(1);
				expectRanRow(rows, name, label);
			} else {
				expect(refusedWithReason(outcome), `${label}: not refused with a reason`).toBe(true);
				expect(reachedNow, `${label}: a refused call reached the handler`).toHaveLength(0);
				expectRefusedRow(rows, name, mutation.args, label);
			}
		}
		expect(drift, `${name}: the advertised schema forbids these, the validator accepts them`).toEqual([]);
	});
});
