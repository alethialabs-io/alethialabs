// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// WHICH SURFACE ASKED FOR A JOB (Jobs S4). Every job insert goes through `signedJob`
// (lib/db/signed-job.ts), which stamps `jobs.requested_via` from here, so the Jobs page can say
// "through Claude Code / the CLI" for every job, not only a design-file render.
//
// The answer comes from the actor the request BOUND (`runWithActor`, lib/authz/actor-context.ts):
// the CLI routes and the MCP route bind the actor they verified; a console request binds none and
// reads its person from the session, so it records nothing — the console is the default, and a
// missing value reads as "the console". A scheduled or system enqueue binds none either.
//
// DISPLAY ONLY, like the column it fills: nothing that decides who may plan, approve or apply reads
// it (lib/git/pr-loop/opened-via.ts, header).

import { getInjectedActor } from "@/lib/authz/actor-context";
import type { Actor } from "@/lib/authz/types";
import { parseRequestedVia, type RequestedVia } from "@/lib/git/pr-loop/opened-via";

/**
 * The surface `actor`'s credential is: `cli` for a CLI login or a service token, `mcp:<client>` for
 * a connected agent's OAuth client, and null for a console session and the in-app agent (which runs
 * inside the console).
 */
export function requestedViaOf(actor: Pick<Actor, "credential" | "credentialRef">): RequestedVia | null {
	switch (actor.credential) {
		case "cli_session":
		case "service_token":
			return "cli";
		case "agent_oauth":
			return actor.credentialRef ? parseRequestedVia(`mcp:${actor.credentialRef}`) : null;
		default:
			return null;
	}
}

/** The surface the current request came through, read from the actor it bound; null when it bound none. */
export function requestedViaNow(): RequestedVia | null {
	const actor = getInjectedActor();
	return actor ? requestedViaOf(actor) : null;
}
