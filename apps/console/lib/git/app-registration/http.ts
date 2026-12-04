// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// What the App setup routes (app/api/git/app-registration/**) share: who is asking, and the JSON
// answers. Every route answers JSON except the callback, which redirects.
//
// A JSON route that changes something requires `Content-Type: application/json`. A cross-site HTML
// form cannot send that type without a CORS preflight this console never grants, so a page on
// another site cannot start, re-open or cancel a setup in an admin's browser.

import { UnauthorizedError } from "@/lib/auth/errors";
import { currentActor } from "@/lib/authz/guard";
import { type Actor, ForbiddenError } from "@/lib/authz/types";
import type { StartRefusal } from "./start";
import { refusalResponse } from "./start";

/** A JSON answer. */
export function json(status: number, body: object): Response {
	return Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

/** The person asking, or the 401/403 answer when there is none. */
export async function actorOrAnswer(): Promise<{ actor: Actor } | { answer: Response }> {
	try {
		return { actor: await currentActor() };
	} catch (err) {
		if (err instanceof UnauthorizedError) return { answer: json(401, { error: "Sign in first." }) };
		if (err instanceof ForbiddenError) return { answer: json(403, { error: "Forbidden." }) };
		throw err;
	}
}

/** Null when the request is a JSON request; else the 415 answer. */
export function requireJson(req: Request): Response | null {
	const type = (req.headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase();
	return type === "application/json" ? null : json(415, { error: "Send application/json." });
}

/** The answer for a refusal. */
export function refusalAnswer(refusal: StartRefusal): Response {
	const { status, error } = refusalResponse(refusal);
	return json(status, refusal.reason === "address_unusable" ? { error, reason: refusal.refusal } : { error, reason: refusal.reason });
}
