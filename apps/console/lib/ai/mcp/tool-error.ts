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
//     ("Environment not found for this project"), under its own snake_case code when it carries one,
//     `job_refused` for a refusal to queue a job, and `refused` otherwise. A class name is never a code
//     (A-23, Z-2: `JobRefusalError` and `Error` used to be answered, and logged, as codes).
//
// EVERY ANSWER CARRIES A NEXT STEP (A-23). The refusal's own, else its code's in the refusal table
// (lib/ai/mcp/domains/core/refusals.ts), else its family's. Where only a person can act, the table
// names the console page; the server turns it into the absolute `console_url` (server.ts), because
// building it needs the organization's address, which this module does not read.
//
// The call log (call-log.ts) records the answered code, and for an internal failure the error's own
// class after it (`internal_error:TypeError`), so the failures stay diagnosable from `agent_tool_calls`.

import "server-only";
import { z } from "zod";
import { ActionRefusal } from "@/lib/actions/result";
import { ForbiddenError } from "@/lib/authz/types";
import { type ConsolePage, refusalGuidance } from "./domains/core/refusals";
import { McpOutputContractError, McpToolRefusal } from "./served";

/** What a failed call is answered with. */
export interface ToolErrorAnswer {
	/** Stable, machine-readable. */
	error: string;
	/** A sentence for the user. Never a stack, a host, a table or an internal path. */
	message: string;
	/** When the call can succeed, ISO 8601; null when waiting is not known to help. Absent when it does not apply. */
	retry_at?: string | null;
	/** What the agent should do next. Always set. */
	next_step: string;
	/** The console page where a person clears it, as an absolute URL; set only when a person must act. */
	console_url?: string;
}

/** An answer, and the console page a person must act on when there is one (server.ts makes it a URL). */
export interface ToolErrorOutcome {
	answer: ToolErrorAnswer;
	page: ConsolePage | null;
	/** What `agent_tool_calls.error_class` records: the code, with an internal failure's class after it. */
	logged: string;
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

/** A code this surface may answer with: lowercase snake_case. */
const SNAKE_CODE = /^[a-z][a-z0-9]*(_[a-z0-9]+)*$/;

/** The digest Next's `notFound()` throws with: a server action's "no such record". */
const NEXT_NOT_FOUND_DIGEST = "NEXT_HTTP_ERROR_FALLBACK;404";

/** True for the error Next's `notFound()` throws, whose message is its digest and never a sentence. */
function isNextNotFound(err: Error): boolean {
	return "digest" in err && err.digest === NEXT_NOT_FOUND_DIGEST;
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

/**
 * The code a sentence-carrying error is answered with: its own string code when that is snake_case
 * (kebab-case is converted), `job_refused` for a refusal to queue a job, else `refused`. Never a class
 * name. `JobRefusalError` is matched by name because the class is not exported (a "use server" module
 * exports only actions; app/server/actions/projects.ts).
 */
function sentenceCode(err: Error): string {
	if ("code" in err && typeof err.code === "string") {
		const code = snakeCase(err.code);
		if (SNAKE_CODE.test(code)) return code;
	}
	return err.name === "JobRefusalError" ? "job_refused" : "refused";
}

/** The answer and the class of a call that threw `err`, before its next step is added. */
function classify(err: unknown): { answer: Omit<ToolErrorAnswer, "next_step">; nextStep?: string; family?: string; internal?: string } {
	if (err instanceof McpToolRefusal) {
		const { retryAt, nextStep } = err.guidance;
		return {
			answer: { error: err.code, message: err.message, ...(retryAt === undefined ? {} : { retry_at: retryAt }) },
			...(nextStep === undefined ? {} : { nextStep }),
		};
	}
	if (err instanceof ActionRefusal) {
		return { answer: { error: snakeCase(err.code ?? err.kind), message: err.message }, family: snakeCase(err.kind) };
	}
	if (err instanceof ForbiddenError) {
		// The class's own message carries the resource id and the PDP's reason; the caller needs neither.
		return {
			answer: {
				error: "forbidden",
				message: `The user this connection acts for may not ${err.action} this ${err.resource.type.replace(/_/g, " ")}.`,
			},
		};
	}
	if (err instanceof McpOutputContractError) {
		return { answer: { error: INTERNAL_ERROR, message: INTERNAL_ERROR_MESSAGE }, internal: err.name };
	}
	if (err instanceof z.ZodError) return { answer: { error: "invalid_input", message: issuesSentence(err) } };
	if (!(err instanceof Error)) return { answer: { error: INTERNAL_ERROR, message: INTERNAL_ERROR_MESSAGE }, internal: "unknown" };
	if (INTERNAL_ERROR_NAMES.has(err.name) || isSystemError(err)) {
		return { answer: { error: INTERNAL_ERROR, message: INTERNAL_ERROR_MESSAGE }, internal: err.name };
	}
	if (isNextNotFound(err)) {
		return { answer: { error: "not_found", message: "Nothing with that id is visible to this connection." } };
	}
	return { answer: { error: sentenceCode(err), message: err.message } };
}

/** What a call that threw `err` is answered with, the console page a person must act on, and what is logged. */
export function toolErrorOutcome(err: unknown): ToolErrorOutcome {
	const { answer, nextStep, family, internal } = classify(err);
	const guidance = refusalGuidance(answer.error, family);
	return {
		answer: { ...answer, next_step: nextStep ?? guidance.nextStep },
		page: guidance.page ?? null,
		logged: internal === undefined ? answer.error : `${answer.error}:${internal}`,
	};
}

/** What a call that threw `err` is answered with (without the console URL, which the server adds). */
export function toolErrorAnswer(err: unknown): ToolErrorAnswer {
	return toolErrorOutcome(err).answer;
}
