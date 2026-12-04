// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The core half of the sign-in policy gate (editions identity spec §6). The enterprise module
// decides what a session must do before it acts in an organization (`signInPolicyGate`,
// lib/enterprise.ts); this module asks it, at the four places a session enters an organization:
//
//   1. A console request: `currentActor()` and `authorizeInOrg()` (lib/authz/guard.ts), with the
//      request's own session. A step-up sends a page or a server action to a step-up screen
//      (`stepUpHref`) and answers a `/api/**` route with a 403.
//   2. A CLI request, on every use of the credential (`cliSignInPolicy`, called by
//      lib/cli/auth.ts `verifyCliToken`): the organization the request acts in, asked about the web
//      session that approved the device login (lib/auth/cli-device-code.ts).
//   3. A CLI request on a route whose path names another organization (`authorizeCliOrg`,
//      lib/authz/guard.ts), about that same approving session (`Actor.signInSessionId`).
//
//   4. A surface that resolves its scope from a user id rather than through `currentActor()`, with
//      the session the request carries (`requestSignInPolicyDecision`; a step-up is the 403
//      `apiSignInPolicyRefusal` builds): a chat turn (lib/agent/turn-route.ts), the job log stream,
//      the support attachment routes and the draft-claim heartbeat. The MCP consent screen
//      (lib/agents/consent-context.ts) leaves out an organization whose policy its session does not
//      meet (`signInPolicyDecision`). The realtime re-check (lib/realtime/reauth.ts) asks about
//      the session its stream snapshotted and closes the stream; an MCP OAuth token
//      (app/api/mcp/route.ts) is asked about the session that approved its authorization (`sid`).
//
// Each asks `signInPolicyDecision`, which answers `ok` without a read for the personal organization
// (never gated) and for a build with no gate (community, or no identity module built). Where there
// is a gate, what an organization with no `org_sign_in_policy` row asks for is the evaluators'
// answer (EDN-E5, EDN-E9; ee/src/sign-in-policy reads a missing row as the column defaults, which
// ask nothing of a session).
//
// tests/lib/sign-in-policy-coverage/org-entry-resolvers.test.ts enumerates every module that
// resolves an organization scope (references `getActiveScope` or `resolveTurnActor`) and holds each
// to one of: it asks the gate itself, a module it imports from (or that imports it) asks, or it is
// recorded as not an org entry, with the reason.

import { and, eq } from "drizzle-orm";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import {
	SIGN_IN_POLICY_OK,
	type SignInPolicyDecision,
	type SignInPolicyStepUp,
} from "@alethia/enterprise-api";
import {
	approvingSessionIdOf,
	SIGN_IN_POLICY_REFUSAL_CODE,
	signInPolicyRefusal,
} from "@/lib/auth/cli-device-code";
import { safeNext } from "@/lib/auth/safe-next";
import { getActiveScope } from "@/lib/auth/scope";
import { ORG_PATH_HEADER } from "@/lib/authz/org-path";
import { isOutsideRequestScope } from "@/lib/authz/org-scope";
import { ForbiddenError } from "@/lib/authz/types";
import { getServiceDb } from "@/lib/db";
import { member, session } from "@/lib/db/schema";
import { getEnterprise, type SignInPolicyGate, type SignInPolicySession } from "@/lib/enterprise";
import { log } from "@/lib/observability/log";

// ── Where a step-up is completed ──────────────────────────────────────────────────────────────

/**
 * The screen each step-up is completed on. The screens are UI units (EDN-E5-UI: `sso`; EDN-E9-UI:
 * the other three) under `app/(public)/step-up/`.
 */
export const STEP_UP_PATHS = {
	sso: "/step-up/sso",
	second_factor: "/step-up/second-factor",
	enrol_second_factor: "/step-up/enrol",
	reauthenticate: "/step-up/reauthenticate",
} as const satisfies Record<SignInPolicyStepUp, string>;

/**
 * The step-up screen for `kind` in organization `organizationId`: `/step-up/<kind>?org=<id>&next=…`.
 * `next` is where the person returns once the step-up is done; it is dropped unless it is a
 * same-origin path (lib/auth/safe-next.ts).
 */
export function stepUpHref(kind: SignInPolicyStepUp, organizationId: string, next?: string | null): string {
	const query = new URLSearchParams({ org: organizationId });
	const back = safeNext(next);
	if (back) query.set("next", back);
	return `${STEP_UP_PATHS[kind]}?${query.toString()}`;
}

/**
 * A console request refused because its session must step up before it acts in the organization.
 * A `ForbiddenError`, so a route that answers those with a 403 answers this one the same way.
 */
export class SignInStepUpRequiredError extends ForbiddenError {
	constructor(
		readonly organizationId: string,
		readonly stepUp: SignInPolicyStepUp,
		/** The gate's sentence, safe to show the person as it is. */
		readonly policyMessage: string,
	) {
		super("view", { type: "org", id: organizationId }, `the organization's sign-in policy asks for ${stepUp}`);
		this.name = "SignInStepUpRequiredError";
	}

	/** The step-up screen for this refusal, returning to `next`. */
	href(next?: string | null): string {
		return stepUpHref(this.stepUp, this.organizationId, next);
	}
}

// ── The decision ──────────────────────────────────────────────────────────────────────────────

/**
 * The gate, or null when no enterprise module provides one. Read through `getEnterprise()`, the same
 * member `getSignInPolicyGate()` returns.
 */
function signInPolicyGate(): SignInPolicyGate | null {
	return getEnterprise()?.signInPolicyGate ?? null;
}

/**
 * The nil uuid: the id of a session that does not exist. A valid uuid, so a module that keys a
 * query on the session's id matches no row rather than failing the cast.
 */
const NO_SESSION_ID = "00000000-0000-0000-0000-000000000000";

/**
 * The facts of a session that is gone, or was never recorded: none. Every column the gate reads is
 * NULL, and it was created at the epoch, so it complies with no policy that asks for anything —
 * enforced single sign-on, a second factor, or a lifetime.
 */
export function absentSignInSession(userId: string): SignInPolicySession {
	return {
		id: NO_SESSION_ID,
		userId,
		createdAt: new Date(0),
		signInMethod: null,
		signInProvider: null,
		ssoProviderId: null,
		idpMfaAsserted: null,
		secondFactorVerifiedAt: null,
		secondFactorKind: null,
		lastActiveAt: null,
	};
}

/** A uuid in its canonical text form: the only shape a `session.id` has. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The facts the gate decides from for session `sessionId` of person `userId`: its row, or
 * {@link absentSignInSession} when there is no id, an id that is not a uuid (no session can have it,
 * and the column's cast would throw), no such row (signed out, expired and swept), or a row that
 * belongs to someone else.
 */
export async function signInPolicySession(
	userId: string,
	sessionId: string | null | undefined,
): Promise<SignInPolicySession> {
	if (!sessionId || !UUID.test(sessionId)) return absentSignInSession(userId);
	const [row] = await getServiceDb()
		.select({
			id: session.id,
			userId: session.userId,
			createdAt: session.createdAt,
			signInMethod: session.signInMethod,
			signInProvider: session.signInProvider,
			ssoProviderId: session.ssoProviderId,
			idpMfaAsserted: session.idpMfaAsserted,
			secondFactorVerifiedAt: session.secondFactorVerifiedAt,
			secondFactorKind: session.secondFactorKind,
			lastActiveAt: session.lastActiveAt,
		})
		.from(session)
		.where(eq(session.id, sessionId))
		.limit(1);
	return row && row.userId === userId ? row : absentSignInSession(userId);
}

/** Who is entering which organization, and on which session (null when there is none). */
export interface OrgEntry {
	userId: string;
	organizationId: string;
	sessionId: string | null | undefined;
}

/**
 * What the session must do before `userId` acts in `organizationId`: the gate's answer. `ok` without
 * a read for the personal organization and for a build with no gate.
 */
export async function signInPolicyDecision(entry: OrgEntry): Promise<SignInPolicyDecision> {
	if (entry.organizationId === entry.userId) return SIGN_IN_POLICY_OK;
	const gate = signInPolicyGate();
	if (!gate) return SIGN_IN_POLICY_OK;
	return gate(await signInPolicySession(entry.userId, entry.sessionId), entry.organizationId);
}

// ── 1. A console request ──────────────────────────────────────────────────────────────────────

/**
 * The path of the current request, as `proxy.ts` published it, or null when there is no request
 * (a script, a test) or the proxy published none.
 */
async function currentRequestPath(): Promise<string | null> {
	try {
		return (await headers()).get(ORG_PATH_HEADER);
	} catch (err) {
		if (isOutsideRequestScope(err)) return null;
		throw err;
	}
}

/**
 * Lets a console request enter `entry.organizationId`, or stops it. A step-up redirects a page or a
 * server action to the step-up screen, returning to the page afterwards; a `/api/**` route, and a
 * call with no request to redirect, gets a {@link SignInStepUpRequiredError} (a 403).
 */
export async function enforceOrgEntry(entry: OrgEntry): Promise<void> {
	const decision = await signInPolicyDecision(entry);
	if (decision.kind === "ok") return;
	const refusal = new SignInStepUpRequiredError(entry.organizationId, decision.kind, decision.message);
	const path = await currentRequestPath();
	if (path === null || path === "/api" || path.startsWith("/api/")) throw refusal;
	redirect(refusal.href(path));
}

// ── 2. A CLI request ──────────────────────────────────────────────────────────────────────────

/** The parts of a verified CLI credential this reads (lib/cli/auth.ts `CliTokenPayload`). */
export interface CliSignInCaller {
	sub?: string;
	service_token_org_id?: string;
	[claim: string]: unknown;
}

/** True when `userId` holds an active membership in `orgId`. */
async function isActiveMember(userId: string, orgId: string): Promise<boolean> {
	const [row] = await getServiceDb()
		.select({ id: member.id })
		.from(member)
		.where(and(eq(member.userId, userId), eq(member.organizationId, orgId), eq(member.status, "active")))
		.limit(1);
	return Boolean(row);
}

/**
 * The organization a CLI request acts in: its `X-Alethia-Org` header, else the caller's default
 * scope. Null for a header naming an organization the caller is not an active member of: the route
 * refuses that itself, and the policy of an organization the caller is not in is not read.
 */
async function cliRequestOrg(req: Request, userId: string): Promise<string | null> {
	const headerOrg = req.headers.get("X-Alethia-Org")?.trim();
	if (!headerOrg) return (await getActiveScope(userId)).orgId;
	if (headerOrg === userId) return headerOrg;
	return (await isActiveMember(userId, headerOrg)) ? headerOrg : null;
}

/**
 * What the sign-in policy made of one CLI request. `refusal` is the 403 to answer with, or null.
 * `signInSessionId` is the session the gate asks about for this credential (the approving session,
 * null for a token from before the claim); it is present only when there is a gate and the
 * credential is a device login, and `authorizeCli` carries it on the actor for a route whose path
 * names another organization (section 3).
 */
export interface CliSignInPolicy {
	refusal: Response | null;
	signInSessionId?: string | null;
}

/** The answer for a request nothing is asked about. */
const NOT_ASKED: CliSignInPolicy = { refusal: null };

/** One answer per request, however many times a route verifies its bearer. */
const cliAnswers = new WeakMap<Request, Promise<CliSignInPolicy>>();

/**
 * Holds a CLI request to the sign-in policy of the organization it acts in: refused when the
 * session that approved its device login does not satisfy it. Asked on every use, so a policy
 * switched on, or a session that stops complying, refuses the next request.
 *
 * A service token is not asked here: it has no approving session, and the policy decides whether
 * one may be minted (EDN-E5), not each use.
 */
export function cliSignInPolicy(req: Request, caller: CliSignInCaller): Promise<CliSignInPolicy> {
	const earlier = cliAnswers.get(req);
	if (earlier) return earlier;
	const answer = decideCliRequest(req, caller);
	cliAnswers.set(req, answer);
	return answer;
}

/** {@link cliSignInPolicy}'s decision, once per request. */
async function decideCliRequest(req: Request, caller: CliSignInCaller): Promise<CliSignInPolicy> {
	if (caller.service_token_org_id) return NOT_ASKED;
	const userId = caller.sub;
	if (!userId || !signInPolicyGate()) return NOT_ASKED;
	const signInSessionId = approvingSessionIdOf(caller);
	const organizationId = await cliRequestOrg(req, userId);
	if (organizationId === null) return { refusal: null, signInSessionId };
	const decision = await signInPolicyDecision({ userId, organizationId, sessionId: signInSessionId });
	return { refusal: decision.kind === "ok" ? null : signInPolicyRefusal(decision), signInSessionId };
}

// ── 3. A CLI request naming another organization ──────────────────────────────────────────────

/**
 * The 403 for a CLI actor acting in `organizationId` (a route whose path names it), or null. Asked
 * only of an actor that carries the session the gate reads (`signInSessionId`, which `authorizeCli`
 * copies from `verifyCliToken`'s answer for a device login when there is a gate); any other actor's
 * organization was asked about already, in `verifyCliToken`.
 */
export async function cliOrgSignInPolicyRefusal(
	actor: { userId: string; signInSessionId?: string | null },
	organizationId: string,
): Promise<Response | null> {
	if (actor.signInSessionId === undefined) return null;
	const decision = await signInPolicyDecision({
		userId: actor.userId,
		organizationId,
		sessionId: actor.signInSessionId,
	});
	return decision.kind === "ok" ? null : signInPolicyRefusal(decision);
}

// ── 4. A surface that resolved its scope from a user id ───────────────────────────────────────

/** A decision that is not `ok`: the step-up the gate asked for. */
export type SignInPolicyStepUpDecision = Exclude<SignInPolicyDecision, { kind: "ok" }>;

/**
 * The id of `userId`'s session carried by request `req` (its cookie), or null when it carries none,
 * carries another person's, or the lookup fails. Read from the request the caller was handed, never
 * from Next's request-scoped `headers()`, so it answers the same inside a request, in a script and in
 * a test. A failed lookup is logged and read as NO session: the gate then has no facts, so a policy
 * that asks anything refuses — it is never read as a pass.
 */
async function requestSessionId(req: Request, userId: string): Promise<string | null> {
	try {
		// Imported here, when a gate exists, so a surface with no gate never loads the auth instance.
		const { auth } = await import("@/lib/auth");
		const found = await auth.api.getSession({ headers: req.headers });
		return found?.user.id === userId ? found.session.id : null;
	} catch (err) {
		log.warn("[sign-in policy] the request's session could not be read; asking with no session", { err });
		return null;
	}
}

/**
 * What the sign-in policy asks of request `req`'s session before `userId` acts in `organizationId`,
 * for a surface that resolved its scope from a user id (`getOwner()`) rather than through
 * `currentActor()`. `ok` without a read for the personal organization and for a build with no gate.
 * Otherwise the session comes from `req` itself ({@link requestSessionId}); a request with none, with
 * another person's, or whose lookup failed has no facts, so a policy that asks anything refuses it.
 */
export async function requestSignInPolicyDecision(
	req: Request,
	userId: string,
	organizationId: string,
): Promise<SignInPolicyDecision> {
	if (organizationId === userId || !signInPolicyGate()) return SIGN_IN_POLICY_OK;
	const sessionId = await requestSessionId(req, userId);
	return signInPolicyDecision({ userId, organizationId, sessionId });
}

/**
 * The 403 a console `/api/**` route answers a step-up with: `{ error, code: "sign_in_policy",
 * step_up, href }`, where `href` is the step-up screen for the organization. The CLI's refusal
 * (`signInPolicyRefusal`) has the same `code` and `step_up`; this one names the screen instead of
 * `alethia login`.
 */
export function apiSignInPolicyRefusal(decision: SignInPolicyStepUpDecision, organizationId: string): Response {
	return Response.json(
		{
			error: decision.message,
			code: SIGN_IN_POLICY_REFUSAL_CODE,
			step_up: decision.kind,
			href: stepUpHref(decision.kind, organizationId),
		},
		{ status: 403 },
	);
}
