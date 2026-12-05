// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// What the `/api/cli/audit-stream` routes share (#8660): the console's refusals as HTTP answers, a
// body that does not parse, and running one of the console's destination writes.
//
// The routes are thin. Each authenticates the CLI token (`authorizeCli`), then runs the SAME function
// the console's audit-stream page runs — the reads in lib/rpc/procedures/audit-stream.ts and the
// server actions in app/server/actions/audit-stream.ts, which call the one write path
// lib/audit-stream/destinations.ts — as the token's actor (`runWithActor`). So the permission check,
// the `auditStream` entitlement (and its absence for pause and delete, so a lapsed organization can
// still stop a stream), the three-destination limit, the address check and the sealing of the secret
// are the console's, in the console's words. Nothing here decides who may do what.
//
// THE SECRET. A create or an update may carry a destination's secret in its body. Nothing here logs a
// body, a refusal answers with the console's sentence (which never quotes a secret), and an
// unexpected failure is logged by its error's NAME only and answered with no text of its own.

import "server-only";
import { NextResponse } from "next/server";
import type { z } from "zod";
import type { AuditStreamDestinationView } from "@/lib/audit-stream/destinations";
import { type ActionError, ActionRefusal, type ActionResult } from "@/lib/actions/result";
import { UnauthorizedError } from "@/lib/auth/errors";
import { runWithActor } from "@/lib/authz/actor-context";
import { type Actor, ForbiddenError } from "@/lib/authz/types";
import { log } from "@/lib/observability/log";

/** The 400 a body that does not parse is answered with: the first issue, at its path. Never a value. */
export function invalidBody(error: z.ZodError): NextResponse {
	const issue = error.issues[0];
	const message = issue ? `${issue.path.join(".") || "body"}: ${issue.message}` : "Invalid request body";
	return NextResponse.json({ error: message }, { status: 400 });
}

/**
 * A console refusal as an HTTP answer, with the console's sentence.
 *
 *   validation 400 · unauthenticated 401 · entitlement 402 · forbidden 403 · not-found 404 ·
 *   conflict 409 · anything else 500, with nothing of its own text.
 */
export function refusalResponse(error: ActionError): NextResponse {
	switch (error.kind) {
		case "validation":
			return NextResponse.json({ error: error.message }, { status: 400 });
		case "unauthenticated":
			return NextResponse.json({ error: "Sign in again: run `alethia login`." }, { status: 401 });
		case "entitlement":
			return NextResponse.json({ error: error.message, code: "plan_limit" }, { status: 402 });
		case "forbidden":
			return NextResponse.json({ error: error.message, code: error.code ?? "forbidden" }, { status: 403 });
		case "not-found":
			return NextResponse.json({ error: error.message, code: error.code?.toLowerCase() ?? "not_found" }, { status: 404 });
		case "conflict":
			return NextResponse.json({ error: error.message, code: error.code?.toLowerCase() ?? "conflict" }, { status: 409 });
		default:
			return NextResponse.json({ error: "Internal Server Error" }, { status: 500 });
	}
}

/**
 * What a READ (or anything unexpected) threw, as an HTTP answer. The reads throw rather than return a
 * result: a permission the PDP refused, or a refusal of their own. Anything else is ours and is
 * logged by its name only, never forwarded — its text could carry a request's secret.
 */
export function thrownResponse(err: unknown, where: string): NextResponse {
	if (err instanceof ForbiddenError) {
		return refusalResponse({ kind: "forbidden", message: "You don't have permission to do that." });
	}
	if (err instanceof UnauthorizedError) return refusalResponse({ kind: "unauthenticated" });
	if (err instanceof ActionRefusal) {
		if (err.kind === "entitlement") return refusalResponse({ kind: "entitlement", message: err.message, feature: err.feature ?? "" });
		return refusalResponse({ kind: err.kind, message: err.message, code: err.code });
	}
	log.error(`audit-stream/${where}: request failed`, { err_name: err instanceof Error ? err.name : typeof err });
	return NextResponse.json({ error: "Internal Server Error" }, { status: 500 });
}

/**
 * Runs one of the console's destination writes as `actor`: the console's refusal as its HTTP answer,
 * or `answer` over the destination the write left. The route writes `answer` itself, so the answer's
 * contract and status stay readable in the route file (tests/lib/openapi/drift.test.ts reads them
 * there).
 *
 * @param actor the token's caller, already through `authorizeCli`
 * @param where the route's name, for the log line of an unexpected failure
 * @param write the server action call
 * @param answer the success answer, built with `cliJson`
 */
export async function destinationWrite(
	actor: Actor,
	where: string,
	write: () => Promise<ActionResult<AuditStreamDestinationView>>,
	answer: (destination: AuditStreamDestinationView) => NextResponse,
): Promise<NextResponse> {
	try {
		return await runWithActor(actor, async () => {
			const result = await write();
			if (!result.ok) return refusalResponse(result.error);
			return answer(result.data);
		});
	} catch (err: unknown) {
		return thrownResponse(err, where);
	}
}

/** The route context of a destination route. */
export interface DestinationRouteContext {
	params: Promise<{ id: string }>;
}
