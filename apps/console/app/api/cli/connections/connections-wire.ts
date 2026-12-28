// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// What the `/api/cli/connections` and `/api/cli/agent-connections` routes share: the answers that
// are not the console's own read or write.
//
// The routes are thin. They authenticate the CLI token (`authorizeCli`), then run the SAME functions
// the console's Connectors page and Connected agents page run — the board's read, and the server
// actions behind the connect form, rename, disconnect and Disconnect agent — as the token's actor.
// Each action asks the PDP for its own verb again; nothing here decides who may write.

import "server-only";
import { NextResponse } from "next/server";
import type { z } from "zod";
import type { ActionError } from "@/lib/actions/result";
import { UnauthorizedError } from "@/lib/auth/errors";
import { ForbiddenError } from "@/lib/authz/types";
import { log } from "@/lib/observability/log";

/** A write's answer is never cached: it is about this request only. */
export const NO_STORE = { "Cache-Control": "no-store" };

/** No connection with that id in the caller's view: the same answer for another org's id. */
export function connectionNotFound(): NextResponse {
	return NextResponse.json({ error: "Connection not found.", code: "not_found" }, { status: 404 });
}

/**
 * The 400 a body that does not parse is answered with: the first issue's path and message. Never a
 * value — a connect body carries a credential.
 */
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
 * What a read or write threw, as an HTTP answer: a permission the PDP refused, or ours. Ours is logged
 * by its class only and never forwarded — a message from deep in a provider client could name a host,
 * an account, or the credential it was handed.
 */
export function connectionsFailure(err: unknown, where: string): NextResponse {
	if (err instanceof ForbiddenError) {
		return NextResponse.json({ error: "You don't have permission to do that.", code: "forbidden" }, { status: 403 });
	}
	if (err instanceof UnauthorizedError) return refusalResponse({ kind: "unauthenticated" });
	log.error(`cli/connections/${where}: request failed`, { err_name: err instanceof Error ? err.name : typeof err });
	return NextResponse.json({ error: "Internal Server Error" }, { status: 500 });
}

/**
 * The refusal for a credential that is not a person: a service token acts for the organization, and a
 * person's own connections (their connected agents, their git sign-ins) are not the organization's.
 */
export function personOnly(what: string): NextResponse {
	return NextResponse.json(
		{ error: `${what} belong to a person. Sign in as yourself with \`alethia login\`; a service token cannot reach them.`, code: "forbidden" },
		{ status: 403 },
	);
}
