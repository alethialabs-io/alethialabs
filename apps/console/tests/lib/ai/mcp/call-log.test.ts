// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The call log's record of calls to tools a connection is not listed (lib/ai/mcp/call-log.ts): the
// SDK answers each of them "not found" before the server's code runs, so the route records them from
// the request body. One case per reason a tool is not listed, that a listed tool is left to the server,
// that a name is recorded only in the shape a tool name may have, and that no argument is recorded.

import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({ withActorScope: vi.fn() }));
vi.mock("@/lib/rate-limit", () => ({ checkRateLimit: vi.fn(async () => ({ ok: true, remaining: 1 })) }));

import {
	connectionScopes,
	defaultRefusalLimiter,
	recordRefusal,
	type RefusalLimiter,
	recordedToolName,
	recordUnlistedToolCalls,
	type ToolCallRecord,
	toolCallNamesIn,
	UNLISTED_CALLS_READ_PER_REQUEST,
	UNREADABLE_TOOL_NAME,
	unlistedReason,
} from "@/lib/ai/mcp/call-log";
import { type AgentScope, listExternalTools, selectExternalTools, type SurfaceQuery, TOOL_GROUPS } from "@/lib/ai/mcp/surface";
import { AGENT_SCOPES } from "@/lib/approvals/types";
import type { Actor } from "@/lib/authz/types";
import { log } from "@/lib/observability/log";
import { checkRateLimit } from "@/lib/rate-limit";

const UNSCOPED: SurfaceQuery = { readonly: false, projectId: null, features: null };

/** A value the arguments carry, which no record may contain. */
const SENTINEL = "sentinel-argument-91c2";

/** An OAuth actor whose token carries `scopes`. */
function actorWith(scopes: AgentScope[]): Actor {
	return { userId: "user-1", orgId: "org-1", credential: "agent_oauth", credentialRef: "client-1", ceiling: { scopes, projectIds: null } };
}

/** A `tools/call` JSON-RPC request naming `name`, with arguments carrying the sentinel. */
function callOf(name: unknown, id = 1): unknown {
	return { jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: { note: SENTINEL } } };
}

/** Records the calls in `messages` for an actor with `scopes` under `query`; returns what was recorded. */
async function recordFor(
	messages: unknown[],
	scopes: AgentScope[] = [...AGENT_SCOPES],
	query: SurfaceQuery = UNSCOPED,
	limit: RefusalLimiter = async () => ({ ok: true }),
): Promise<ToolCallRecord[]> {
	const records: ToolCallRecord[] = [];
	await recordUnlistedToolCalls(
		{ actor: actorWith(scopes), query, messages },
		{
			record: async (_actor, call) => {
				records.push(call);
			},
			limit,
		},
	);
	return records;
}

/** A declared write tool and its scope and group: the cases below are built from the contract. */
function aWriteTool() {
	const tool = listExternalTools().find((t) => t.kind === "write" && t.scope !== null);
	if (!tool || tool.scope === null) throw new Error("no write tool is declared");
	return { name: tool.name, scope: tool.scope, group: tool.group };
}

describe("recordUnlistedToolCalls — one row per refused call, by reason", () => {
	it("records a tool no contract declares as unknown_tool", async () => {
		expect(await recordFor([callOf("drop_all_tables")])).toEqual([
			{
				tool: "drop_all_tables",
				outcome: "refused",
				latencyMs: 0,
				errorClass: "unknown_tool",
				approvalId: null,
				approvalStatus: null,
			},
		]);
	});

	it("records a write called on a ?readonly connection as read_only_connection", async () => {
		const write = aWriteTool();
		const records = await recordFor([callOf(write.name)], [...AGENT_SCOPES], { ...UNSCOPED, readonly: true });
		expect(records).toEqual([expect.objectContaining({ tool: write.name, outcome: "refused", errorClass: "read_only_connection" })]);
	});

	it("records a tool off the default list, called with no ?features=, as feature_not_selected", async () => {
		const records = await recordFor([callOf("request_project_delete"), callOf("get_sso_policy")], [...AGENT_SCOPES], UNSCOPED);
		expect(records).toEqual([
			expect.objectContaining({ tool: "request_project_delete", errorClass: "feature_not_selected" }),
			expect.objectContaining({ tool: "get_sso_policy", errorClass: "feature_not_selected" }),
		]);
	});

	it("records a tool outside the ?features groups as feature_not_selected", async () => {
		const write = aWriteTool();
		const other = TOOL_GROUPS.find((group) => group !== write.group);
		if (!other) throw new Error("only one tool group is declared");
		const records = await recordFor([callOf(write.name)], [...AGENT_SCOPES], { ...UNSCOPED, features: [other] });
		expect(records).toEqual([expect.objectContaining({ tool: write.name, errorClass: "feature_not_selected" })]);
	});

	it("records a tool whose scope the token was not granted as insufficient_scope", async () => {
		const write = aWriteTool();
		const scopes = AGENT_SCOPES.filter((scope) => scope !== write.scope);
		const records = await recordFor([callOf(write.name)], scopes);
		expect(records).toEqual([expect.objectContaining({ tool: write.name, errorClass: "insufficient_scope" })]);
	});

	it("leaves a listed tool to the server, and ignores every message that is not a tools/call", async () => {
		const records = await recordFor([
			callOf("list_resources"),
			{ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
			{ jsonrpc: "2.0", method: "notifications/initialized" },
			null,
			"text",
		]);
		expect(records).toEqual([]);
	});

	it("records each unlisted call of a batch", async () => {
		const records = await recordFor([callOf("nope_one", 1), callOf("list_resources", 2), callOf("nope_two", 3)]);
		expect(records.map((r) => r.tool)).toEqual(["nope_one", "nope_two"]);
	});

	it("records a name no tool could have as unreadable, never as sent", async () => {
		const long = "a".repeat(129);
		const records = await recordFor([callOf(`x; ${SENTINEL}`), callOf(long), callOf(42), callOf(undefined)]);
		expect(records.map((r) => [r.tool, r.errorClass])).toEqual([
			[UNREADABLE_TOOL_NAME, "unknown_tool"],
			[UNREADABLE_TOOL_NAME, "unknown_tool"],
			[UNREADABLE_TOOL_NAME, "unknown_tool"],
			[UNREADABLE_TOOL_NAME, "unknown_tool"],
		]);
	});

	it("never records an argument", async () => {
		const write = aWriteTool();
		const records = await recordFor(
			[callOf("drop_all_tables"), callOf(write.name)],
			AGENT_SCOPES.filter((scope) => scope !== write.scope),
		);
		expect(records).toHaveLength(2);
		expect(JSON.stringify(records)).not.toContain(SENTINEL);
		for (const record of records) {
			expect(Object.keys(record).sort()).toEqual(["approvalId", "approvalStatus", "errorClass", "latencyMs", "outcome", "tool"]);
		}
	});

	it("holds the refusals to the credential's budget", async () => {
		const records = await recordFor([callOf("nope_one"), callOf("nope_two")], [...AGENT_SCOPES], UNSCOPED, async () => ({
			ok: false,
		}));
		expect(records).toEqual([]);
	});

	it("reads at most a bounded number of calls from one body", async () => {
		const batch = Array.from({ length: UNLISTED_CALLS_READ_PER_REQUEST + 50 }, (_, i) => callOf(`nope_${i}`, i));
		expect(await recordFor(batch)).toHaveLength(UNLISTED_CALLS_READ_PER_REQUEST);
	});

	it("stops asking the limiter once the window's budget and its capped row are spent", async () => {
		const limit = vi.fn<RefusalLimiter>(async () => ({ ok: false }));
		await recordFor([callOf("nope_one"), callOf("nope_two"), callOf("nope_three")], [...AGENT_SCOPES], UNSCOPED, limit);
		// One call's two questions (the budget, then the capped row); the rest of the body is not asked about.
		expect(limit).toHaveBeenCalledTimes(2);
	});

	it("reads nothing when the body holds no tools/call", async () => {
		const limit = vi.fn<RefusalLimiter>(async () => ({ ok: true }));
		expect(await recordFor([], [...AGENT_SCOPES], UNSCOPED, limit)).toEqual([]);
		expect(limit).not.toHaveBeenCalled();
	});
});

describe("the call log's parts", () => {
	it("agrees with the listing on every declared tool, for every single-scope token", () => {
		for (const scope of AGENT_SCOPES) {
			for (const tool of listExternalTools()) {
				// Every group named, so only the scope decides; the default list is asserted above.
				const reason = unlistedReason(tool.name, { query: { ...UNSCOPED, features: [...TOOL_GROUPS] }, scopes: [scope] });
				expect(reason === null, `${tool.name} under ${scope}`).toBe(tool.scope === null || tool.scope === scope);
				const listed = selectExternalTools({ query: UNSCOPED, scopes: [scope] }).some((t) => t.name === tool.name);
				expect(unlistedReason(tool.name, { query: UNSCOPED, scopes: [scope] }) === null, `${tool.name} by default under ${scope}`).toBe(listed);
			}
		}
	});

	it("reads the tool names of tools/call requests only", () => {
		expect(toolCallNamesIn([callOf("a"), { method: "tools/call" }, { method: "tools/call", params: {} }, { method: "x" }])).toEqual([
			"a",
			undefined,
		]);
	});

	it("keeps a name a tool could have and nothing else", () => {
		expect(recordedToolName("request_apply")).toBe("request_apply");
		expect(recordedToolName("a.b-c_d")).toBe("a.b-c_d");
		expect(recordedToolName("")).toBe(UNREADABLE_TOOL_NAME);
		expect(recordedToolName("has space")).toBe(UNREADABLE_TOOL_NAME);
	});

	it("lists against the token's scopes, else every scope", () => {
		expect(connectionScopes(actorWith(["read"]))).toEqual(["read"]);
		expect(connectionScopes({ userId: "u", orgId: "o", credential: "session" })).toEqual(AGENT_SCOPES);
	});

	it("never throws when the budget cannot be asked, and lets the caller go on", async () => {
		const error = vi.spyOn(log, "error").mockImplementation(() => {});
		const record = vi.fn(async () => {});
		const goOn = await recordRefusal(
			actorWith(["read"]),
			{ tool: "nope", reason: "unknown_tool", latencyMs: 0 },
			{ record, limit: async () => Promise.reject(new Error("store down")) },
		);
		expect(goOn).toBe(true);
		expect(record).not.toHaveBeenCalled();
		expect(error).toHaveBeenCalledWith("[mcp] could not record a refused tool call", expect.objectContaining({ err: expect.any(Error) }));
		error.mockRestore();
	});

	it("counts refusals on the shared limiter, failing open", async () => {
		await defaultRefusalLimiter("k", 60, 60_000);
		expect(checkRateLimit).toHaveBeenCalledWith("k", 60, 60_000, { failOpen: true });
	});
});
