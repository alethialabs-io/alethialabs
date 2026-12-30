// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { and, eq } from "drizzle-orm";
import { getOwnerScope } from "@/lib/auth/owner";
import { EditionMisconfiguredError } from "@/lib/auth/errors";
import { getActiveScope, tenancyMode } from "@/lib/auth/scope";
import { cliOrgSignInPolicyRefusal, enforceOrgEntry } from "@/lib/auth/step-up";
import { getPdp } from "@/lib/authz";
import { enforceDecision } from "@/lib/authz/activity";
import { getInjectedActor } from "@/lib/authz/actor-context";
import { actorWithCredential } from "@/lib/authz/actor-credential";
import { urlScopedOrgId } from "@/lib/authz/org-scope";
import type { Action, Resource } from "@/lib/authz/registry";
import { ceilingDecision, ceilingFrom, isReadOnlyAction } from "@/lib/authz/scope-ceiling";
import {
	type Actor,
	type ActorCredential,
	ForbiddenError,
	type ResolvedScope,
	type ResourceRef,
} from "@/lib/authz/types";
import { type CliTokenPayload, verifyCliToken } from "@/lib/cli/auth";
import { claimCliIdempotency } from "@/lib/cli/idempotency";
import { getServiceDb } from "@/lib/db";
import { member } from "@/lib/db/schema";

/**
 * Resolves the verified caller into an Actor (identity → active tenancy scope).
 * Use for list views, which then call getPdp().listAccessible(...) for the id-set.
 *
 * An actor bound via runWithActor() (the MCP server's token path) takes precedence
 * over the session — already PDP-scoped, so no re-resolution is needed.
 */
export async function currentActor(): Promise<Actor> {
	const injected = getInjectedActor();
	if (injected) return injected;
	const { userId, sessionId, activeOrgId } = await getOwnerScope();
	// THE ADDRESS DECIDES THE TENANT (#4133). `active_organization_id` is a per-session default and
	// was the only input here, so a session pointing at A while the URL named B rendered A's data
	// under B's slug — silently, because nothing compared the two. Where the address names an org,
	// that is the scope; the session is the fallback only where it names none (`/dashboard`,
	// `/cli/login`, `/api/**`, the MCP token path). See `lib/authz/org-scope.ts` for why the URL
	// wins rather than the mismatch throwing.
	const urlOrgId = await urlScopedOrgId(userId);
	// Every actor this function builds is a person's: a cookie session (an injected actor returned
	// above already carries its own credential).
	//
	// Every actor it returns has passed the organization's sign-in policy for this session
	// (lib/auth/step-up.ts): a step-up sends a page or an action to the step-up screen and answers an
	// API route with a 403. The personal scope is never gated.
	if (urlOrgId === null) {
		const actor = actorWithCredential(await getActiveScope(userId, activeOrgId), "session");
		await enforceOrgEntry({ userId, sessionId, organizationId: actor.orgId });
		return actor;
	}

	// WHAT COUNTS AS THE RESOLVER AGREEING. `getActiveScope` treats its org argument as a
	// PREFERENCE and substitutes on a miss — deliberately, so a stale session cannot lock anyone
	// out — so the answer has to be checked rather than trusted. But the check is THREE-WAY here,
	// not the two-way `resolveNamedOrgScope` applies to a CLI `--org` header, and the third arm is
	// the difference between this working and the open-core build serving nothing at all:
	const actor = actorWithCredential(await getActiveScope(userId, urlOrgId), "session");

	// 1. It landed on the org the address named. The multi-tenant answer.
	if (actor.orgId === urlOrgId) {
		await enforceOrgEntry({ userId, sessionId, organizationId: actor.orgId });
		return actor;
	}

	// 2. It collapsed to the PERSONAL scope — which is what a single-tenant edition means, not a
	//    substitution. `lib/auth/scope.ts` ignores its org argument entirely when `getEnterprise()`
	//    is null and always answers `orgId === userId`, while community still provisions real
	//    organizations with real slugs and real `member` rows (`lib/auth/onboarding.ts`
	//    provisionPrimaryOrg). So in community EVERY org slug resolves here, and refusing this arm
	//    would 500 every `/{org}/…` page in the AGPL build. The membership join in
	//    `org-scope.ts` has already proved the caller belongs to the named org; community simply
	//    has one tenant to put them in.
	//
	//    ⚠ THIS ARM IS ONLY IN `currentActor()`. `resolveNamedOrgScope` below is still strictly
	//    two-way, so in community it returns null for every real org id — which is why the CLI's
	//    `X-Alethia-Org` path and `authorizeInOrg` refuse there. That is not a regression (both
	//    behaved the same before this change) and `requireHostedBilling` bounds the billing case,
	//    but it is an inconsistency, not a symmetry, and saying otherwise would be a comment
	//    asserting a property the code does not have.
	//
	//    ⚠ ONLY IN THE SINGLE-TENANT EDITION BY CONFIGURATION (#6149, F049, ADR 0005 Q5). With an
	//    enterprise resolver registered, a collapse to the personal scope is the resolver disagreeing
	//    with an address whose membership was just proved — the shape the 2026-10-19 sandbox hit,
	//    where every server action answered for the personal workspace while the page rendered the
	//    org — and it falls through to the substitution refusal below. With the edition UNSET and
	//    no enterprise package found, a real AGPL checkout and a resolution failure look identical,
	//    so it is refused and named rather than served.
	if (actor.orgId === userId) {
		const mode = tenancyMode();
		if (mode === "single-tenant") return actor;
		if (mode === "unconfigured") throw new EditionMisconfiguredError();
	}

	// 3. A DIFFERENT named org. That is the substitution, and following it would answer a request
	//    addressed to B from some third org's scope — #3863, on the CLI's `--org` header, reaching
	//    the console by a second route.
	//
	//    A ForbiddenError, not a bare Error, on two counts: API and CLI routes classify on that
	//    type to answer 403, and `[org]/layout.tsx` bounces to sign-in only on an
	//    `UnauthorizedError` (`classifyOrgScopeFailure`, `lib/auth/org-scope-failure.ts`, matches
	//    by class) — which this is not: `ForbiddenError` does not extend it. The session is fine;
	//    the address is not the caller's to ask for.
	//
	//    ⚠ It does NOT become a 404 on a page render. `[org]/layout.tsx`'s try/catch wraps only
	//    `resolveOrgScope`, which never calls this; a throw from a page's own reader escapes to
	//    `app/error.tsx`. Reaching this at all means the layout's own membership check has already
	//    passed and the RESOLVER then disagreed, which is a genuine internal inconsistency and not
	//    a stale link — so a 500 is arguably the honest answer. Stated because the alternative is a
	//    comment claiming a landing the tree does not provide.
	throw new ForbiddenError(
		"view",
		{ type: "org", id: urlOrgId },
		"the scope resolver landed on a different organization; the request was NOT served from it",
	);
}

/**
 * The single authorization entry point for server actions / routes: resolve the
 * actor and enforce `action` on `resource` (throws ForbiddenError → 403 on deny).
 * Returns the actor so the caller can scope its query (actor.userId for
 * withOwnerScope). Replaces ad-hoc `.eq(user_id)` ownership checks.
 */
export async function authorize(
	action: Action,
	resource: { type: Resource; id?: string },
): Promise<Actor> {
	const actor = await currentActor();
	const ref: ResourceRef = { type: resource.type, id: resource.id };
	await getPdp().enforce(actor, action, ref);
	return actor;
}

/**
 * Like {@link authorize}, but enforces the permission *without* recording an
 * activity-log entry or emitting an action event (it uses `can()` instead of
 * `enforce()`). For setup / no-op steps that gate on a manage permission but are
 * not themselves user-meaningful events — e.g. seeding a pending cloud identity
 * just to open the connect sheet, which should never show up in the activity feed.
 */
export async function authorizeQuiet(
	action: Action,
	resource: { type: Resource; id?: string },
): Promise<Actor> {
	const actor = await currentActor();
	const ref: ResourceRef = { type: resource.type, id: resource.id };
	const decision = await getPdp().can(actor, action, ref);
	if (!decision.allowed) throw new ForbiddenError(action, ref, decision.reason);
	return actor;
}

/**
 * A READ's permission check: quiet when ALLOWED, on the record when DENIED.
 *
 * A read a page refetches on every live hint (#6127's billing-admin reads, the project-usage reads)
 * must not write an activity row per allowed refetch — that is {@link authorizeQuiet}'s half. But a
 * DENIED attempt is exactly what the activity log and an org's alert rules exist for, and
 * {@link authorizeQuiet} drops it too. So this asks `can()` and, only on a deny, hands the decision
 * to `enforceDecision` (lib/authz/activity.ts) — the same path `enforce()` takes, which records the
 * denial, emits it as an action event, and throws `ForbiddenError`. Who is let in is decided by the
 * same `can()` either way.
 */
export async function authorizeRead(
	action: Action,
	resource: { type: Resource; id?: string },
): Promise<Actor> {
	return authorizeDeferred(action, resource);
}

/**
 * A WRITE's permission check whose allow is recorded by the caller, AFTER the write succeeded.
 *
 * The same decision as {@link authorizeRead} — a denial is recorded, emitted and thrown here — but
 * the allow is left to the caller, who records it with `recordAllowed` (lib/authz/activity.ts) once
 * the thing has actually happened. `authorize()` records the allow BEFORE the operation, which says
 * "updated billing" for an add-card form that was opened and closed (#6733), records a project
 * creation before the project has an id or a name, and keeps a deletion row for a delete that was
 * then refused (#6735). A caller that forgets to record writes NO row, so use this only where the
 * record call sits beside the write.
 */
export async function authorizeDeferred(
	action: Action,
	resource: { type: Resource; id?: string },
): Promise<Actor> {
	const actor = await currentActor();
	const ref: ResourceRef = { type: resource.type, id: resource.id };
	const decision = await getPdp().can(actor, action, ref);
	if (!decision.allowed) {
		// `enforceDecision` records the denial, emits it, and throws. The explicit throw keeps this
		// fail-closed if that function ever stops throwing.
		enforceDecision(actor, action, ref, decision);
		throw new ForbiddenError(action, ref, decision.reason);
	}
	return actor;
}

/** 403, in the shape every CLI refusal here answers with. */
function forbidden(): Response {
	return new Response(JSON.stringify({ error: "Forbidden" }), { status: 403 });
}

/**
 * 403 for a request the credential's scope ceiling refused (RFC 6750 §3.1 `insufficient_scope`).
 * The body names the reason the ceiling gave (`insufficient_scope` or `project_not_permitted`), so
 * a pipeline can tell "this token cannot do that" from "this person cannot".
 */
export function insufficientScope(reason: string | undefined): Response {
	return new Response(
		JSON.stringify({
			error: "insufficient_scope",
			reason: reason ?? "insufficient_scope",
			message: "This token's scopes or project list do not cover this request.",
		}),
		{
			status: 403,
			headers: {
				"content-type": "application/json",
				"WWW-Authenticate": 'Bearer error="insufficient_scope"',
			},
		},
	);
}

/**
 * `actor` with the scope ceiling a service-token payload carries, or `null` when the payload's
 * scopes or project list cannot be read — absent, empty, or holding an unknown scope. A `null` is a
 * refusal: a service token is never served without its limit. The token's id rides along as
 * `credentialRef`, which the approval engine binds approvals to (lib/approvals).
 *
 * The builders that turn a service token into an actor call this: {@link authorizeCli} and
 * `resolveCliProvider` (lib/cli/providers.ts).
 */
export function withServiceTokenCeiling(actor: Actor, payload: CliTokenPayload): Actor | null {
	const ceiling = ceilingFrom(payload.service_token_scopes, payload.service_token_project_ids);
	if (!ceiling) return null;
	return payload.service_token_id
		? { ...actor, ceiling, credentialRef: payload.service_token_id }
		: { ...actor, ceiling };
}

/**
 * 403 for an actor whose organization is read-only because its plan lapsed, with a code a script can
 * branch on: renewing the plan is the fix, not a grant. Still a 403, so a CLI that reads only the
 * status classes it as before.
 */
function readOnlyRefusal(): Response {
	return new Response(
		JSON.stringify({
			error: "This organization is read-only because its plan lapsed. Renew the plan to make changes.",
			code: "read_only",
		}),
		{ status: 403, headers: { "content-type": "application/json" } },
	);
}

/**
 * The response for a refused CLI decision: {@link readOnlyRefusal} for a read-only organization,
 * {@link insufficientScope} when the actor's ceiling is what refused it, else the plain 403.
 */
async function cliRefusal(actor: Actor, action: Action, ref: ResourceRef): Promise<Response> {
	if (actor.readOnly && !isReadOnlyAction(action, ref.type)) return readOnlyRefusal();
	if (!actor.ceiling) return forbidden();
	const limit = await ceilingDecision(actor, action, ref);
	return limit.allowed ? forbidden() : insufficientScope(limit.reason);
}

/**
 * Resolves `userId`'s scope for an org THE REQUEST NAMED — a CLI `--org` header, a service token's
 * org pin, or the console URL's `{org}` segment (#4133) — and returns null when resolution landed
 * on any other org.
 *
 * The scope resolver treats its org argument as a PREFERENCE: it also serves the console session,
 * whose stored `activeOrganizationId` can name an org the user has since left, and locking somebody
 * out of the console over stale session state would be the wrong trade — so on a miss it falls back
 * to an org they do belong to. A header is not a preference. It is an assertion about this one
 * request, and following the fallback there answers the request from a scope the caller never named.
 *
 * That is #3863: a personal org's id IS the user's id, so `X-Alethia-Org: <own user id>` passed
 * `isOrgMember` (since replaced by {@link isActiveOrgMember}), found no `member` row, and came back scoped to a TEAM org — on a path
 * `jobs cancel --latest` also walks. ee/src/scope.ts now resolves the personal org explicitly, and
 * this refuses whatever else the resolver may substitute rather than serving it.
 *
 * `null` means exactly "resolution did not land on the org you named". A lookup that FAILS is never
 * reported that way: getActiveScope's rejection propagates, so a database outage surfaces as an
 * error, not as a denial and not as a different tenant's rows.
 *
 * The console URL joined this list in #4133. It belongs here for the same reason the CLI header
 * does and the SESSION does not: `/{org}/…` is what the user is looking at while they act, so it
 * is an assertion about this request. `active_organization_id` is a preference that survives
 * between them, and reading tenancy from it is how a stale one served another org's rows under
 * this org's address.
 */
async function resolveNamedOrgScope(
	userId: string,
	orgId: string,
	credential: CliCredential,
): Promise<Actor | null> {
	const scope = await getActiveScope(userId, orgId);
	return scope.orgId === orgId ? actorWithCredential(scope, credential) : null;
}

/**
 * Like {@link authorize}, but for an org the CALLER NAMED rather than the one the request is
 * addressed to — and it enforces the permission in THAT org, not in the ambient scope.
 *
 * Exactly one flow needs this, and it is the flow #4133 broke: creating an organization opens a
 * sheet on the CURRENT org's page (`components/org-switcher.tsx` renders `CreateOrgSheet` inside
 * the shell), calls `setActiveOrganization(new)`, and then finishes the subscription against the
 * NEW org from that same page. While the tenant came from the session that worked, because the
 * write had already landed. Now the tenant comes from the address — which still names the old org,
 * correctly, because that is the page the user is on — so `actor.orgId !== input.orgId` and the
 * flow would refuse itself.
 *
 * The old guard was `authorize(verb)` in the ambient scope plus `actor.orgId === input.orgId`. That
 * is not weaker in intent, only in expression: it asked for the verb wherever the session happened
 * to be pointing and then checked that this was the org meant. Naming the org makes the same
 * question order-independent, and `resolveNamedOrgScope` refuses a substituted org rather than
 * enforcing the verb somewhere the caller never named (#3863).
 */
export async function authorizeInOrg(
	action: Action,
	resource: { type: Resource; id?: string },
	orgId: string,
): Promise<Actor> {
	const { userId, sessionId } = await getOwnerScope();
	const actor = await resolveNamedOrgScope(userId, orgId, "session");
	if (!actor) {
		throw new ForbiddenError(
			action,
			{ type: resource.type, id: resource.id },
			`not scoped to organization ${orgId}`,
		);
	}
	await enforceOrgEntry({ userId, sessionId, organizationId: orgId });
	await getPdp().enforce(actor, action, {
		type: resource.type,
		id: resource.id,
	});
	return actor;
}

/**
 * The actor a chat turn runs and bills as, for the org the REQUEST named (ADR 0003 §6.1). `null`
 * means refused: the route answers 403 `org-forbidden` before it takes a claim or a hold.
 *
 * `orgId` is the org the turn is addressed to — the body's `orgId` for a thread's first turn (the
 * page's `currentActor().orgId`, so the user id in community), the thread's pinned
 * `billing_org_id` for every later one. The route chooses between them; this only resolves.
 *
 * 1. `orgId === userId` is the personal org. Both editions' resolvers land there for it
 *    (`lib/auth/scope.ts` always answers the personal org; `ee/src/scope.ts` resolves a named
 *    personal org as itself), so it goes through the same two-way check below rather than being
 *    constructed here — which keeps the entitlements `getActiveScope` attaches.
 * 2. Any other org: {@link resolveNamedOrgScope}, STRICTLY two-way. The enterprise resolver lands on
 *    a named org only for an ACTIVE member; a suspended or departed member is substituted (another
 *    org, else their personal org), and a substitution is a refusal here. There is deliberately no
 *    third arm like {@link currentActor}'s "collapsed to personal" one: that arm would bill a
 *    suspended member's turn to their personal org, silently. In community the cost is that a real
 *    team org id is refused — the client names the user id there, so nothing correct is lost.
 * 3. No `orgId`: refused. There is no session fallback (neither `getOwnerScope` nor an injected
 *    actor is read): the session's org is a preference, and billing a turn to it is ADR 0003 case 3.
 *
 * Then `view` on the org, asked with `can()`: a chat turn is not an activity-log event, so nothing
 * is recorded, allow or deny (the {@link authorizeQuiet} shape). A failed lookup or PDP error
 * propagates — it is never reported as `null`, so an outage is a 500, not a refusal.
 */
export async function resolveTurnActor(
	userId: string,
	orgId: string | undefined,
): Promise<Actor | null> {
	if (!orgId) return null;
	// A chat turn is a person's (the route authenticated a session).
	const actor = await resolveNamedOrgScope(userId, orgId, "session");
	if (!actor) return null;
	const decision = await getPdp().can(actor, "view", { type: "org" });
	return decision.allowed ? actor : null;
}

/**
 * Tenancy guard for CLI routes whose path carries an `[id]` org segment: may THIS CREDENTIAL act in
 * the organization the path names? Returns a 403 Response to return on denial, or null when
 * permitted.
 *
 * WHY IT TAKES THE CREDENTIAL AND NOT A `userId` (#4298). It used to be
 * `(actor, userId, orgId)` and fall through to `isOrgMember(userId, orgId)`. For a session that is
 * right: a human may act in any org they belong to, and `X-Alethia-Org` is how they choose. For a
 * SERVICE TOKEN it is the defect — `userId` is the MINTING profile, so a token pinned to org T
 * reached every org its minter happened to belong to, and
 * `GET/POST/DELETE /api/cli/orgs/U/members` succeeded against an org the pin excludes. Nothing on
 * the `Actor` tells the two apart, which is what {@link CliCredential} exists for.
 *
 * A token's arm is equality alone: its org was fixed at mint time, and `authorizeCli` has already
 * resolved `actor` FROM that pin and re-checked the minting profile's membership. There is nothing
 * left for a membership query to add here, and everything for it to give away.
 *
 * THIS IS NOT THE FUNCTION FOR "IS THE MINTER STILL A MEMBER" — see
 * {@link assertMintingProfileStillMember}. The two questions were one function until #4298 and the
 * merge was the bug underneath the bug: this one is handed an actor resolved from the pin, so its
 * equality fast path is sound; that one is handed the caller's DEFAULT scope precisely so the fast
 * path cannot fire, because the input under test is the pin itself.
 *
 * WHY IT TAKES `action` AND `resource` (#5479). A session's cross-org arm used to admit anyone with
 * a `member` row in the path org — any role, any status. The route's permission had been enforced
 * by `authorizeCli` in the caller's RESOLVED scope, which is a different org on exactly this arm,
 * and every user holds an org-wide owner grant in their own personal org (lib/authz/seed.ts). So the check passed in one org
 * and the write landed in another. The arm now authorizes the route's own permission against the
 * path org, for an ACTIVE membership. See {@link authorizeCliOrg}, which this wraps.
 */
export async function ensureCliOrgAccess(
	actor: Actor,
	credential: CliCredential,
	orgId: string,
	action: Action,
	resource: { type: Resource; id?: string },
): Promise<Response | null> {
	const result = await authorizeCliOrg(actor, credential, orgId, action, resource);
	return "error" in result ? result.error : null;
}

/**
 * {@link ensureCliOrgAccess}, returning the actor scoped to the PATH org on success — for a route
 * that has a further question to ask in that org (the invite route's role ceiling).
 *
 * - service token: equality with the pin, and nothing else. `authorizeCli` already enforced the
 *   route's permission on an actor resolved from that pin, so on success `actor` IS the path org.
 * - session, `actor.orgId === orgId`: the same — `authorizeCli` enforced `action` in this org.
 * - session, any other org: the member row must be `active` (the caller's personal org has no row
 *   and needs none), the resolved scope must land on the path org, and `action` on `resource` must
 *   be allowed THERE. `can()`, not `enforce()`: this is the gate, and `authorizeCli` has already
 *   recorded the call.
 */
export async function authorizeCliOrg(
	actor: Actor,
	credential: CliCredential,
	orgId: string,
	action: Action,
	resource: { type: Resource; id?: string },
): Promise<{ actor: Actor } | { error: Response }> {
	switch (credential) {
		case "service_token":
			// Equality only. A closed union and a `switch` rather than a ternary, so a third
			// credential kind is a type error here instead of falling into the wide arm.
			return actor.orgId === orgId ? { actor } : { error: forbidden() };
		case "session": {
			if (actor.orgId === orgId) return { actor };
			if (!(await isActiveOrgMember(actor.userId, orgId))) {
				return { error: forbidden() };
			}
			const scoped = await resolveNamedOrgScope(actor.userId, orgId, "session");
			if (!scoped) return { error: forbidden() };
			// The path names an org the request's own scope is not: its sign-in policy is asked here,
			// about the session that approved the device login (lib/auth/step-up.ts).
			const stepUp = await cliOrgSignInPolicyRefusal(actor, orgId);
			if (stepUp) return { error: stepUp };
			const decision = await getPdp().can(scoped, action, {
				type: resource.type,
				id: resource.id,
			});
			return decision.allowed ? { actor: scoped } : { error: forbidden() };
		}
	}
}

/**
 * True if `userId` has an ACTIVE `member` row in `orgId`, or `orgId` is their personal org (its id
 * IS their user id, and it has no `member` row to read). A suspended row is not membership (#5484):
 * the scope resolver no longer lands a suspended member on that org, so a check that still counted
 * the row would admit a caller whom the next step then serves from some other org.
 *
 * Passing this is NOT the same as being scoped to `orgId`: the personal-org branch is true for a
 * value every caller can supply about themselves, and #3863 rode exactly that gap.
 * {@link resolveNamedOrgScope} is what turns a named org into the scope actually served.
 */
async function isActiveOrgMember(userId: string, orgId: string): Promise<boolean> {
	if (orgId === userId) return true;
	const [m] = await getServiceDb()
		.select({ id: member.id })
		.from(member)
		.where(
			and(
				eq(member.userId, userId),
				eq(member.organizationId, orgId),
				eq(member.status, "active"),
			),
		)
		.limit(1);
	return Boolean(m);
}

/**
 * Is the profile that MINTED a service token still an ACTIVE member of the org the token is pinned to?
 *
 * The offboarding control, and the reason it is separate from {@link ensureCliOrgAccess}: a token
 * dropped into CI keeps working after its author leaves, because revoking tokens is not part of
 * removing a person. `authorizeCli` re-checks this on every request; the five provider routes in
 * `lib/cli/providers.ts` deliberately bypass `authorizeCli` and so have to ask it themselves.
 *
 * `actor` MUST be the caller's DEFAULT scope, never one resolved from `orgId`. `getActiveScope(userId)`
 * with no org resolves the caller's earliest REMAINING ACTIVE membership, else their personal org —
 * never an org they have been removed from or are suspended in (ee/src/scope.ts, #5484). So a departed
 * or suspended member's default can never equal the pin, the query always runs for them, and the
 * answer is a 403; an active member whose default happens to BE the pin takes the fast path, which is
 * the same answer more cheaply.
 *
 * The query counts only an ACTIVE row. Until #5484 it counted any row, which was harmless while the
 * scope resolver also landed a suspended member on the pin (the PDP then refused, because suspension
 * revokes the grants). Once the resolver skipped suspended rows, a suspended minter passed this check
 * and the pinned resolution fell back to another of their orgs. The callers now also refuse a scope
 * that did not land on the pin, so neither half alone decides it.
 *
 * Absence is not error: a failed lookup propagates rather than being reported as a missing
 * membership, so a database blip surfaces as a 500 and never as a silent refusal.
 */
export async function assertMintingProfileStillMember(
	defaultScope: ResolvedScope,
	orgId: string,
): Promise<Response | null> {
	if (defaultScope.orgId === orgId) return null;
	return (await isActiveOrgMember(defaultScope.userId, orgId)) ? null : forbidden();
}

/**
 * What kind of credential a CLI request carried — the one fact an `Actor` cannot express.
 *
 * `Actor` is `{ userId, orgId }` for both kinds, and for a service token `userId` is the human who
 * MINTED it, not a caller. A route that treats `actor.userId` as "the person asking" — a `--mine`
 * filter, a personal-org arm in a tenancy predicate — is therefore right for a session and wrong
 * for a token, and nothing on the actor tells the two apart. This does. It is a closed union
 * rather than a boolean so a third credential kind is a type error at every site that branches on
 * it, not a silent fall-through into whichever arm the boolean's false case happened to be.
 *
 * - `session` — a signed-in human (device login). `userId` IS the caller.
 * - `service_token` — a machine credential pinned to `orgId` at mint time (#4154). `userId` is
 *   the minting profile, and nothing about the caller may be inferred from it beyond membership.
 */
export type CliCredential = ActorCredential;

/**
 * The org ids a request's credential may see rows of — the TENANCY BOUNDARY, computed once.
 *
 * It is a non-empty tuple so a route cannot hand `inArray` an empty list, which drizzle renders as
 * `false`: a boundary that silently matches nothing is as wrong as one that matches too much, and
 * only one of the two is visible in a test.
 *
 * Why the GUARD owns it rather than each route deriving it from `credential`: the derivation is
 * "which values", and that is the whole of #4154. A route that branches on the kind writes a
 * ternary whose else-arm is the wide one — exactly the fall-through the closed union above exists
 * to prevent — and the next route copies it. There are already four sites that need this same list
 * (`GET /api/jobs` and the three per-job routes), so the choice was one derivation here or four
 * there.
 *
 * - a **service token** sees `[orgId]`. The pin is the whole of what it was issued for.
 * - a **session** sees `[orgId, userId]`. The second is the human's own personal org, a real org
 *   they are the sole member of, and it is where pre-#3942 runner-lifecycle jobs still live.
 */
export type OrgScope = readonly [string, ...string[]];

/**
 * Does `actor.userId` identify the CALLER, or is it a minting artefact? (#4298)
 *
 * Three CLI reads scope rows on the caller's own `user_id` as well as their org — the org list, and
 * the two agent-identity reads — because those tables carry a nullable `org_id` and a personal row
 * has no org. For a session that arm is correct and load-bearing. For a service token `userId` is
 * the profile that MINTED the credential, so the arm returned that person's personal and other-org
 * rows through a credential pinned to one org.
 *
 * A named predicate with a `switch` rather than `credential === "service_token" ? … : …` at each
 * site, and the reason is written on {@link OrgScope}: a ternary's else-arm is the WIDE one, so a
 * third credential kind would silently inherit "this is a human" at three call sites at once. Here
 * it is one type error in one place.
 */
export function userIdIsTheCaller(credential: CliCredential): boolean {
	switch (credential) {
		case "session":
			return true;
		case "service_token":
			return false;
	}
}

/**
 * The org ids one credential may see. Exported so a route can assert the rule rather than restate
 * it, and so the mapping has one test rather than one per route.
 */
export function orgScopeFor(actor: Actor, credential: CliCredential): OrgScope {
	switch (credential) {
		case "service_token":
			return [actor.orgId];
		case "session":
			// The degenerate case — a session whose active scope IS the personal org — would
			// otherwise list the same id twice. Harmless to SQL, confusing in a test's `got`.
			return actor.orgId === actor.userId
				? [actor.orgId]
				: [actor.orgId, actor.userId];
	}
}

/**
 * What {@link authorizeCli} hands a route on success. A union on `credential` so the token's own id
 * exists exactly on the arm it describes: a session has no token id to forget, and a route that needs
 * one (a state binding, #5310) cannot read it without first asking which kind of bearer this was.
 */
export type CliAuthorization =
	| { actor: Actor; credential: "session"; orgScope: OrgScope }
	| { actor: Actor; credential: "service_token"; serviceTokenId: string; orgScope: OrgScope };

/**
 * CLI-route authorization: verify the CLI token, resolve the actor, and enforce.
 * Returns `{ actor, credential }` on success or `{ error }` (the Response to return). CLI routes
 * query via getServiceDb() (no RLS), so the caller MUST also scope its query by
 * `actor.orgId` — enforce() is the permission gate, org_id is the tenancy boundary.
 *
 * `credential` says which kind of bearer this was (see {@link CliCredential}), and `orgScope` is
 * the org ids it may see rows of (see {@link OrgScope}) — `inArray(table.org_id, auth.orgScope)`,
 * with no per-route derivation. Both are REQUIRED on the success arm rather than
 * optional-defaulting-to-session, because the wide reading is the unsafe one: a route that forgot
 * to ask would otherwise be handed "a human" for a token.
 *
 * An optional `X-Alethia-Org` header selects which org the call is scoped to (the CLI
 * `--org` flag). It is honoured only after verifying the caller is a member of that org
 * (else 403) AND that the resolved scope is that same org — a resolver that falls back to
 * some other org of theirs is a 403 here, never a silent substitution (#3863). Absent,
 * behaviour is identical to resolving the default active scope.
 *
 * A SERVICE-ACCOUNT token overrides that entirely: its org is fixed at mint time, a conflicting
 * header is refused rather than ignored, and the minting profile's membership is re-checked on every
 * request. See the branch below.
 *
 * The decision is RECORDED (`enforce()`): every denial, and every allow of a non-read action, writes
 * an activity row. A request that only waits on earlier work uses {@link authorizeCliQuiet}.
 */
export async function authorizeCli(
	req: Request,
	action: Action,
	resource: { type: Resource; id?: string },
): Promise<CliAuthorization | { error: Response }> {
	return authorizeCliWith(req, action, resource, recordingDecision);
}

/**
 * {@link authorizeCli} without the activity row (#5670): the same authentication, the same actor
 * resolution (the service-token pin, the `X-Alethia-Org` header, the minter's membership re-check),
 * the same tenancy scope and the same deny → 403 — but the permission is asked with `can()`, so
 * nothing is written to `authz_activity_log` and no action event is emitted, allow OR deny.
 *
 * It is {@link authorizeCli}'s own body with a different last step, not a copy of it: both go
 * through `authorizeCliWith`, and the two engines' `enforce` is `can` + record (activity.ts
 * `enforceDecision`), so the two variants cannot disagree about WHO is let in — only about whether
 * the decision is written down.
 *
 * For a request that is WAITING, not acting — today exactly one: the kubeconfig mint poll
 * (`app/api/cli/clusters/[id]/kubeconfig/[mintId]/route.ts`). The CLI repeats it with a backoff
 * (apps/cli/cmd/clusters_kubeconfig_mint.go: 500 ms, doubling to a 5 s cap, so polls land at
 * 0.5 s, 1.5 s, 3.5 s, 7.5 s and then every 5 s) until the mint completes, for at most the server's
 * 10-minute mint window (an 11-minute client ceiling behind it) — on the order of 120 polls for a
 * mint that never finishes. The request that STARTED the mint went through the recording
 * {@link authorizeCli}, and an admin hand-over is recorded by `collectGate` (#5667), so the mint is
 * on the record once without a row per poll — the console's `pollKubeconfigDownload` does the same
 * with {@link authorizeQuiet}. A request that DOES something must use {@link authorizeCli}.
 *
 * WHAT A QUIET DENIAL GIVES UP. `enforce()` records a denial AND emits it as an action event
 * (`emitActionEvent(…, false)`), which an org's alert rule can match. This does neither: a caller
 * refused on every poll writes no denial row and fires no alert rule, however many times it polls.
 * The mint's START still goes through {@link authorizeCli}, so a caller refused there is recorded
 * and emitted as before; what goes unrecorded is only a refusal of somebody polling a mint they
 * were allowed to start (their grant revoked while it was pending) — the same trade the console's
 * {@link authorizeQuiet} poll and #5668's `collectGate.probe` make.
 *
 * Its importers are pinned: tests/lib/authz/authorize-cli-quiet-importers.test.ts fails if any file
 * other than the mint poll route imports it, or if that route stops doing so.
 */
export async function authorizeCliQuiet(
	req: Request,
	action: Action,
	resource: { type: Resource; id?: string },
): Promise<CliAuthorization | { error: Response }> {
	return authorizeCliWith(req, action, resource, quietDecision);
}

/**
 * {@link authorizeCli} whose ALLOW is recorded by the route, after the write succeeded — the CLI
 * twin of {@link authorizeDeferred}. A denial is recorded and emitted here, exactly as
 * {@link authorizeCli} records it; an allow writes nothing, and the route records the event under
 * its own name once the thing has happened.
 *
 * For a write whose permission is borrowed from another action. Rotating a runner's token is
 * authorized as `destroy` (whoever may remove a runner may cut off its credential), and the
 * recording variant would write that allow as "deleted runner <name>" for a runner that still
 * exists. A route that forgets to record writes NO row, so use this only where the record call
 * sits beside the write.
 */
export async function authorizeCliDeferred(
	req: Request,
	action: Action,
	resource: { type: Resource; id?: string },
): Promise<CliAuthorization | { error: Response }> {
	return authorizeCliWith(req, action, resource, deferredDecision);
}

/**
 * The permission step of a CLI authorization: true when `actor` may perform `action` on `ref`.
 * The ONLY thing that differs between {@link authorizeCli}, {@link authorizeCliQuiet} and
 * {@link authorizeCliDeferred}.
 */
type CliDecision = (actor: Actor, action: Action, ref: ResourceRef) => Promise<boolean>;

/** The recording decision: `enforce()`, which writes the activity row; a ForbiddenError is a deny. */
const recordingDecision: CliDecision = async (actor, action, ref) => {
	try {
		await getPdp().enforce(actor, action, ref);
		return true;
	} catch (e) {
		if (e instanceof ForbiddenError) return false;
		throw e;
	}
};

/** The quiet decision: `can()`, the same question `enforce()` asks, with nothing recorded. */
const quietDecision: CliDecision = async (actor, action, ref) =>
	(await getPdp().can(actor, action, ref)).allowed;

/**
 * The deferred decision: `can()`, and on a deny the same record-and-emit `enforce()` performs
 * (`enforceDecision`, which throws `ForbiddenError`); an allow is left to the route.
 */
const deferredDecision: CliDecision = async (actor, action, ref) => {
	const decision = await getPdp().can(actor, action, ref);
	if (decision.allowed) return true;
	try {
		enforceDecision(actor, action, ref, decision);
	} catch (e) {
		if (e instanceof ForbiddenError) return false;
		throw e;
	}
	// enforceDecision always throws on a deny; refusing here keeps this fail-closed if it ever stops.
	return false;
};

/**
 * The body {@link authorizeCli} and {@link authorizeCliQuiet} share: verify the token, resolve and
 * scope the actor, then ask `decide`. Everything but that last step is common, so a change to who
 * is let in (a new refusal, a pin rule) reaches both variants at once.
 *
 * An authorized request then takes its idempotency claim (lib/cli/idempotency.ts): here, because this
 * is where the caller and the org are known, and before the route acts. A request whose key is already
 * held is answered with the stored answer or a refusal, returned as `error` so the route returns it.
 * Without a keyed request in flight the claim is a no-op.
 */
async function authorizeCliWith(
	req: Request,
	action: Action,
	resource: { type: Resource; id?: string },
	decide: CliDecision,
): Promise<CliAuthorization | { error: Response }> {
	const auth = await resolveCliAuthorization(req, action, resource, decide);
	if ("error" in auth) return auth;
	const held = await claimCliIdempotency(
		auth.credential === "service_token"
			? {
					orgId: auth.actor.orgId,
					userId: auth.actor.userId,
					credential: "service_token",
					serviceTokenId: auth.serviceTokenId,
				}
			: { orgId: auth.actor.orgId, userId: auth.actor.userId, credential: "session" },
	);
	return held ? { error: held } : auth;
}

/** {@link authorizeCliWith} before the idempotency claim: who is asking, and may they. */
async function resolveCliAuthorization(
	req: Request,
	action: Action,
	resource: { type: Resource; id?: string },
	decide: CliDecision,
): Promise<CliAuthorization | { error: Response }> {
	const { payload, error, signInSessionId } = await verifyCliToken(req);
	if (error) return { error };
	const userId = payload?.sub;
	if (!userId) {
		return {
			error: new Response(JSON.stringify({ error: "Invalid token payload" }), {
				status: 400,
			}),
		};
	}
	const headerOrg = req.headers.get("X-Alethia-Org")?.trim();

	// ── A SERVICE TOKEN'S ORG IS FIXED AT MINT TIME AND WINS. ──
	//
	// The header exists so a HUMAN can pick which of their orgs a call is scoped to, and the
	// membership check below is what makes that safe. A service token has no human behind it: its
	// org was chosen when it was minted, and letting a request re-point it would mean a token issued
	// to one tenant could act on another — the tenancy boundary these routes rest on, since CLI
	// routes query via getServiceDb() with no RLS underneath them.
	//
	// A CONFLICTING header is REFUSED, not silently ignored. Ignoring it would let a pipeline
	// believe it is writing to org B while every write lands in org A, and that is worse than an
	// error: it is a wrong answer that looks like a right one.
	const serviceOrg = payload?.service_token_org_id;
	if (typeof serviceOrg === "string" && serviceOrg) {
		// WHICH token, not only that it was one. A route that binds state to the calling credential
		// (a kubeconfig mint, #5310) needs the token's own id: `actor.userId` is the profile that
		// minted it and is shared by every token that profile ever minted. verifyCliToken always sets
		// both; a payload with the org pin but no id is not a token this code issued, so it is refused.
		const serviceTokenId = payload.service_token_id;
		if (typeof serviceTokenId !== "string" || !serviceTokenId) {
			return { error: forbidden() };
		}
		if (headerOrg && headerOrg !== serviceOrg) {
			return { error: forbidden() };
		}
		// Re-checked on EVERY request rather than trusted from mint time. A token acts as the
		// profile that created it, so it must stop working the moment that profile stops being a
		// member — otherwise revoking somebody's access would leave their tokens live, which is
		// exactly the offboarding hole long-lived credentials are known for.
		if (!(await isActiveOrgMember(userId, serviceOrg))) {
			return { error: forbidden() };
		}
		// The pin is a named org like a header is, so it gets the same treatment: a scope that
		// resolves to anything other than the pinned org is refused, never substituted.
		// Bound to the credential on the actor itself, so a server action this route reaches through
		// `runWithActor` can tell that `userId` is the minter (see `personalIdentityAuthor`).
		const pinnedActor = await resolveNamedOrgScope(userId, serviceOrg, "service_token");
		if (!pinnedActor) return { error: forbidden() };
		// The token's scopes and project list ride on the actor, so this decision and every one a
		// server action reached through `runWithActor` asks are held to them (lib/authz/scope-ceiling.ts).
		const serviceActor = withServiceTokenCeiling(pinnedActor, payload);
		if (!serviceActor) return { error: forbidden() };
		const ref: ResourceRef = { type: resource.type, id: resource.id };
		if (!(await decide(serviceActor, action, ref))) {
			return { error: await cliRefusal(serviceActor, action, ref) };
		}
		return {
			actor: serviceActor,
			credential: "service_token",
			serviceTokenId,
			orgScope: orgScopeFor(serviceActor, "service_token"),
		};
	}

	if (headerOrg && !(await isActiveOrgMember(userId, headerOrg))) {
		return { error: forbidden() };
	}
	// With a header the org is part of the REQUEST, so the resolved scope must BE it (see
	// resolveNamedOrgScope). Without one there is nothing to compare against: resolving the
	// caller's default scope is the whole intent, and that path is left alone.
	const resolved = headerOrg
		? await resolveNamedOrgScope(userId, headerOrg, "session")
		: actorWithCredential(await getActiveScope(userId), "session");
	if (!resolved) return { error: forbidden() };
	// The session that approved this device login rides on the actor, so a route whose path names
	// another org asks that org's sign-in policy about it (`authorizeCliOrg`). The request's own org
	// was asked about already, in verifyCliToken, which hands the session over only where there is
	// a gate to ask.
	const actor: Actor = signInSessionId === undefined ? resolved : { ...resolved, signInSessionId };
	if (!(await decide(actor, action, { type: resource.type, id: resource.id }))) {
		return { error: await cliRefusal(actor, action, { type: resource.type, id: resource.id }) };
	}
	return {
		actor,
		credential: "session",
		orgScope: orgScopeFor(actor, "session"),
	};
}

/**
 * Enforces `action` on `resource` for an already-resolved userId (e.g. provider
 * routes that authenticated via resolveCliProvider). Returns a 403 Response on
 * denial, or null when allowed. Callers that also need explicit org scoping should
 * resolve the actor via getActiveScope (or use authorizeCli, which returns it).
 */
export async function authorizeUserId(
	userId: string,
	action: Action,
	resource: { type: Resource; id?: string },
): Promise<Response | null> {
	const actor = await getActiveScope(userId);
	try {
		await getPdp().enforce(actor, action, {
			type: resource.type,
			id: resource.id,
		});
	} catch (e) {
		if (e instanceof ForbiddenError) return forbidden();
		throw e;
	}
	return null;
}
