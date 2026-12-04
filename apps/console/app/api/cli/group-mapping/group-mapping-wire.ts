// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// What the `/api/cli/group-mapping` routes share (#8658): the console's refusals as HTTP answers,
// and the group a body names as the console's input takes it. The rows become the wire through the
// mappers beside the wire schemas (lib/validations/cli-group-mapping.ts), which the MCP tools share.
//
// The routes are thin. Each authenticates the CLI token (`authorizeCli`), then runs the SAME function
// the console's group-mapping page runs — the reads in lib/rpc/procedures/sso-group-mapping.ts and the
// server actions in app/server/actions/sso-group-mapping.ts — as the token's actor (`runWithActor`), so
// the permission check, the `groupMapping` entitlement, the identity group port and every rule of the
// setting are the console's, in the console's words. Nothing here decides who may do what.

import "server-only";
import { NextResponse } from "next/server";
import type { z } from "zod";
import { type ActionError, ActionRefusal } from "@/lib/actions/result";
import { UnauthorizedError } from "@/lib/auth/errors";
import { ForbiddenError } from "@/lib/authz/types";
import { log } from "@/lib/observability/log";
import type { MappingSource } from "@/lib/validations/sso-group-mapping";

/** The group a body names, as the console's input takes it. The body's refinement holds it to one. */
export function sourceOf(body: { claim_group_id?: string; scim_group_id?: string }): MappingSource {
	return body.claim_group_id !== undefined
		? { kind: "claim", claimGroupId: body.claim_group_id }
		: { kind: "scim", scimGroupId: body.scim_group_id ?? "" };
}

/** The 400 a body that does not parse is answered with: the first issue, at its path. */
export function invalidBody(error: z.ZodError): NextResponse {
	const issue = error.issues[0];
	const message = issue ? `${issue.path.join(".") || "body"}: ${issue.message}` : "Invalid request body";
	return NextResponse.json({ error: message }, { status: 400 });
}

/**
 * A console refusal as an HTTP answer, with the console's sentence. A refusal the console names with a
 * code (the link-team confirm's `PREVIEW_STALE`) carries it lower-cased, so the CLI can say what to do.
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
 * PDP refused, or a refusal of the setting's own (the preview's entitlement, a team that is not the
 * organization's). Anything else is ours and is logged, never forwarded.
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
	log.error(`group-mapping/${where}: request failed`, { err_name: err instanceof Error ? err.name : typeof err });
	return NextResponse.json({ error: "Internal Server Error" }, { status: 500 });
}
