// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// THE BELL'S READ MARK, on the server (#10701, over #10700's last-seen mark). One durable answer to
// "what has this person already seen in the bell", the same on a laptop and a phone: the moment they
// last pressed Mark all read in this organization. An entry is unread when it happened after that
// moment; a person with no mark yet (first visit) has seen nothing, so everything that asks for
// attention is unread.
//
// It stores nothing of its own: it is the `notifications` surface of `activity_last_seen`
// (lib/events/last-seen.ts), whose `seen_at` is the moment and whose activity id stays null. Both
// functions take the caller's resolved ACTOR and hand its scope on, so the person and the org a mark
// belongs to come from the session, never from a request. Only a person's own credential reads or
// moves it: a service token's `userId` is the profile that minted it, and an agent's grant is not the
// person looking at the bell, so neither may move the person's mark.

import "server-only";

import { isInteractiveCredential } from "@/lib/authz/actor-credential";
import { type Actor, ForbiddenError, type ResolvedScope } from "@/lib/authz/types";
import { markSeen, readLastSeen } from "@/lib/events/last-seen";
import type { BellReadMark } from "@/lib/notifications/unread";

/** The actor's scope, refused for every credential but a person's own browser session. */
function personScope(actor: Actor): ResolvedScope {
	const { credential, ...scope } = actor;
	if (!isInteractiveCredential(credential)) {
		throw new ForbiddenError("view", { type: "org", orgId: actor.orgId }, "bell_mark_person_only");
	}
	return scope;
}

/** The actor's mark in the actor's org. */
export async function readBellMark(actor: Actor): Promise<BellReadMark> {
	const mark = await readLastSeen(personScope(actor), "notifications");
	return { seenAt: mark ? mark.seenAt.toISOString() : null };
}

/** Moves the actor's mark in the actor's org to now: Mark all read. */
export async function markBellRead(actor: Actor): Promise<BellReadMark> {
	const mark = await markSeen(personScope(actor), { surface: "notifications", lastSeenActivityId: null });
	return { seenAt: mark.seenAt.toISOString() };
}
