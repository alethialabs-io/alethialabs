// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// What the three EDN-E9-UI step-up screens read (#8656): `/step-up/second-factor`, `/step-up/enrol`
// and `/step-up/reauthenticate`. One read, because the three answer one question — what does the
// sign-in policy gate ask of THIS session before it enters THIS organization — and each screen only
// draws its own answer.
//
// NOT THROUGH `currentActor()` / `authorizeInOrg()`, for the reason `/step-up/sso`'s read gives
// (step-up-sso-read.ts): those run the gate, which is what sent the person here, and asking it again
// would redirect back to this screen forever. So the person and the session are the request's own
// (`getViewer`, `getOwnerScope`), and the organization is the `org` parameter, read through the
// service connection and held to one rule before anything is shown: the person is an ACTIVE member
// of it. Anyone else gets null, which reveals nothing about whether the organization exists.
//
// The gate's own decision is then asked directly (`signInPolicyDecision`, lib/auth/step-up.ts),
// which redirects nothing: a screen whose step-up is already done (or is a different one) sends the
// person on, and the sentence each screen shows is the gate's `message` as it is.

import "server-only";

import type { SignInPolicyDecision, SignInPolicyStepUp } from "@alethia/enterprise-api";
import { and, eq } from "drizzle-orm";
import { redirect } from "next/navigation";
import { getOwnerScope, getViewer } from "@/lib/auth/owner";
import { safeNext } from "@/lib/auth/safe-next";
import { signInPolicyDecision, signInPolicySession, stepUpHref } from "@/lib/auth/step-up";
import type { Viewer } from "@/lib/auth/viewer";
import { getServiceDb } from "@/lib/db";
import { member, organization, orgSignInPolicy, ssoProvider } from "@/lib/db/schema";
import type { SignInPolicySession } from "@/lib/enterprise";
import { orgHref, PERSONAL_ORG_SLUG } from "@/lib/routing";

/** A uuid in its canonical text form: the only shape an organization id has. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The organization's second-factor and lifetime settings, as the screens explain them. */
export interface StepUpPolicy {
	passkeyOnly: boolean;
	requireIdpMfaClaim: boolean;
	/** The absolute lifetime in minutes; null is the instance's. */
	maxAgeMinutes: number | null;
	/** The idle timeout in minutes; null is none. */
	idleMinutes: number | null;
}

/** What a step-up screen shows one person for one organization. */
export interface StepUpContext {
	viewer: Viewer;
	org: { id: string; name: string; slug: string };
	/** The gate's step-up and its sentence. */
	stepUp: { kind: SignInPolicyStepUp; message: string };
	policy: StepUpPolicy;
	/** How this session signed in, and through which provider when it was single sign-on. */
	signedInVia: { method: string | null; ssoProviderId: string | null };
	/** Which limit ended the session, for the reauthenticate screen; null for a second-factor step-up. */
	lifetime: "absolute" | "idle" | null;
	/** Where the person returns afterwards: `next`, else the organization. */
	back: string;
	/** `next` as given, when it is a same-origin path. */
	next: string | null;
}

/** The settings of an organization with no policy row: the column defaults. */
const DEFAULT_POLICY: StepUpPolicy = { passkeyOnly: false, requireIdpMfaClaim: false, maxAgeMinutes: null, idleMinutes: null };

/** The organization `orgId` when `userId` is an active member of it, else null. */
async function memberOrg(userId: string, orgId: string): Promise<StepUpContext["org"] | null> {
	if (!UUID.test(orgId) || orgId === userId) return null;
	const [org] = await getServiceDb()
		.select({ id: organization.id, name: organization.name, slug: organization.slug })
		.from(organization)
		.innerJoin(member, eq(member.organizationId, organization.id))
		.where(and(eq(organization.id, orgId), eq(member.userId, userId), eq(member.status, "active")))
		.limit(1);
	return org ? { id: org.id, name: org.name, slug: org.slug ?? org.id } : null;
}

/** The organization's settings the screens explain. */
async function policyOf(orgId: string): Promise<StepUpPolicy> {
	const [row] = await getServiceDb()
		.select({
			passkeyOnly: orgSignInPolicy.second_factor_phishing_resistant_only,
			requireIdpMfaClaim: orgSignInPolicy.require_idp_mfa_claim,
			maxAgeMinutes: orgSignInPolicy.session_max_age_minutes,
			idleMinutes: orgSignInPolicy.session_idle_minutes,
		})
		.from(orgSignInPolicy)
		.where(eq(orgSignInPolicy.org_id, orgId))
		.limit(1);
	return row ?? DEFAULT_POLICY;
}

/** The public id of the identity provider a session signed in through, or null. */
async function providerIdOf(rowId: string | null): Promise<string | null> {
	if (!rowId) return null;
	const [row] = await getServiceDb()
		.select({ providerId: ssoProvider.providerId })
		.from(ssoProvider)
		.where(eq(ssoProvider.id, rowId))
		.limit(1);
	return row?.providerId ?? null;
}

/**
 * Which lifetime limit a session is past, by the rule the gate applies (ee/src/session-policy
 * evaluate.ts `lifetimeDecision`): the absolute lifetime from `createdAt` first, then the idle
 * timeout from `lastActiveAt` (or `createdAt`). Null when neither is past.
 */
export function lifetimeLimitOf(
	policy: Pick<StepUpPolicy, "maxAgeMinutes" | "idleMinutes">,
	session: Pick<SignInPolicySession, "createdAt" | "lastActiveAt">,
	now: Date,
): "absolute" | "idle" | null {
	const minute = 60_000;
	if (policy.maxAgeMinutes !== null && now.getTime() - session.createdAt.getTime() > policy.maxAgeMinutes * minute) {
		return "absolute";
	}
	const lastActive = session.lastActiveAt ?? session.createdAt;
	if (policy.idleMinutes !== null && now.getTime() - lastActive.getTime() > policy.idleMinutes * minute) return "idle";
	return null;
}

/** The screen's own path with its query, for a sign-in that should come back here. */
function screenHref(kind: SignInPolicyStepUp, org: string, next: string | null): string {
	return stepUpHref(kind, org, next);
}

/**
 * The facts screen `kind` shows for `?org=&next=`, or a redirect: to sign in first (no session), to
 * the personal organization (not an active member of `org`, or no such organization), onwards (the
 * gate asks nothing any more), or to the screen of the step-up the gate does ask for.
 */
export async function resolveStepUp(
	kind: Exclude<SignInPolicyStepUp, "sso">,
	params: { org?: string; next?: string },
): Promise<StepUpContext> {
	const next = safeNext(params.next);
	const orgId = params.org ?? "";
	const viewer = await getViewer();
	if (!viewer) {
		redirect(orgId ? `/login?${new URLSearchParams({ next: screenHref(kind, orgId, next) }).toString()}` : "/login");
	}
	const org = await memberOrg(viewer.id, orgId);
	if (!org) redirect(orgHref(PERSONAL_ORG_SLUG));
	const { sessionId } = await getOwnerScope();
	const [decision, session, policy] = await Promise.all([
		signInPolicyDecision({ userId: viewer.id, organizationId: org.id, sessionId }),
		signInPolicySession(viewer.id, sessionId),
		policyOf(org.id),
	]);
	const back = next ?? orgHref(org.slug);
	const stepUp = stepUpOf(decision);
	if (stepUp === null) redirect(back);
	if (stepUp.kind !== kind) redirect(screenHref(stepUp.kind, org.id, next));
	return {
		viewer,
		org,
		stepUp,
		policy,
		signedInVia: { method: session.signInMethod, ssoProviderId: await providerIdOf(session.ssoProviderId) },
		lifetime: kind === "reauthenticate" ? lifetimeLimitOf(policy, session, new Date()) : null,
		back,
		next,
	};
}

/** The decision's step-up, or null for `ok`. */
function stepUpOf(decision: SignInPolicyDecision): { kind: SignInPolicyStepUp; message: string } | null {
	return decision.kind === "ok" ? null : { kind: decision.kind, message: decision.message };
}
