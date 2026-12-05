// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// What the `/api/cli/sso-policy` route shares (#8657): the console's refusals as HTTP answers.
//
// The route is thin. It authenticates the CLI token (`authorizeCli`), then runs the SAME function the
// console's enforced-SSO settings run — the read in lib/rpc/procedures/sso-enforcement.ts and the
// server action in app/server/actions/sso-enforcement.ts — as the token's actor (`runWithActor`), so
// the owner rule, the `enforcedSso` entitlement, the verified-provider rule and the email-code rule
// are the console's, in the console's words. Nothing here decides who may do what.
//
// Each refusal carries a `code` the CLI turns into a next step: `plan_limit` (no entitlement, or a
// lapsed licence: read-only), `forbidden` (not an owner), `conflict` (switching on with no verified
// provider, or a personal workspace; the console's sentence says which), `invalid_input` (a body the
// console's schema refuses, such as the owners' email-code route asked to be off).

import "server-only";
import { NextResponse } from "next/server";
import type { z } from "zod";
import { type ActionError, ActionRefusal } from "@/lib/actions/result";
import { UnauthorizedError } from "@/lib/auth/errors";
import { ForbiddenError } from "@/lib/authz/types";
import { log } from "@/lib/observability/log";

/** The 400 a body that does not parse is answered with: the first issue, at its path. */
export function invalidBody(error: z.ZodError): NextResponse {
	const issue = error.issues[0];
	const message = issue ? `${issue.path.join(".") || "body"}: ${issue.message}` : "Invalid request body";
	return NextResponse.json({ error: message, code: "invalid_input" }, { status: 400 });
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
			return NextResponse.json({ error: error.message, code: "invalid_input" }, { status: 400 });
		case "unauthenticated":
			return NextResponse.json({ error: "Sign in again: run `alethia login`." }, { status: 401 });
		case "entitlement":
			return NextResponse.json({ error: error.message, code: "plan_limit" }, { status: 402 });
		case "forbidden":
			return NextResponse.json({ error: error.message, code: error.code ?? "forbidden" }, { status: 403 });
		case "not-found":
			return NextResponse.json({ error: error.message, code: "not_found" }, { status: 404 });
		case "conflict":
			return NextResponse.json({ error: error.message, code: error.code?.toLowerCase() ?? "conflict" }, { status: 409 });
		default:
			return NextResponse.json({ error: "Internal Server Error" }, { status: 500 });
	}
}

/**
 * What the READ threw, as an HTTP answer: a permission the PDP refused, or a refusal of the setting's
 * own. Anything else is ours and is logged, never forwarded.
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
	log.error(`sso-policy/${where}: request failed`, { err_name: err instanceof Error ? err.name : typeof err });
	return NextResponse.json({ error: "Internal Server Error" }, { status: 500 });
}
