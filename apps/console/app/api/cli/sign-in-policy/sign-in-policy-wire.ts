// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// What the `/api/cli/sign-in-policy` route shares (#8661): the console's refusals as HTTP answers.
//
// The route is thin. It authenticates the CLI token (`authorizeCli`), then runs the SAME functions
// the console's sign-in policy settings run — the read `readSignInPolicy`
// (lib/rpc/procedures/sign-in-policy.ts) and the one write path `updateSignInPolicyAs`
// (lib/sign-in-policy/write.ts) — as the token's actor (`runWithActor`), so the owner rule, the plan,
// the bounds and the owner's own factor are the console's, in the console's words. Nothing here
// decides who may do what.
//
// Each refusal carries a `code` the CLI turns into a next step: `plan_limit` (the plan does not
// include the setting, or a lapsed licence: it can only be relaxed), `forbidden` (not an owner),
// `owner_needs_second_factor` / `owner_needs_passkey` (the owner must hold the factor they are about
// to require), `personal_organization`, and `invalid_input` (a body the console's schema refuses,
// such as a lifetime outside its bounds).

import "server-only";
import { NextResponse } from "next/server";
import type { z } from "zod";
import { ActionRefusal } from "@/lib/actions/result";
import { UnauthorizedError } from "@/lib/auth/errors";
import { ForbiddenError } from "@/lib/authz/types";
import { log } from "@/lib/observability/log";
import { type signInPolicyBody, signInPolicyUpdateOf } from "@/lib/validations/cli-sign-in-policy";
import { type SignInPolicyUpdate, signInPolicyUpdateSchema } from "@/lib/validations/sign-in-policy";

/** The 400 a body that does not parse is answered with: the first issue, at its path. */
export function invalidBody(error: z.ZodError): NextResponse {
	const issue = error.issues[0];
	const message = issue ? `${issue.path.join(".") || "body"}: ${issue.message}` : "Invalid request body";
	return NextResponse.json({ error: message, code: "invalid_input" }, { status: 400 });
}

/**
 * The wire body as the console's own write input, checked by the console's own schema
 * (`signInPolicyUpdateSchema`), or the 400 it refuses it with, in the console's sentence: the bounds,
 * and at least one setting.
 */
export function changeOf(body: z.output<typeof signInPolicyBody>): SignInPolicyUpdate | NextResponse {
	const change = signInPolicyUpdateSchema.safeParse(signInPolicyUpdateOf(body));
	if (change.success) return change.data;
	const message = change.error.issues[0]?.message ?? "Invalid request body";
	return NextResponse.json({ error: message, code: "invalid_input" }, { status: 400 });
}

/**
 * What the read or the write threw, as an HTTP answer, with the console's sentence:
 *
 *   PDP refusal 403 · no session 401 · plan 402 · not an owner 403 · not-found 404 · any other
 *   refusal 409 with its code lowercased · anything else 500, logged and never forwarded.
 */
export function thrownResponse(err: unknown, where: string): NextResponse {
	if (err instanceof ForbiddenError) {
		return NextResponse.json({ error: "You don't have permission to do that.", code: "forbidden" }, { status: 403 });
	}
	if (err instanceof UnauthorizedError) {
		return NextResponse.json({ error: "Sign in again: run `alethia login`." }, { status: 401 });
	}
	if (err instanceof ActionRefusal) {
		if (err.kind === "entitlement") return NextResponse.json({ error: err.message, code: "plan_limit" }, { status: 402 });
		if (err.code === "NOT_AN_OWNER") return NextResponse.json({ error: err.message, code: "forbidden" }, { status: 403 });
		if (err.kind === "not-found") return NextResponse.json({ error: err.message, code: "not_found" }, { status: 404 });
		return NextResponse.json({ error: err.message, code: err.code?.toLowerCase() ?? "conflict" }, { status: 409 });
	}
	log.error(`sign-in-policy/${where}: request failed`, { err_name: err instanceof Error ? err.name : typeof err });
	return NextResponse.json({ error: "Internal Server Error" }, { status: 500 });
}
