// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// A raw JSON-RPC client of the remote MCP route (app/api/mcp/route.ts), called in process the way Next
// calls it, for the MCP matrix (PX-L4, #9382). Requests are written in the 2026-07-28 wire format
// (the per-request `_meta` envelope and its headers), as tests/mcp-compat/remote-route-conformance.test.ts
// does; that suite covers the other revisions.

import { z } from "zod";
import { isRecord } from "./schema-gen";

/** The MCP URL the route is reached at. */
export const MCP_URL = "https://alethialabs.io/api/mcp";

/** The one modern revision. */
const MODERN = "2026-07-28";

const rpcResponse = z.object({
	jsonrpc: z.literal("2.0"),
	id: z.union([z.string(), z.number(), z.null()]),
	result: z.record(z.string(), z.unknown()).optional(),
	error: z.object({ code: z.number(), message: z.string(), data: z.unknown().optional() }).optional(),
});

/** One JSON-RPC response. */
export type RpcResponse = z.infer<typeof rpcResponse>;

/** What one POST answered: the status, the parsed body, and the JSON-RPC response when it is one. */
export interface RouteAnswer {
	status: number;
	headers: Headers;
	body: unknown;
	rpc: RpcResponse | null;
}

/** The 2026-07-28 per-request envelope. */
function envelope(): Record<string, unknown> {
	return {
		"io.modelcontextprotocol/protocolVersion": MODERN,
		"io.modelcontextprotocol/clientInfo": { name: "alethia-px-matrix", version: "0" },
		"io.modelcontextprotocol/clientCapabilities": {},
	};
}

/** A response body that is one JSON value or an SSE stream whose first `data:` line is one. */
function parseBody(text: string): unknown {
	const trimmed = text.trim();
	if (trimmed === "") return null;
	if (trimmed.startsWith("{") || trimmed.startsWith("[")) return JSON.parse(trimmed);
	const dataLine = trimmed.split("\n").find((line) => line.startsWith("data:"));
	return dataLine === undefined ? trimmed : JSON.parse(dataLine.slice("data:".length));
}

/**
 * Sends one modern JSON-RPC request to the route. `arguments` may be any JSON (a non-object is one of
 * the fuzz cases). `authorization` is sent as the bearer header when given.
 */
export async function rpc(
	id: number,
	method: string,
	params: Record<string, unknown> = {},
	options: { url?: string; authorization?: string } = {},
): Promise<RouteAnswer> {
	const { POST } = await import("@/app/api/mcp/route");
	const headers: Record<string, string> = {
		"content-type": "application/json",
		accept: "application/json, text/event-stream",
		"mcp-protocol-version": MODERN,
		"mcp-method": method,
	};
	if (method === "tools/call" && typeof params.name === "string") headers["mcp-name"] = params.name;
	if (options.authorization !== undefined) headers.authorization = options.authorization;
	const res = await POST(
		new Request(options.url ?? MCP_URL, {
			method: "POST",
			headers,
			body: JSON.stringify({ jsonrpc: "2.0", id, method, params: { ...params, _meta: envelope() } }),
		}),
	);
	const body = parseBody(await res.text());
	const parsed = rpcResponse.safeParse(body);
	return { status: res.status, headers: res.headers, body, rpc: parsed.success ? parsed.data : null };
}

/** The listed tools of a `tools/list` answer: name, input schema, output schema. */
export interface ListedTool {
	name: string;
	inputSchema: Record<string, unknown>;
	outputSchema: Record<string, unknown> | null;
}

/** The tools a `tools/list` answer lists, or null when it is not a tools/list result. */
export function listedTools(answer: RouteAnswer): ListedTool[] | null {
	const tools = answer.rpc?.result?.tools;
	if (!Array.isArray(tools)) return null;
	const out: ListedTool[] = [];
	for (const tool of tools) {
		if (!isRecord(tool) || typeof tool.name !== "string" || !isRecord(tool.inputSchema)) return null;
		out.push({ name: tool.name, inputSchema: tool.inputSchema, outputSchema: isRecord(tool.outputSchema) ? tool.outputSchema : null });
	}
	return out;
}

/** How a `tools/call` came back. */
export type CallOutcome =
	| { kind: "result"; structuredContent: unknown; text: string }
	| { kind: "tool_error"; text: string }
	| { kind: "rpc_error"; code: number; message: string }
	| { kind: "http_error"; status: number; body: unknown };

/** Classifies one `tools/call` answer. */
export function outcomeOf(answer: RouteAnswer): CallOutcome {
	if (answer.status !== 200 || answer.rpc === null) return { kind: "http_error", status: answer.status, body: answer.body };
	if (answer.rpc.error !== undefined) return { kind: "rpc_error", code: answer.rpc.error.code, message: answer.rpc.error.message };
	const result = answer.rpc.result ?? {};
	const content = Array.isArray(result.content) ? result.content : [];
	const text = content
		.map((part) => (isRecord(part) && typeof part.text === "string" ? part.text : ""))
		.join("\n");
	if (result.isError === true) return { kind: "tool_error", text };
	return { kind: "result", structuredContent: result.structuredContent, text };
}

/** The text a refusal gave as its reason, or "" when the outcome is not a refusal. */
export function refusalReason(outcome: CallOutcome): string {
	switch (outcome.kind) {
		case "tool_error":
			return outcome.text;
		case "rpc_error":
			return outcome.message;
		case "http_error": {
			if (!isRecord(outcome.body)) return "";
			const { error } = outcome.body;
			if (typeof error === "string") return error;
			return isRecord(error) && typeof error.message === "string" ? error.message : "";
		}
		case "result":
			return "";
	}
}
