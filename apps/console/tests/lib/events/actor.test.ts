// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// #10665: the typed actor. Writing, every credential kind maps to one actor kind and surface, and never
// guesses a surface it cannot know; reading, a row written before the contract still has an actor.

import { describe, expect, it } from "vitest";
import { actorFromScope, actorOfRow, EVENT_TEXT_MAX, STAFF_ACTOR_ID, systemActor } from "@/lib/events/actor";
import { SYSTEM_ACTOR_ID } from "@/lib/authz/system-actor";
import type { Actor } from "@/lib/authz/types";

const BASE = { userId: "11111111-1111-1111-1111-111111111111", orgId: "22222222-2222-2222-2222-222222222222" };

/** An actor bound with `credential`, as the guards build one. */
function bound(credential: Actor["credential"], extra: Partial<Actor> = {}): Actor {
	return { ...BASE, credential, ...extra };
}

describe("actorFromScope", () => {
	it.each([
		["service_token", "token", "cli"],
		["agent_oauth", "agent", "mcp"],
		["agent_in_app", "agent", "assistant"],
		["cli_session", "person", "cli"],
	] as const)("%s is a %s through %s", (credential, kind, via) => {
		const a = actorFromScope(bound(credential));
		expect(a).toMatchObject({ kind, via, personId: BASE.userId });
	});

	it("a console session is a person, with no surface claimed (a CLI device login is also bound as session)", () => {
		expect(actorFromScope(bound("session"))).toMatchObject({ kind: "person", via: null });
	});

	it("the agent mark makes a session or CLI login an agent for that person", () => {
		expect(actorFromScope(bound("session", { onBehalfOfAgent: true }))).toMatchObject({ kind: "agent", via: "cli", personId: BASE.userId });
		expect(actorFromScope(bound("cli_session", { onBehalfOfAgent: true }))).toMatchObject({ kind: "agent", via: "cli" });
	});

	it("a token is recorded as its minter's, with the token's id as the credential", () => {
		const a = actorFromScope(bound("service_token", { credentialRef: "tok-1" }), { client: "ci-deploy" });
		expect(a).toEqual({ kind: "token", personId: BASE.userId, via: "cli", client: "ci-deploy", credentialRef: "tok-1", requestId: null });
	});

	it("a scope with no credential bound is a person, surface unknown", () => {
		expect(actorFromScope(BASE)).toMatchObject({ kind: "person", via: null, client: null, credentialRef: null });
	});

	it("the system actor is always system, whatever the override claims", () => {
		const a = actorFromScope({ ...BASE, userId: SYSTEM_ACTOR_ID }, { kind: "person", client: "x" });
		expect(a).toMatchObject({ kind: "system", personId: SYSTEM_ACTOR_ID, via: "schedule", client: null });
	});

	it("the role kinds take their fixed ids", () => {
		expect(actorFromScope(BASE, { kind: "staff" }).personId).toBe(STAFF_ACTOR_ID);
		expect(actorFromScope(BASE, { kind: "system" }).personId).toBe(SYSTEM_ACTOR_ID);
	});

	it("bounds free text to the column and drops blanks", () => {
		const a = actorFromScope(BASE, { client: "x".repeat(500), requestId: "   " });
		expect(a.client).toHaveLength(EVENT_TEXT_MAX);
		expect(a.requestId).toBeNull();
	});

	it("an override names the agent client and the surface", () => {
		expect(actorFromScope(bound("agent_oauth"), { client: "Claude Code", requestId: "req-1" })).toMatchObject({
			kind: "agent",
			client: "Claude Code",
			requestId: "req-1",
		});
	});
});

describe("systemActor", () => {
	it("is Alethia on a schedule by default", () => {
		expect(systemActor()).toEqual({ kind: "system", personId: SYSTEM_ACTOR_ID, via: "schedule", client: null, credentialRef: null, requestId: null });
		expect(systemActor("runner", "r-1")).toMatchObject({ via: "runner", requestId: "r-1" });
	});
});

describe("actorOfRow", () => {
	const legacy = { actor_kind: null, via: null, client: null, credential_ref: null, request_id: null };

	it("a row from before the contract reads as its person, or as Alethia for the system actor", () => {
		expect(actorOfRow({ ...legacy, actor_id: BASE.userId }).kind).toBe("person");
		expect(actorOfRow({ ...legacy, actor_id: SYSTEM_ACTOR_ID }).kind).toBe("system");
		expect(actorOfRow({ ...legacy, actor_id: STAFF_ACTOR_ID }).kind).toBe("staff");
	});

	it("a row written under the contract reads its columns", () => {
		const a = actorOfRow({ actor_id: BASE.userId, actor_kind: "agent", via: "mcp", client: "Claude Code", credential_ref: "c", request_id: "r" });
		expect(a).toEqual({ kind: "agent", personId: BASE.userId, via: "mcp", client: "Claude Code", credentialRef: "c", requestId: "r" });
	});

	it("an unknown stored kind or surface falls back instead of failing the page", () => {
		expect(actorOfRow({ ...legacy, actor_id: BASE.userId, actor_kind: "robot", via: "fax" })).toMatchObject({ kind: "person", via: null });
	});
});
