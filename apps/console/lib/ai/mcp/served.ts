// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// What every declared tool's handler is built from: the caller's context, the refusal a tool answers
// with, and `served`, which binds a handler to its contract's own input and output schemas. Kept apart
// from the handler modules so each of them (operations, reads, design) can be loaded on its own.

import "server-only";
import type { z } from "zod";
import type { AgentScope } from "@/lib/approvals/types";
import type { Actor } from "@/lib/authz/types";
import { unknownArguments, unknownKeyMessage } from "./portable-schema";

/** Who is calling, and where the console a person approves in lives. */
export interface HandlerContext {
	actor: Actor;
	/** The console's origin, e.g. `https://alethialabs.io`; approval links are built on it. */
	appOrigin: string;
	/**
	 * Tells the client how a long call is going, as an MCP progress notification, when the client asked
	 * for them (a `progressToken` on the request). A no-op otherwise. Never throws: a notification the
	 * client cannot take does not fail the call.
	 */
	progress?: (message: string) => Promise<void>;
	/** Aborted when the client cancels the call; a long wait stops early. */
	signal?: AbortSignal;
	/**
	 * The tools this connection can call that its tool list leaves out, and whether the URL named its
	 * groups (server.ts). Read by `list_more_tools`; absent outside a served connection.
	 */
	connection?: ConnectionTools;
}

/** A tool a connection can call though its list leaves it out. */
export interface UnlistedTool {
	name: string;
	title: string;
	description: string;
	group: string;
}

/** What `list_more_tools` reports about one connection. */
export interface ConnectionTools {
	/** Callable here, not listed: in declaration order. */
	unlisted: readonly UnlistedTool[];
	/** True when the URL named its `?features=` groups, so a tool outside them needs a person. */
	featuresNamed: boolean;
}

/** What a caller can do about a refusal, where the tool knows. */
export interface RefusalGuidance {
	/** ISO 8601 time from which the call can succeed; null when waiting is not known to help. */
	retryAt?: string | null;
	/** One sentence for the agent: what to do next. */
	nextStep?: string;
}

/** A refusal a tool answers with: a machine-readable code and a sentence for the person. */
export class McpToolRefusal extends Error {
	/** The machine-readable reason. */
	readonly code: string;

	/** What the caller can do about it. */
	readonly guidance: RefusalGuidance;

	/** Builds the refusal from its reason, the sentence to show and, where known, what to do next. */
	constructor(code: string, message: string, guidance: RefusalGuidance = {}) {
		super(message);
		this.name = "McpToolRefusal";
		this.code = code;
		this.guidance = guidance;
	}
}

/**
 * A tool's result that its own output schema refused: a defect in the handler, never in the caller's
 * arguments. Kept apart from a validation of the arguments, which the caller can fix, so the answer
 * can say "invalid arguments" for one and nothing internal for the other (tool-error.ts).
 */
export class McpOutputContractError extends Error {
	/** Builds the error; the schema's issues stay in `cause` for the log, never in the answer. */
	constructor(cause: unknown) {
		super("A tool result did not match its output schema.", { cause });
		this.name = "McpOutputContractError";
	}
}

/** The schemas of one declared tool. */
interface ToolSchemas<I extends z.ZodObject, O extends z.ZodObject> {
	scope: AgentScope | null;
	inputSchema: I;
	outputSchema: O;
}

/** One served tool: the scope it needs and the call that validates, runs and validates again. */
export interface HandledTool {
	scope: AgentScope | null;
	call(rawInput: unknown, ctx: HandlerContext): Promise<Record<string, unknown>>;
}

/**
 * Pairs a declared tool's schemas with its handler. The input is parsed by the tool's own schema and
 * the result by its own output schema, so a handler can return neither more nor other than the
 * contract says. A result the output schema refuses throws {@link McpOutputContractError}.
 *
 * An argument the schema does not name is refused (`invalid_input`, naming the allowed keys), never
 * dropped: zod alone would strip it (portable-schema.ts, "an argument schema that refuses an unknown
 * key"). The server's advertised schema refuses it first; this holds for any other caller too.
 */
export function served<I extends z.ZodObject, O extends z.ZodObject>(
	contract: ToolSchemas<I, O>,
	run: (input: z.output<I>, ctx: HandlerContext) => Promise<z.input<O>>,
): HandledTool {
	const output: z.ZodObject = contract.outputSchema;
	return {
		scope: contract.scope,
		call: async (rawInput, ctx) => {
			const unknown = unknownArguments(contract.inputSchema, rawInput);
			if (unknown.length > 0) {
				throw new McpToolRefusal("invalid_input", unknown.map(unknownKeyMessage).join(" "), {
					nextStep: "Call again with only the allowed keys; the tool's input schema lists each one.",
				});
			}
			const parsed = output.safeParse(await run(contract.inputSchema.parse(rawInput), ctx));
			if (!parsed.success) throw new McpOutputContractError(parsed.error);
			return parsed.data;
		},
	};
}
