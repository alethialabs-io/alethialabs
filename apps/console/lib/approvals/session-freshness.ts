// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import "server-only";

// UNTIL WHEN THE VIEWER MAY DECIDE (approvals final design 2026-12-26, §9 item 2). Deciding refuses a
// console sign-in older than `DECIDER_SESSION_MAX_AGE_MS`, for approve AND deny (decide.ts, and the
// access-change decision). The reads say in advance until when the viewer's sign-in passes that test,
// from the SAME session the decision action reads (`auth.api.getSession` on the request's cookies), so
// the page can replace both buttons with "Sign in again" before the click and flip live when the time
// passes. The refusal at the click stays the fallback for a skewed clock.

import { headers } from "next/headers";
import { auth } from "@/lib/auth";
import type { Actor } from "@/lib/authz/types";
import { log } from "@/lib/observability/log";
import { DECIDER_SESSION_MAX_AGE_MS } from "./decide";

/** The instant the session that began at `createdAt` stops being fresh enough to decide. */
export function freshUntil(createdAt: Date): string {
	return new Date(createdAt.getTime() + DECIDER_SESSION_MAX_AGE_MS).toISOString();
}

/**
 * Until when `actor`'s console sign-in may decide, or null when the actor is not a console person or no
 * session is on the request (a failed lookup reads as none: the decision then refuses, and says why).
 */
export async function sessionFreshUntil(actor: Actor): Promise<string | null> {
	if (actor.credential !== "session" || actor.ceiling) return null;
	try {
		const session = await auth.api.getSession({ headers: await headers() });
		if (!session?.user || session.user.id !== actor.userId) return null;
		return freshUntil(new Date(session.session.createdAt));
	} catch (error) {
		log.error("[approvals] session lookup for freshness failed", { err: error });
		return null;
	}
}
