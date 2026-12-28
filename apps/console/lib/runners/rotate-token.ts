// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Rotating a registered runner's token: a new token replaces the old one at once.
//
// A runner authenticates with `X-Runner-ID` + `X-Runner-Token`, and `verifyRunnerToken`
// (lib/runners/auth.ts) compares the token's SHA-256 with `runners.token_hash` on every request,
// with nothing cached in between. So writing a new hash IS the cut-over: the next request carrying
// the old token is refused, and there is no window in which both work. The one connection that
// outlives a request, the wake stream, re-checks the hash on every heartbeat and is closed within
// one (~10 s; app/api/runners/wake/route.ts). The runner keeps its id, its name, its default flag
// and its history; only the credential changes.
//
// Only a REGISTERED runner (`operator: "self"`, `provisioning: "registered"`) is rotated here. Its
// operator started it with the token `runner register` printed, so they are the one who can restart
// it with a new one. A DEPLOYED runner is handed its token by its lifecycle job at claim
// (lib/runners/lifecycle-token.ts), so a token minted here would reach nobody and the runner would
// simply stop; updating it (UPDATE_RUNNER) already re-mints its token. A managed runner is the platform's.
//
// The console action (app/server/actions/runners.ts) and the CLI route
// (app/api/cli/runners/[id]/rotate-token/route.ts) both call this; each does its own permission
// check and tenancy scoping first, and records the event once this has succeeded.

import { and, eq } from "drizzle-orm";
import { z } from "zod";
import type { Db, Tx } from "@/lib/db";
import { runners } from "@/lib/db/schema";
import { generateRunnerToken } from "@/lib/runners/auth";

/** The activity-log action a rotation is recorded under. "rotate" reads as "rotated runner <name>". */
export const RUNNER_TOKEN_ROTATE_ACTIVITY = "rotate";

/** The runner row a rotation answers with: the whole row, so the CLI can reuse the registration wire. */
type RunnerRow = typeof runners.$inferSelect;

/** What a rotation came to. `token` is the new plaintext, returned this once and stored nowhere. */
export type RunnerTokenRotation =
	| { kind: "rotated"; runner: RunnerRow; token: string }
	| { kind: "not-found" }
	| { kind: "not-registered"; name: string };

/**
 * Replaces the token of the registered runner `runnerId` and returns the new one.
 *
 * `scope` narrows the lookup to one organization's runners. The CLI route passes the caller's org
 * (it queries without row-level security); the console action runs under `withActorScope`, where
 * RLS already does that, and passes none.
 *
 * An id that is not a UUID names no runner, and answers `not-found` rather than a database error.
 *
 * The update re-states the registered condition in its own WHERE, so a runner whose kind changed
 * between the read and the write is not rotated: it answers `not-registered`, not a stale success.
 */
export async function rotateRegisteredRunnerToken(
	db: Db | Tx,
	runnerId: string,
	scope?: { orgId: string },
): Promise<RunnerTokenRotation> {
	if (!z.string().uuid().safeParse(runnerId).success) return { kind: "not-found" };
	const idMatch = scope
		? and(eq(runners.id, runnerId), eq(runners.org_id, scope.orgId))
		: eq(runners.id, runnerId);
	const [found] = await db
		.select({ name: runners.name, operator: runners.operator, provisioning: runners.provisioning })
		.from(runners)
		.where(idMatch)
		.limit(1);
	if (!found) return { kind: "not-found" };
	if (found.operator !== "self" || found.provisioning !== "registered") {
		return { kind: "not-registered", name: found.name };
	}

	const { token, hash } = generateRunnerToken();
	const [runner] = await db
		.update(runners)
		.set({ token_hash: hash })
		.where(and(idMatch, eq(runners.operator, "self"), eq(runners.provisioning, "registered")))
		.returning();
	if (!runner) return { kind: "not-registered", name: found.name };
	return { kind: "rotated", runner, token };
}
