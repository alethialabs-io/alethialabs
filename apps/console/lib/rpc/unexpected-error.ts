// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import "server-only";

import { randomUUID } from "node:crypto";
import { ORPCError } from "@orpc/server";
import { unstable_rethrow } from "next/navigation";
import { log } from "@/lib/observability/log";

// THE READ ROUTER'S UNEXPECTED FAILURES, SAID ONCE AND FINDABLE.
//
// oRPC answers an error it was not told about with a bare 500 and logs nothing. On the sandbox that
// left a 500 on four shell reads with an access line as the only trace — `GET …/rpc/workspace/projects
// 500 in 543ms` — and no way to get from the browser's failed request to the server's stack. This
// interceptor closes both halves: the error is logged server-side under the procedure's path and a
// fresh reference id, and the same reference goes back to the client in the error's `data`, so a
// reference read off a failed request (or a screenshot) finds its log line.
//
// What is NOT logged or sent: the request's input (it may carry anything the user typed), and the
// error's own text on the wire — the client gets a fixed message and the reference. The log line's
// `err` goes through the logger's serializer, which writes a failed query without its bound values.

/** The `data` an unexpected read failure carries to the client. */
interface UnexpectedReadFailure {
	/** Matches the `ref` field of the server's log line for this failure. */
	ref: string;
}

/**
 * Whether `error` is an answer the router meant to give rather than a failure: a typed refusal
 * (`lib/rpc/base.ts`), or a 4xx oRPC raised itself — a malformed input is the caller's mistake and
 * already says so.
 */
function isIntendedAnswer(error: unknown): boolean {
	return error instanceof ORPCError && (error.defined || error.status < 500);
}

/**
 * Runs a read procedure and turns an unexpected failure into a logged one: the error is logged with
 * the procedure's dotted path and a new reference id, and rethrown as `INTERNAL_SERVER_ERROR` whose
 * `data` carries that reference. Typed refusals, a caller's bad input and Next's own control flow
 * (`redirect()`, `notFound()`, a dynamic-rendering bailout) pass through untouched.
 *
 * Shaped as an oRPC client interceptor, so both entry points install the same one: the
 * `/{org}/~/rpc` route handler (`clientInterceptors`) and the in-process server caller
 * (`lib/rpc/server.ts`, `interceptors`), whose RSC prefetch failures were otherwise swallowed with no
 * trace by the `[org]` layout.
 */
export async function reportUnexpectedReadFailure<T>(options: {
	path: readonly string[];
	next: () => Promise<T>;
}): Promise<T> {
	try {
		return await options.next();
	} catch (error) {
		unstable_rethrow(error);
		if (isIntendedAnswer(error)) throw error;
		// The same reference shape and log line as a server action's unexpected error
		// (lib/actions/define-action.ts), so one search finds either.
		const ref = randomUUID().slice(0, 8);
		log.error(`[rpc] unexpected error ref=${ref}`, { ref, procedure: options.path.join("."), err: error });
		const data: UnexpectedReadFailure = { ref };
		throw new ORPCError("INTERNAL_SERVER_ERROR", {
			message: `Something went wrong reading this. Reference: ${ref}`,
			data,
			cause: error,
		});
	}
}
