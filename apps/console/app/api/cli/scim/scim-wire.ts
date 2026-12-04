// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// What the `/api/cli/scim` routes share (#8659): the console's refusals as HTTP answers, and the body
// of a credential request as the console's input takes it.
//
// The routes are thin. Each authenticates the CLI token (`authorizeCli`), then runs the SAME function
// the console's SCIM page runs — the reads in lib/rpc/procedures/scim.ts and the server actions in
// app/server/actions/scim.ts — as the token's actor (`runWithActor`), so the permission check, the
// `scim` entitlement (and its absence for revoke and disconnect, so a lapsed licence can still shut
// off what it set up) and every rule of the plugin are the console's, in the console's words. Nothing
// here decides who may do what.

import "server-only";
import { NextResponse } from "next/server";
import type { z } from "zod";
import { type ActionError, ActionRefusal } from "@/lib/actions/result";
import { UnauthorizedError } from "@/lib/auth/errors";
import { ForbiddenError } from "@/lib/authz/types";
import { log } from "@/lib/observability/log";
import type { scimCredentialBody } from "@/lib/validations/cli-contract";

/**
 * The headers of an answer that carries a credential's token: never stored by a cache between the
 * console and the CLI, and never sniffed as anything but JSON.
 */
export const NO_STORE: HeadersInit = { "Cache-Control": "no-store", Pragma: "no-cache" };

/** A credential request's body as the console's action takes it; a field left out keeps its default. */
export function credentialInputOf(body: z.output<typeof scimCredentialBody>): {
	expiresInDays?: number;
	scopes?: z.output<typeof scimCredentialBody>["scopes"];
} {
	return {
		...(body.expires_in_days === undefined ? {} : { expiresInDays: body.expires_in_days }),
		...(body.scopes === undefined ? {} : { scopes: body.scopes }),
	};
}

/** The 400 a body that does not parse is answered with: the first issue, at its path. */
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
 * What a READ threw, as an HTTP answer. The reads throw rather than return a result: a permission the
 * PDP refused, or a refusal of their own. Anything else is ours and is logged by its name only, never
 * forwarded.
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
	log.error(`scim/${where}: request failed`, { err_name: err instanceof Error ? err.name : typeof err });
	return NextResponse.json({ error: "Internal Server Error" }, { status: 500 });
}
