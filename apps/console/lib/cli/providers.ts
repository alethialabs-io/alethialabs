// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { actorWithCredential } from "@/lib/authz/actor-credential";
import { type CliIdempotencyIdentity, claimCliIdempotency } from "@/lib/cli/idempotency";
import { isEnumMember } from "@/lib/coerce";
import { type CliTokenPayload, verifyCliToken } from "@/lib/cli/auth";
import { getActiveScope } from "@/lib/auth/scope";
import { getPdp } from "@/lib/authz";
import type { Action, Resource } from "@/lib/authz/registry";
import {
	assertMintingProfileStillMember,
	type CliCredential,
	ensureCliOrgAccess,
	withServiceTokenCeiling,
} from "@/lib/authz/guard";
import { type Actor, ForbiddenError } from "@/lib/authz/types";
import { CloudNotOfferedError } from "@/lib/cloud-providers/availability";
import type { CloudProvider } from "@/lib/cloud-providers/connections";
import { CONNECTABLE_CLOUDS } from "@/lib/cloud-providers/generated/catalog";
import { NextResponse } from "next/server";

/**
 * The clouds the CLI's `/api/cli/providers/[provider]/*` routes serve.
 *
 * This list — not the routes themselves — was why `alethia connector hetzner` did not exist. The
 * `/connect` route has always handled the token clouds (`case "digitalocean": case "hetzner":
 * case "civo":` → `conn.saveTokenCloudIdentity`), and `initIdentity` is provider-generic. But
 * `resolveCliProvider` rejected anything outside these four with a 400, so `/init`, `/connect`,
 * `/status`, `/verify` and `/disconnect` all refused hetzner while the code below them was ready.
 *
 * Hetzner matters disproportionately here: it is the cheapest cloud to demo on and its connector is
 * the simplest in the tree — paste a token, no Cloud Shell, no cloud CLI, no Terraform module. It was
 * the one cloud you had to leave the terminal for.
 *
 * The real authority on what a token cloud is remains `TOKEN_CLOUDS` in
 * lib/cloud-providers/connections.ts; this list only says which the CLI surface exposes.
 *
 * It is the catalog's full list, and it is a parser, not an offer. `/status`, `/verify` and
 * `/disconnect` have to keep answering for an account on a cloud this deployment no longer offers,
 * so the segment is accepted for every cloud. What may be newly connected is decided where a
 * connection is written: `initIdentity` and the `save*` functions refuse a cloud that is not
 * offered, and {@link errorResponse} answers that refusal with a 400.
 */
const PROVIDERS: readonly CloudProvider[] = CONNECTABLE_CLOUDS;

/** True when the `[provider]` route segment names a cloud in the catalog, offered or not. */
export function isCloudProvider(value: string): value is CloudProvider {
	return isEnumMember(value, PROVIDERS);
}

type Resolved =
	| {
			userId: string;
			scope: Actor;
			provider: CloudProvider;
			errorResponse: null;
	  }
	| { userId: null; scope: null; provider: null; errorResponse: Response };

/** 403, in the one shape `authorizeCli` answers with. */
function forbidden(): Response {
	return new Response(JSON.stringify({ error: "Forbidden" }), { status: 403 });
}

/**
 * What a verified CLI payload IS — the closed {@link CliCredential} union, with the org pin carried
 * by the one arm that has one.
 *
 * The pin and the kind are the same fact, so they are one value: `pinnedOrg` is reachable only
 * inside the `service_token` arm, and the `session` arm has no org to read. A route can no longer
 * hold a pin it has not established the kind of, or a kind it derived from a pin it then re-reads.
 *
 * WHY A SHAPE AND NOT `typeof payload.service_token_org_id === "string"` AT EACH BRANCH (#4468).
 * `service_token_org_id` is a VALUE; the credential kind is a TYPE, and inferring one from the
 * other spends the closed union that {@link CliCredential} exists to be. `guard.ts` gave the
 * pattern up in #4298 and says why on {@link CliCredential}: a ternary's else-arm is the WIDE one,
 * so a third credential kind silently inherits "this is a human" at every site at once.
 * `app/api/jobs/route.ts` branched on it THREE times by itself — which org to scope to, which
 * membership question to ask, which personal-runner arm to admit — on the route that provisions
 * and tears down real cloud infrastructure; this file branched on it once more, on the routes that
 * create and reset cloud identities.
 *
 * IT IS A MAPPING OVER {@link CliCredential}, NOT TWO HAND-LISTED MEMBERS, and that is what makes
 * the paragraph above enforceable rather than merely intended: adding a third kind to the union
 * adds a third member HERE, which is what the `switch`es over it then have to answer for. A
 * hand-listed pair would have gone on compiling, and every site would have gone on meaning
 * "human" — the same silence in a new place.
 */
export type CliCaller = {
	[C in CliCredential]: {
		readonly credential: C;
		// A token's pin is a `string`; a session has none. Written as a conditional over `C` rather
		// than as `string | null` on both arms, so `caller.pinnedOrg` is only an org where an org
		// exists — the session arm cannot be read for one, and the token arm cannot be missing one.
		readonly pinnedOrg: C extends "service_token" ? string : null;
	};
}[CliCredential];

/**
 * Derives {@link CliCaller} from a verified payload, ONCE. `null` means the payload is malformed
 * and the caller must refuse it.
 *
 * THE THREE ANSWERS, AND WHY THE THIRD EXISTS. Absent key ⇒ `session`: that is every JWT the
 * device-login flow signs, and it is the only shape a session ever has. A non-blank string ⇒
 * `service_token` pinned to it: that is what `verifyCliToken` writes from
 * `cli_service_tokens.organization_id`, which is `uuid().notNull()`. Anything else — a blank or
 * whitespace-only string, or a non-string that the `service_token_org_id?: string` declaration
 * permits at runtime but not at compile time — is a token that claims a pin it does not have, and
 * is REFUSED rather than read as either kind.
 *
 * That third answer is the whole point of the function, because the two files this replaced
 * disagreed about it and a reader could not tell which defence was the real one: `providers.ts`
 * turned `""` into `undefined` (⇒ a human, the wide arm), `app/api/jobs/route.ts` kept it as `""`
 * (⇒ a pin that is not one). On the jobs route the second was the more expensive: `"" ?? header`
 * does not fall back, because `??` catches only null and undefined, so the header became `""`,
 * `getActiveScope(userId, "" || undefined)` resolved the MINTER'S DEFAULT ORG, both membership
 * branches were skipped, and the personal-runner arm took the session side — the pin, the org
 * check and the executor bound all wrong at once, from one falsy string.
 *
 * Neither reading is safe to keep, so neither is kept: a credential that cannot say which org it
 * is for is not a credential. It is unreachable through today's schema — the column is `NOT NULL`
 * — and that is exactly why it must fail closed rather than be assumed away: what makes it
 * unreachable is a constraint two files away, not anything this function can see.
 */
export function credentialOf(payload: CliTokenPayload | null | undefined): CliCaller | null {
	// No payload at all is refused rather than defaulted to `session`. Both callers have already
	// established one by the time they ask, so this changes no reachable behaviour — it declines
	// to write down "absent ⇒ human", which is the wide-else shape this function exists to delete.
	if (!payload) return null;
	// `unknown`, not the declared `string | undefined`, so the `typeof` below is a real runtime
	// narrowing rather than a branch TypeScript has already decided cannot be taken. The payload
	// is JSON we signed, but `CliTokenPayload` extends `jose.JWTPayload`, whose index signature
	// means the declaration is a claim about the writer and not a check on the reader.
	const pin: unknown = payload.service_token_org_id;
	if (pin === undefined) return { credential: "session", pinnedOrg: null };
	if (typeof pin !== "string" || pin.trim() === "") return null;
	return { credential: "service_token", pinnedOrg: pin };
}

/**
 * Verifies the CLI bearer token and validates the `[provider]` route segment.
 * Returns the user id, the actor's org-scope (cloud connections are org-scoped),
 * and the typed provider, or a ready-to-return error response.
 *
 * `scope` is a full `Actor`, not the narrower `ConnScope`, because it is now also the
 * subject of the permission decision — see `enforceProviderPermission`. It stays
 * assignable to `ConnScope`, so the `conn.*` call sites are unchanged.
 */
export async function resolveCliProvider(
	req: Request,
	params: Promise<{ provider: string }>,
): Promise<Resolved> {
	const { payload, error } = await verifyCliToken(req);
	if (error) {
		return { userId: null, scope: null, provider: null, errorResponse: error };
	}

	const userId = payload?.sub;
	if (!userId) {
		return {
			userId: null,
			scope: null,
			provider: null,
			errorResponse: NextResponse.json(
				{ error: "Invalid token payload" },
				{ status: 401 },
			),
		};
	}

	const { provider } = await params;
	if (!isCloudProvider(provider)) {
		return {
			userId: null,
			scope: null,
			provider: null,
			errorResponse: NextResponse.json(
				{ error: `Unsupported provider: ${provider}` },
				{ status: 400 },
			),
		};
	}

	// ── WHICH ORG THIS CALL IS SCOPED TO ──
	//
	// These five routes are the only `/api/cli/*` surface that RESOLVES ITS OWN ORG SCOPE without
	// going through `authorizeCli`, so the header handling that guard owns has to be mirrored here
	// rather than inherited. Getting this wrong is not a 500: it is the right answer computed about
	// the wrong tenant.
	//
	// "Resolves its own scope" is the load-bearing half of that sentence, not "does not go through
	// `authorizeCli`". Three more routes bypass the guard — `api/cli/repositories/{github,gitlab,
	// bitbucket}/route.ts` each call `verifyCliToken` directly and then read `X-Provider-Token` —
	// and they are correctly exempt because they resolve NO scope at all: they list what the
	// caller's git account can see, which is not an org-scoped question, so there is nothing here
	// for them to mirror. Stated because the shorter claim reads as a complete enumeration, and an
	// auditor asking "which routes must mirror this membership check" would close the surface three
	// routes early.
	//
	// A SERVICE TOKEN SCOPES TO ITS OWN ORG, not the creator's default one, and it WINS.
	// `getActiveScope(userId)` with no org resolves whichever org that PERSON last had active —
	// which for a machine credential is somebody else's session state, and is not the org the token
	// was issued for. A CONFLICTING header is refused with a 403 rather than ignored, and
	// `verifyCliToken` already does that at the chokepoint (lib/cli/auth.ts), so by the time we are
	// here a service token's header either matched or never arrived. Re-deriving that refusal a
	// second time would be a second thing to keep in step, not a second layer of safety.
	//
	// The KIND is derived once, by `credentialOf`, and switched on — not re-inferred from the pin's
	// truthiness at each branch. See {@link CliCaller}; `null` is a payload that claims a pin it
	// does not have, and there is no arm to put it in.
	const caller = credentialOf(payload);
	if (!caller) {
		return {
			userId: null,
			scope: null,
			provider: null,
			errorResponse: NextResponse.json(
				{ error: "Invalid token payload" },
				{ status: 401 },
			),
		};
	}

	switch (caller.credential) {
		case "service_token": {
			// THE MINTING PROFILE'S MEMBERSHIP IS RE-CHECKED ON EVERY REQUEST, and until #4041 it was
			// not — this branch resolved the pinned scope and returned. `authorizeCli` has always done
			// the re-check (guard.ts, the `service_token_org_id` branch) and says why: a token acts as
			// the profile that created it, so it must stop working the moment that profile stops being
			// a member. These five provider routes deliberately bypass `authorizeCli`, so they
			// inherited none of it — and they are the routes that CREATE AND RESET CLOUD IDENTITIES.
			//
			// The case is offboarding, which is the one a service token most needs to get right: a
			// token is dropped into CI, its author leaves, nobody revokes it because revoking tokens is
			// not part of removing a person. Reachable with NO header at all, from every scripted
			// `connector` call in existence.
			//
			// THE ACTOR PASSED IN IS THE DEFAULT SCOPE, NOT THE PINNED ONE, and that is the whole
			// correctness of it — the same reasoning the header branch below states at length.
			// `ensureCliOrgAccess` opens with `if (actor.orgId === orgId) return null`, a fast path
			// sound only when `actor` was resolved from something the caller did not supply. Hand it a
			// scope resolved FROM `caller.pinnedOrg` and it compares the pin to itself, returns null,
			// and the membership query never runs: the check would trust exactly the input it exists to verify.
			//
			// That fast path cannot mask an offboarded caller here. `getActiveScope(userId)` with no
			// org resolves the caller's earliest REMAINING ACTIVE membership, else their personal org
			// (ee/src/scope.ts, case 3) — never an org they have been removed from or are suspended in.
			// So a departed or suspended member's default can never equal the pin, the query always runs
			// for them, and it counts only an active row, so the answer is a 403. An active member whose
			// default happens to BE the pin takes the fast path, which is the correct answer by a
			// cheaper route.
			//
			// Absence is not error: `resolveActiveScope` lets a failed lookup propagate rather than
			// reporting it as a missing membership, so a database blip surfaces as a 500 and never as
			// a silent refusal or a silent fallback.
			const defaultScope = await getActiveScope(userId);
			// `assertMintingProfileStillMember`, not `ensureCliOrgAccess`, since #4298 split them. The
			// question here is the one the paragraph above describes — is the MINTER still a member — and
			// the credential-aware guard's token arm is now equality alone, which would refuse every
			// token whose minter's default org is not the pin, i.e. the normal case.
			const denied = await assertMintingProfileStillMember(defaultScope, caller.pinnedOrg);
			if (denied) {
				return { userId: null, scope: null, provider: null, errorResponse: denied };
			}
			// THE SCOPE MUST LAND ON THE PIN, or nothing is served. `getActiveScope` treats its org
			// argument as a preference and falls back to another org on a miss, so its answer is checked,
			// never trusted (#5484): a minter suspended in the pinned org resolves to one of their OTHER
			// orgs, and `enforceProviderPermission` would then authorize in that org, where they hold
			// full rights. The token was issued for the pin and for nothing else.
			const pinnedScope = await getActiveScope(userId, caller.pinnedOrg);
			if (pinnedScope.orgId !== caller.pinnedOrg) {
				return { userId: null, scope: null, provider: null, errorResponse: forbidden() };
			}
			// The token's scopes and project list ride on the actor, through the guard's own builder, so
			// `enforceProviderPermission` and every action below are held to them exactly as a route
			// behind `authorizeCli` is. A payload whose limit cannot be read is refused.
			const limited = payload
				? withServiceTokenCeiling(actorWithCredential(pinnedScope, "service_token"), payload)
				: null;
			if (!limited) {
				return { userId: null, scope: null, provider: null, errorResponse: forbidden() };
			}
			const resolved: Resolved = { userId, scope: limited, provider, errorResponse: null };
			// WHICH token, for its idempotency keys: a token is its own caller, not its minter. The
			// verifier always sets it beside the pin (lib/cli/auth.ts); without one there is no caller
			// to hold a key for, and the request is served as one without a key.
			const serviceTokenId = payload?.service_token_id;
			if (typeof serviceTokenId !== "string" || !serviceTokenId) return resolved;
			return withIdempotencyClaim(
				resolved,
				{ orgId: limited.orgId, userId, credential: "service_token", serviceTokenId },
			);
		}
		case "session": {
			// An interactive session picks its org with `X-Alethia-Org` — the CLI's `--org` flag. It is safe
			// only because a human's MEMBERSHIPS bound it, so it is honoured strictly after that check and
			// refused with a 403 otherwise. The check is the guard's own exported `ensureCliOrgAccess` and
			// NOT a second copy of the membership query on purpose: a copy would have to be corrected twice,
			// and #3863 is currently correcting exactly that predicate.
			const headerOrg = req.headers.get("X-Alethia-Org")?.trim() || undefined;
			// THE DEFAULT SCOPE IS RESOLVED FIRST AND THAT SECOND RESOLUTION BELOW IS NOT REDUNDANT.
			//
			// It looks like one: with a header we resolve a scope here and again three lines down, and the
			// obvious tightening is to resolve once WITH the header and hand that to `ensureCliOrgAccess`.
			// That would be a hole. Its first line is `if (actor.orgId === orgId) return null` — a fast path
			// that is sound only because `actor` is the caller's DEFAULT scope, resolved from a value they
			// did not supply. Pass it a scope resolved FROM the header and the check compares the header to
			// itself, returns null, and the membership query never runs: the guard would trust exactly the
			// input it exists to verify. That is the shape of #3863, one rung lower.
			//
			// Calling the membership query directly instead would skip the extra resolution honestly, but it puts a
			// second copy of the membership predicate in the tree while #3863 is correcting the first.
			const defaultScope = actorWithCredential(await getActiveScope(userId), "session");
			if (!headerOrg) {
				return withIdempotencyClaim(
					{ userId, scope: defaultScope, provider, errorResponse: null },
					{ orgId: defaultScope.orgId, userId, credential: "session" },
				);
			}
			// A human, so the session arm — `actor.orgId === orgId`, else an ACTIVE membership plus the
			// named permission in that org (#5479). What #4298 changed is where the kind comes from. It is
			// `caller.credential` and not the literal `"session"` so the value the guard switches on is
			// the one this arm was ENTERED on: a literal here would keep saying "human" if the arm
			// above it ever stopped being the only other one.
			// `org:view` is the gate — may this human act in the named org at all. The provider
			// permission itself is `enforceProviderPermission`'s, on the scope returned below.
			const denied = await ensureCliOrgAccess(defaultScope, caller.credential, headerOrg, "view", {
				type: "org",
			});
			if (denied) {
				return { userId: null, scope: null, provider: null, errorResponse: denied };
			}
			// The same landing check as the token arm: the header names this request's org, so a
			// resolution that fell back to any other org is refused, not served.
			const headerScope = await getActiveScope(userId, headerOrg);
			if (headerScope.orgId !== headerOrg) {
				return { userId: null, scope: null, provider: null, errorResponse: forbidden() };
			}
			return withIdempotencyClaim(
				{ userId, scope: actorWithCredential(headerScope, "session"), provider, errorResponse: null },
				{ orgId: headerScope.orgId, userId, credential: "session" },
			);
		}
	}
}

/**
 * Takes the request's idempotency claim for a resolved caller (lib/cli/idempotency.ts). These routes
 * resolve their own caller instead of going through `authorizeCli`, which takes it there, so it is
 * taken here, before the route acts. A key already held becomes the route's answer.
 */
async function withIdempotencyClaim(
	resolved: Resolved,
	identity: CliIdempotencyIdentity,
): Promise<Resolved> {
	const held = await claimCliIdempotency(identity);
	return held ? { userId: null, scope: null, provider: null, errorResponse: held } : resolved;
}

/**
 * Enforces `action` on `resource` for the actor `resolveCliProvider` already resolved.
 *
 * WHY NOT `authorizeUserId`, which these routes used to call: it resolves the DEFAULT scope
 * (`getActiveScope(userId)`, no org). That was harmless while the provider routes had no way to
 * name another org — the decision and the write were about the same tenant by construction. Once
 * `--org` moves the write, a decision taken in the default org is a decision about the WRONG one:
 * `PostgresRbacPDP` filters grants by `g.org_id = actor.orgId`, so an owner of org A who is only a
 * viewer in org B would pass `manage_identities` on the strength of A and then write into B.
 *
 * Passing the resolved actor makes the subject of the decision and the target of the write the same
 * object, so they cannot drift apart again.
 */
export async function enforceProviderPermission(
	actor: Actor,
	action: Action,
	resource: { type: Resource; id?: string },
): Promise<Response | null> {
	try {
		await getPdp().enforce(actor, action, { type: resource.type, id: resource.id });
	} catch (e) {
		if (e instanceof ForbiddenError) return forbidden();
		throw e;
	}
	return null;
}

/**
 * Maps a thrown error to a JSON error response with the given status. The refusal of a cloud this
 * deployment does not offer is always a 400, whatever status the route passes for its other
 * failures: the request named something the server will not do, and retrying cannot change that.
 */
export function errorResponse(err: unknown, status = 400): NextResponse {
	const message = err instanceof Error ? err.message : "Internal Server Error";
	return NextResponse.json(
		{ error: message },
		{ status: err instanceof CloudNotOfferedError ? 400 : status },
	);
}
