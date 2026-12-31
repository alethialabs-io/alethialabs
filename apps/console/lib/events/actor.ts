// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The typed actor of an Activity event (#10665, DECISIONS A-32): who acted, for whom, through what, and
// with which credential. Pure (no I/O), so the feed's client-side code can import it.
//
// Two directions:
//   · actorFromScope — WRITING. The actor a request's scope stands for, from what the scope carries
//     today (its credential kind, its service-token id, the agent mark). What it cannot know yet — the
//     agent client's name, a token's name, the surface of a CLI device login bound as `session` — is
//     left null for the caller (or #10689's request context) to supply through `recordActivity`'s
//     `actor` option. It never guesses: a null `via` is "not known here", not "console".
//   · actorOfRow — READING. A row's actor, including the rows written before #10665, whose new columns
//     are NULL: the system actor reads as `system`, everyone else as `person` (which is what those
//     rows claimed: before #10665 an agent or a token was recorded as its person).

import type { ResolvedScope } from "@/lib/authz/types";
import { CREDENTIAL_KINDS, type CredentialKind } from "@/lib/authz/types";
import { SYSTEM_ACTOR_ID } from "@/lib/authz/system-actor";
import { arrayIncludes } from "@/lib/type-guards";
import { ACTOR_KINDS, EVENT_VIA, type ActorKind, type EventVia } from "@/lib/events/kinds";

/**
 * The activity-log actor id of an event Alethia staff caused (break-glass, a support action): the
 * staff member's own identity is Alethia's record, not the customer's, so the row names the role. Not
 * the all-zero id (an erased person) and not SYSTEM_ACTOR_ID (Alethia acting on its own).
 */
export const STAFF_ACTOR_ID = "00000000-0000-0000-0000-000000000002";

/** The most characters a `client`, `credential_ref` or `request_id` may hold (the table's CHECK). */
export const EVENT_TEXT_MAX = 200;

/** Who acted, for whom, through what. Every field is what the row's matching column holds. */
export interface EventActor {
	kind: ActorKind;
	/** The accountable person (`actor_id`); SYSTEM_ACTOR_ID or STAFF_ACTOR_ID for those kinds. */
	personId: string;
	via: EventVia | null;
	/** The program that acted ("Claude Code", a token's name). Never a person's name or login. */
	client: string | null;
	/** Which credential of its kind: a service token id, an OAuth client id. Never a secret. */
	credentialRef: string | null;
	/** The request's id, shared by every row of one chain. */
	requestId: string | null;
}

/** What a caller may say about the actor beyond what its scope carries. */
export type EventActorOverride = Partial<Omit<EventActor, "personId">>;

/** The credential kind a scope was bound with, when it carries one (an `Actor` at runtime). */
function credentialOf(scope: ResolvedScope): CredentialKind | null {
	if (!("credential" in scope)) return null;
	const credential = scope.credential;
	return arrayIncludes(CREDENTIAL_KINDS, credential) ? credential : null;
}

/**
 * The kind and surface a credential implies. `session` has no surface here: `authorizeCli` still binds a
 * CLI device login as `session` (lib/authz/types.ts CREDENTIAL_KINDS), so "console" would be a guess.
 */
function kindAndVia(credential: CredentialKind | null, onBehalfOfAgent: boolean): { kind: ActorKind; via: EventVia | null } {
	switch (credential) {
		case "service_token":
			return { kind: "token", via: "cli" };
		case "agent_oauth":
			return { kind: "agent", via: "mcp" };
		case "agent_in_app":
			return { kind: "agent", via: "assistant" };
		case "cli_session":
			return { kind: onBehalfOfAgent ? "agent" : "person", via: "cli" };
		case "session":
			return { kind: onBehalfOfAgent ? "agent" : "person", via: onBehalfOfAgent ? "cli" : null };
		case null:
			return { kind: onBehalfOfAgent ? "agent" : "person", via: null };
	}
}

/** Cuts a free-text actor field to the column's bound, or null when empty. */
function bounded(value: string | null | undefined): string | null {
	if (value === null || value === undefined) return null;
	const trimmed = value.trim();
	return trimmed === "" ? null : trimmed.slice(0, EVENT_TEXT_MAX);
}

/**
 * The actor a request's scope stands for, with the caller's `override` on top. The system actor is
 * always `system`, whatever the override says, so a row cannot claim a person did what Alethia did.
 */
export function actorFromScope(scope: ResolvedScope, override?: EventActorOverride): EventActor {
	if (scope.userId === SYSTEM_ACTOR_ID) {
		return {
			kind: "system",
			personId: SYSTEM_ACTOR_ID,
			via: override?.via ?? "schedule",
			client: null,
			credentialRef: null,
			requestId: bounded(override?.requestId),
		};
	}
	const derived = kindAndVia(credentialOf(scope), scope.onBehalfOfAgent === true);
	const kind = override?.kind ?? derived.kind;
	return {
		kind,
		// The two role actors have fixed ids (the table's `authz_activity_actor_kind_id` check).
		personId: kind === "staff" ? STAFF_ACTOR_ID : kind === "system" ? SYSTEM_ACTOR_ID : scope.userId,
		via: override?.via ?? derived.via,
		client: bounded(override?.client),
		credentialRef: bounded(override?.credentialRef ?? scope.credentialRef ?? null),
		requestId: bounded(override?.requestId),
	};
}

/** The system actor, for an event Alethia observed on its own. */
export function systemActor(via: EventVia = "schedule", requestId: string | null = null): EventActor {
	return { kind: "system", personId: SYSTEM_ACTOR_ID, via, client: null, credentialRef: null, requestId: bounded(requestId) };
}

/** The columns of a row {@link actorOfRow} reads. */
export interface ActorColumns {
	actor_id: string;
	actor_kind: string | null;
	via: string | null;
	client: string | null;
	credential_ref: string | null;
	request_id: string | null;
}

/**
 * A row's actor. A row written before #10665 (NULL `actor_kind`) is `system` when its actor is the
 * system actor and `person` otherwise; an unknown stored value (a kind added later, read by an older
 * build) falls back the same way rather than failing the page.
 */
export function actorOfRow(row: ActorColumns): EventActor {
	const legacyKind: ActorKind = row.actor_id === SYSTEM_ACTOR_ID ? "system" : row.actor_id === STAFF_ACTOR_ID ? "staff" : "person";
	return {
		kind: row.actor_kind !== null && arrayIncludes(ACTOR_KINDS, row.actor_kind) ? row.actor_kind : legacyKind,
		personId: row.actor_id,
		via: row.via !== null && arrayIncludes(EVENT_VIA, row.via) ? row.via : null,
		client: row.client,
		credentialRef: row.credential_ref,
		requestId: row.request_id,
	};
}
