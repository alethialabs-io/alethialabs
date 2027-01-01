// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The remote MCP server's call log: one `agent_tool_calls` row per tool call that reaches the server,
// whether it ran or was turned away. Three places write it:
//
//   · the tool's own callback (server.ts) — a call that ran (`ok`), that the tool refused (`refused`,
//     its McpToolRefusal code), or that failed (`error`, the failure's class);
//   · the tool's advertised input schema (server.ts, portable-schema.ts) — a call whose arguments the
//     schema refuses, which the SDK answers before the callback runs (`refused`, `invalid_arguments`);
//   · the route (app/api/mcp/route.ts, through `recordUnlistedToolCalls` below) — a call to a tool
//     this connection's server does not register, which the SDK answers "not found" before any of our
//     code runs (`refused`, with the reason). A tool merely off the list is registered and served.
//
// WHAT A ROW NEVER HOLDS: an argument, a result or a message. A refused call's row holds the tool name
// as it was asked for (bounded to the characters a tool name may have), the reason code and who asked.
//
// WHAT BOUNDS IT. A call that ran was bounded by the work it did; a refusal costs the caller nothing,
// so refusals are recorded under a per-credential budget (`REFUSAL_RECORDS_PER_WINDOW` per minute, the
// shared limiter in lib/rate-limit.ts). Past it, ONE row with `refusals_capped` says that this
// credential's further refusals in the window were not recorded one by one.

import "server-only";
import { AGENT_SCOPES, APPROVAL_STATUSES, type AgentScope, type ApprovalStatus, type ToolCallOutcome } from "@/lib/approvals/types";
import type { Actor } from "@/lib/authz/types";
import { isEnumMember } from "@/lib/coerce";
import { withActorScope } from "@/lib/db";
import { agentToolCalls } from "@/lib/db/schema";
import { log } from "@/lib/observability/log";
import { checkRateLimit } from "@/lib/rate-limit";
import { listExternalTools, registeredExternalTools, type SurfaceQuery } from "./surface";

/** One finished or refused tool call, as `agent_tool_calls` records it: never its arguments or its message. */
export interface ToolCallRecord {
	tool: string;
	outcome: ToolCallOutcome;
	latencyMs: number;
	/** Null exactly when `outcome` is `ok`: the refusal's reason code, or the error's class. */
	errorClass: string | null;
	approvalId: string | null;
	approvalStatus: string | null;
	/**
	 * True when the tool was served by name though the connection's list leaves it out (surface.ts
	 * `callableExternalTools`). The row is an ordinary call; the marker goes to the structured log as
	 * {@link OFF_LIST_LOG_FIELD}, so off-list use can be counted without a new column.
	 */
	offList?: boolean;
}

/** The structured-log field that marks a served call to a tool off the connection's list. */
export const OFF_LIST_LOG_FIELD = "mcp_off_list";

/** Where a call is recorded; {@link recordToolCall} unless a test stands it in. */
export type ToolCallRecorder = (actor: Actor, call: ToolCallRecord) => Promise<void>;

/** Admits or refuses one hit on `key`; {@link checkRateLimit} unless a test stands it in. */
export type RefusalLimiter = (key: string, limit: number, windowMs: number) => Promise<{ ok: boolean }>;

/** What recording a refusal needs. */
export interface RefusalLogDeps {
	record: ToolCallRecorder;
	limit: RefusalLimiter;
}

/** How many refused calls one credential has recorded one by one per window. */
export const REFUSAL_RECORDS_PER_WINDOW = 60;

/** The refusal budget's window: one minute. */
export const REFUSAL_RECORD_WINDOW_MS = 60_000;

/** The reason on the one row that says a credential's further refusals in the window were not recorded. */
export const REFUSALS_CAPPED = "refusals_capped";

/** The reason recorded for a call whose arguments the tool's input schema refused. */
export const INVALID_ARGUMENTS = "invalid_arguments";

/** Why a tool is not registered for the connection that called it. */
export type UnlistedReason = "unknown_tool" | "read_only_connection" | "insufficient_scope";

/**
 * How many unlisted calls one request body is read for. A JSON-RPC batch can carry thousands of calls
 * in one body, and each recorded one costs a limiter hit; past this many the rest of the body is not
 * read. Far above anything a client sends: one call per request is the norm.
 */
export const UNLISTED_CALLS_READ_PER_REQUEST = 16;

/** What a requested tool name is recorded as when it is not one a tool could have. */
export const UNREADABLE_TOOL_NAME = "<unreadable>";

/** The characters and length a tool name may have (the MCP spec's tool-name rule). */
const TOOL_NAME = /^[A-Za-z0-9_.-]{1,128}$/;

/**
 * The scopes a connection's tools are listed and checked against: the token's, else every scope (an
 * actor with no ceiling). One function, so the server's listing and the route's record of calls to
 * tools it did not list cannot disagree.
 */
export function connectionScopes(actor: Actor): readonly AgentScope[] {
	return actor.ceiling?.scopes ?? AGENT_SCOPES;
}

/** Records a call in `agent_tool_calls`. A failure to record never fails the call it describes. */
export async function recordToolCall(actor: Actor, call: ToolCallRecord): Promise<void> {
	try {
		await withActorScope(actor, (tx) =>
			tx.insert(agentToolCalls).values({
				org_id: actor.orgId,
				user_id: actor.userId,
				tool: call.tool,
				client_id: actor.credential === "agent_oauth" ? (actor.credentialRef ?? null) : null,
				credential: actor.credential,
				latency_ms: Math.max(0, Math.round(call.latencyMs)),
				outcome: call.outcome,
				error_class: call.outcome === "ok" ? null : (call.errorClass ?? "unknown"),
				approval_id: call.approvalId,
				approval_status: isApprovalStatus(call.approvalStatus) ? call.approvalStatus : null,
			}),
		);
	} catch (err) {
		log.error("[mcp] could not record a tool call", { err });
	}
	if (call.offList === true) {
		log.info("[mcp] a tool off the connection's list was called by name", {
			[OFF_LIST_LOG_FIELD]: true,
			tool: call.tool,
			outcome: call.outcome,
			org_id: actor.orgId,
		});
	}
}

/** True when `value` is one of the approval statuses `agent_tool_calls.approval_status` holds. */
function isApprovalStatus(value: string | null): value is ApprovalStatus {
	return value !== null && isEnumMember(value, APPROVAL_STATUSES);
}

/**
 * The shared limiter, failing OPEN: the budget protects the table from a flood, and an outage of the
 * bucket store should not also stop the refusals it was guarding from being recorded.
 */
export const defaultRefusalLimiter: RefusalLimiter = (key, limit, windowMs) =>
	checkRateLimit(key, limit, windowMs, { failOpen: true });

/** The refusal budget's key: one per organization, person and client (or credential kind). */
function refusalBudgetKey(actor: Actor): string {
	return `mcp-refused:${actor.orgId}:${actor.userId}:${actor.credentialRef ?? actor.credential}`;
}

/**
 * Records one refused call under the credential's refusal budget. Within it, the call gets its own
 * row; past it, the first further refusal in the window gets one `refusals_capped` row and the rest
 * get none. Answers false once the window's budget and its capped row are both spent, so a caller
 * holding more refusals can stop. Never throws.
 */
export async function recordRefusal(
	actor: Actor,
	refusal: { tool: string; reason: string; latencyMs: number },
	deps: RefusalLogDeps,
): Promise<boolean> {
	try {
		const key = refusalBudgetKey(actor);
		let reason = refusal.reason;
		if (!(await deps.limit(key, REFUSAL_RECORDS_PER_WINDOW, REFUSAL_RECORD_WINDOW_MS)).ok) {
			if (!(await deps.limit(`${key}:capped`, 1, REFUSAL_RECORD_WINDOW_MS)).ok) return false;
			reason = REFUSALS_CAPPED;
		}
		await deps.record(actor, {
			tool: refusal.tool,
			outcome: "refused",
			latencyMs: refusal.latencyMs,
			errorClass: reason,
			approvalId: null,
			approvalStatus: null,
		});
		return true;
	} catch (err) {
		log.error("[mcp] could not record a refused tool call", { err });
		return true;
	}
}

/** A requested tool name as it is recorded: itself when a tool could have it, else {@link UNREADABLE_TOOL_NAME}. */
export function recordedToolName(name: unknown): string {
	return typeof name === "string" && TOOL_NAME.test(name) ? name : UNREADABLE_TOOL_NAME;
}

/**
 * Why `name` is not registered for a connection with `query` and `scopes`, or null when it is. The
 * checks follow `registeredExternalTools`, the URL's narrowing first: a write on a `?readonly` connection
 * is refused for that, whatever its scope.
 */
export function unlistedReason(
	name: string,
	selection: { query: SurfaceQuery; scopes: readonly AgentScope[] },
): UnlistedReason | null {
	const tool = listExternalTools().find((declared) => declared.name === name);
	if (tool === undefined) return "unknown_tool";
	const { query, scopes } = selection;
	if (query.readonly && tool.kind === "write") return "read_only_connection";
	if (tool.scope !== null && !scopes.includes(tool.scope)) return "insufficient_scope";
	// A tool off the default list is served by name; one outside the URL's named groups is registered and
	// refused by the server itself (`feature_not_selected`, with what a person changes), so neither is
	// unregistered.
	return null;
}

/** The `params.name` of every `tools/call` request among parsed JSON-RPC `messages`. */
export function toolCallNamesIn(messages: readonly unknown[]): unknown[] {
	const names: unknown[] = [];
	for (const message of messages) {
		if (typeof message !== "object" || message === null) continue;
		if (!("method" in message) || message.method !== "tools/call") continue;
		if (!("params" in message) || typeof message.params !== "object" || message.params === null) continue;
		names.push("name" in message.params ? message.params.name : undefined);
	}
	return names;
}

/**
 * Records every `tools/call` among `messages` that names a tool this connection's server does not
 * register. The SDK answers such a call "not found" before any of the server's code runs, so this is the
 * only place it can be seen. The set is `registeredExternalTools` over the same query and scopes the
 * server is built from (server.ts `buildMcpServer`), so the two agree; a call the server registers is
 * recorded by the server, served or refused.
 */
export async function recordUnlistedToolCalls(
	input: { actor: Actor; query: SurfaceQuery; messages: readonly unknown[] },
	deps: RefusalLogDeps = { record: recordToolCall, limit: defaultRefusalLimiter },
): Promise<void> {
	const names = toolCallNamesIn(input.messages).slice(0, UNLISTED_CALLS_READ_PER_REQUEST);
	if (names.length === 0) return;
	const selection = { query: input.query, scopes: connectionScopes(input.actor) };
	const registered = new Set(registeredExternalTools(selection).map((tool) => tool.name));
	for (const requested of names) {
		const tool = recordedToolName(requested);
		if (registered.has(tool)) continue;
		// Not registered, so `unlistedReason` names why; `unknown_tool` stands for an unreadable name.
		const reason = (tool === UNREADABLE_TOOL_NAME ? null : unlistedReason(tool, selection)) ?? "unknown_tool";
		// Spent: every further refusal in this window would be dropped too, so stop asking.
		if (!(await recordRefusal(input.actor, { tool, reason, latencyMs: 0 }, deps))) return;
	}
}
