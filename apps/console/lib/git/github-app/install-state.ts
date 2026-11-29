// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The single-use `state` that ties an install callback to the install it started from.
//
// `GET /api/git/github/install` mints a random state, puts it in the URL it sends the person to
// GitHub with, and keeps it — with who started the install and for which org — in an HttpOnly
// cookie scoped to the callback's path. GitHub hands the same state back to the callback. The callback
// accepts the install only when the query's state equals the cookie's, the cookie is younger than
// {@link INSTALL_STATE_TTL_SECONDS}, and the signed-in person and their org are the ones that started
// it; it then clears the cookie, so a state is good for one callback.
//
// The cookie is not signed, and does not need to be: only this console can set it, and a person who
// edits their own cookie gains nothing, because the callback still requires the person to hold
// `connector:manage_connectors` in the org it names, and the org it names must be the org they are
// acting in. What the state defends against is a callback the person did not start — a link that
// carries someone else's `installation_id` and `code`.

import { randomBytes, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { GITHUB_APP_PATHS } from "./manifest";

/** The cookie holding the pending install. */
export const INSTALL_STATE_COOKIE = "alethia_github_install";

/** How long a started install may take before its callback is refused. */
export const INSTALL_STATE_TTL_SECONDS = 600;

/** The path the cookie is sent to: the routes under /api/git/github, and nowhere else. */
export const INSTALL_STATE_COOKIE_PATH = GITHUB_APP_PATHS.installCallback.replace(/\/callback$/, "");

/** A started install, as the cookie carries it. */
export interface PendingInstall {
	state: string;
	orgId: string;
	userId: string;
	issuedAtMs: number;
}

const pendingSchema = z.object({
	s: z.string().min(1),
	o: z.string().min(1),
	u: z.string().min(1),
	t: z.number().int().nonnegative(),
});

/** Mints a new pending install for `actor`, with 32 random bytes of state. */
export function newPendingInstall(actor: { userId: string; orgId: string }, now: Date = new Date()): PendingInstall {
	return {
		state: randomBytes(32).toString("base64url"),
		orgId: actor.orgId,
		userId: actor.userId,
		issuedAtMs: now.getTime(),
	};
}

/** The cookie value for a pending install. */
export function encodePendingInstall(p: PendingInstall): string {
	return Buffer.from(JSON.stringify({ s: p.state, o: p.orgId, u: p.userId, t: p.issuedAtMs }), "utf8").toString(
		"base64url",
	);
}

/** The pending install a cookie value holds, or null when it is absent or not one. */
export function decodePendingInstall(value: string | undefined): PendingInstall | null {
	if (!value) return null;
	let json: unknown;
	try {
		json = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
	} catch {
		return null;
	}
	const parsed = pendingSchema.safeParse(json);
	if (!parsed.success) return null;
	return { state: parsed.data.s, orgId: parsed.data.o, userId: parsed.data.u, issuedAtMs: parsed.data.t };
}

/** Compares two states in constant time for equal lengths. */
function sameState(a: string, b: string): boolean {
	const x = Buffer.from(a, "utf8");
	const y = Buffer.from(b, "utf8");
	return x.length === y.length && timingSafeEqual(x, y);
}

/**
 * Whether a callback may proceed on this pending install: the state matches, it has not expired, and
 * the person and the org are the ones that started it. Returns why not, or null when it may.
 */
export function pendingInstallProblem(
	pending: PendingInstall | null,
	queryState: string | null,
	actor: { userId: string; orgId: string },
	now: Date = new Date(),
): "missing" | "mismatch" | "expired" | "different_person" | "different_org" | null {
	if (pending === null || queryState === null || queryState === "") return "missing";
	if (!sameState(pending.state, queryState)) return "mismatch";
	const age = now.getTime() - pending.issuedAtMs;
	if (age < 0 || age > INSTALL_STATE_TTL_SECONDS * 1000) return "expired";
	if (pending.userId !== actor.userId) return "different_person";
	if (pending.orgId !== actor.orgId) return "different_org";
	return null;
}
