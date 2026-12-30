// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// What a connected agent is told when a tool call does not return a result: a stable, snake_case
// `error` code it can branch on, and a `message` it can show the user. The answer is built from the
// error's class, and three kinds of error are told apart:
//
//   - A REFUSAL a tool or a server action raises on purpose (`McpToolRefusal`, `ActionRefusal`,
//     `ForbiddenError`, a zod validation of the arguments): its code, and a sentence written for the
//     caller.
//   - An INTERNAL failure — a database error, a programming error (`TypeError`, `RangeError`, …), a
//     Node system error (`ECONNREFUSED 10.0.0.5:5432`), or a result the tool's own output schema
//     refused: `internal_error` and a generic sentence. Its message names hosts, tables, column paths
//     and property reads, none of which the caller can act on (agent-path QA, 2026-12-24: a
//     `TypeError` answered `{"error":"TypeError","message":"Cannot read properties of undefined
//     (reading 'id')"}`, and a Node socket error answered its errno as the code).
//   - Any other `Error`: its message, which the console's server actions throw as a sentence
//     ("Environment not found for this project"), under the code it has always been answered with.
//
// The call log (call-log.ts) still records the error's own class, so the internal failures stay
// diagnosable from `agent_tool_calls`; only the answer is narrowed.

import "server-only";
import { z } from "zod";
import { ActionRefusal } from "@/lib/actions/result";
import { ForbiddenError } from "@/lib/authz/types";
import { McpOutputContractError, McpToolRefusal } from "./served";

/** What a failed call is answered with. */
export interface ToolErrorAnswer {
	/** Stable, machine-readable. */
	error: string;
	/** A sentence for the user. Never a stack, a host, a table or an internal path. */
	message: string;
	/** When the call can succeed, ISO 8601; null when waiting is not known to help. Absent when it does not apply. */
	retry_at?: string | null;
	/** What the agent should do next, where the refusal knows. */
	next_step?: string;
}

/** The code an internal failure is answered with. */
export const INTERNAL_ERROR = "internal_error";

/** The sentence an internal failure is answered with. */
export const INTERNAL_ERROR_MESSAGE =
	"The call failed inside Alethia. It was recorded. Try again; if it keeps failing, tell the user and call send_feedback.";

/** Error classes whose message is internal: database errors and JavaScript programming errors. */
const INTERNAL_ERROR_NAMES: ReadonlySet<string> = new Set([
	"PostgresError",
	"DrizzleQueryError",
	"DrizzleError",
	"TypeError",
	"RangeError",
	"ReferenceError",
	"SyntaxError",
	"EvalError",
	"URIError",
]);

/** `not-found` as `not_found`: the codes this surface answers are snake_case. */
function snakeCase(code: string): string {
	return code.replace(/-/g, "_");
}

/** True for a Node system error (a socket, a file): its message names hosts, ports and paths. */
function isSystemError(err: Error): boolean {
	return "errno" in err || "syscall" in err;
}

/** The arguments a validation refused, one `path: message` per issue. */
function issuesSentence(err: z.ZodError): string {
	const issues = err.issues.map((issue) => {
		const path = issue.path.map(String).join(".");
		return path.length > 0 ? `${path}: ${issue.message}` : issue.message;
	});
	return issues.length > 0 ? `Invalid arguments. ${issues.join("; ")}.` : "Invalid arguments.";
}

/** The code an error was answered with before this module: its own string code, else its class. */
function legacyCode(err: Error): string {
	if ("code" in err && typeof err.code === "string") return err.code;
	return err.name;
}

/** What a call that threw `err` is answered with. */
export function toolErrorAnswer(err: unknown): ToolErrorAnswer {
	if (err instanceof McpToolRefusal) {
		const { retryAt, nextStep } = err.guidance;
		return {
			error: err.code,
			message: err.message,
			...(retryAt === undefined ? {} : { retry_at: retryAt }),
			...(nextStep === undefined ? {} : { next_step: nextStep }),
		};
	}
	if (err instanceof ActionRefusal) {
		return { error: snakeCase(err.code ?? err.kind), message: err.message };
	}
	if (err instanceof ForbiddenError) {
		// The class's own message carries the resource id and the PDP's reason; the caller needs neither.
		return {
			error: "forbidden",
			message: `The user this connection acts for may not ${err.action} this ${err.resource.type.replace(/_/g, " ")}.`,
		};
	}
	if (err instanceof McpOutputContractError) return { error: INTERNAL_ERROR, message: INTERNAL_ERROR_MESSAGE };
	if (err instanceof z.ZodError) return { error: "invalid_input", message: issuesSentence(err) };
	if (!(err instanceof Error)) return { error: INTERNAL_ERROR, message: INTERNAL_ERROR_MESSAGE };
	if (INTERNAL_ERROR_NAMES.has(err.name) || isSystemError(err)) {
		return { error: INTERNAL_ERROR, message: INTERNAL_ERROR_MESSAGE };
	}
	return { error: legacyCode(err), message: err.message };
}
