// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import "server-only";

// THE READS FOR the second factor and session policy (EDN-E9): the organization's requirements and
// the person's own factors. And the one way the console reaches the enterprise session-policy
// module (`callSessionPolicyEndpoint`), which the person's own factor actions in
// app/server/actions/second-factor.ts use. An owner's policy change does not: it goes through the
// module's port, which takes the caller as data (lib/sign-in-policy/write.ts), so a CLI token and
// an approval can make it too.
//
// Why an endpoint and not a port for the person's own factors: they are a Better Auth plugin's
// endpoints (ee/src/session-policy/plugin.ts) that take the person from their session cookie, and
// enrolling a factor is a browser-session operation only (never a CLI's or an agent's), so the console
// dispatches them through `auth.handler` with the request's own headers, as the SSO actions do for
// the SSO plugin. `auth.api` cannot know them statically (they are loaded through the ee/ seam), and
// the open-core boundary forbids importing ee/ to recover their types. In the community build the
// plugin is not mounted, the endpoints answer 404, and that is read as the feature being absent.
//
// TENANCY. `readSignInPolicy` reads the ADDRESSED organization (the actor the read router bound);
// no input names an organization, and its answer names the organization it is for
// (tests/integration/rpc-tenancy.shared.ts holds it to that). `readSecondFactorStatus` is the
// signed-in person's own and belongs to no organization.
//
// WHO A SECOND-FACTOR REQUIREMENT WOULD STEP UP (EDN-E9b, #8848) is answered only to a caller the PDP
// allows `member:manage_members` — the people who see the members page with its emails. Anyone else
// reads `wouldStepUp: null`: not an empty list, which would claim nobody is affected. It is computed
// as if a second factor were required (whether or not it is yet), so the same list answers "who is
// stepped up now" and "who would requiring it step up". Which factors count is the CURRENT policy's
// passkeys-only setting, unless the caller proposes one (`proposedPhishingResistantOnly`, #8656
// Q11): a change that turns passkeys-only on then lists the members who hold only an authenticator
// app, and one that turns it off no longer lists them, so the confirmation before a change names
// exactly who it steps up. The console's confirmation, `alethia sign-in-policy set` and MCP
// `get_sign_in_policy` all pass it the same way. It reads factor
// ROWS only — whether a confirmed `user_second_factor` and any `passkey` exist for a member — never a
// secret, a recovery code hash or a credential id. Active members only (a suspended member has no
// session to step up), and owners INCLUDED: an owner without a factor is why requiring one is refused
// (`OWNER_NEEDS_SECOND_FACTOR`).

import { and, eq, isNotNull } from "drizzle-orm";
import { headers } from "next/headers";
import { ActionRefusal } from "@/lib/actions/result";
import { auth } from "@/lib/auth";
import { UnauthorizedError } from "@/lib/auth/errors";
import { getPdp } from "@/lib/authz";
import { getEntitlements } from "@/lib/authz/entitlements";
import { authorizeQuiet } from "@/lib/authz/guard";
import { getAuthConfig } from "@/lib/config/auth";
import { getServiceDb } from "@/lib/db";
import { member, orgSignInPolicy, passkey, user, userSecondFactor } from "@/lib/db/schema";
import { query } from "@/lib/rpc/base";
import {
	SIGN_IN_STEP_UP_LIST_CAP,
	type SignInPolicyReadInput,
	signInPolicyReadInput,
	type SignInStepUpReason,
} from "@/lib/validations/sign-in-policy";

// ── The transport ─────────────────────────────────────────────────────────────────────────────

/** The session-policy module's endpoints, under the auth base path. */
export type SessionPolicyEndpoint =
	| "/alethia/second-factor/status"
	| "/alethia/second-factor/totp/enrol"
	| "/alethia/second-factor/totp/confirm"
	| "/alethia/second-factor/verify"
	| "/alethia/second-factor/recovery-codes"
	| "/alethia/second-factor/totp/remove";

/** The upsell an absent module answers with. */
export const SESSION_POLICY_UNAVAILABLE = "Second factors and session limits are part of a paid plan.";

/** A property of an unknown value, when it is an object that has it. */
function prop(value: unknown, key: string): unknown {
	return typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined;
}

/** A string property, or undefined. */
function stringProp(value: unknown, key: string): string | undefined {
	const found = prop(value, key);
	return typeof found === "string" ? found : undefined;
}

/**
 * Calls one session-policy endpoint as the signed-in person: a GET without `body`, a POST with one.
 * Answers the parsed JSON body. A refusal the module wrote comes back as an `ActionRefusal` with its
 * own sentence and code (`entitlement` for a plan refusal, carrying the capability; `conflict`
 * otherwise); no session is an `UnauthorizedError`; the module being absent (404) is an entitlement
 * refusal; any other failure is a plain Error, whose text never reaches the browser.
 */
export async function callSessionPolicyEndpoint(path: SessionPolicyEndpoint, body?: object): Promise<unknown> {
	// The caller's cookies (the module takes the person from the session) and origin; never the
	// length of the request being served, which is not this request's body.
	const forwarded = new Headers(await headers());
	forwarded.delete("content-length");
	if (body !== undefined) forwarded.set("content-type", "application/json");
	const origin = getAuthConfig().baseURL.replace(/\/+$/, "");
	const res = await auth.handler(
		new Request(`${origin}/api/auth${path}`, {
			method: body === undefined ? "GET" : "POST",
			headers: forwarded,
			body: body === undefined ? undefined : JSON.stringify(body),
		}),
	);
	const text = await res.text();
	let parsed: unknown = null;
	try {
		parsed = text ? JSON.parse(text) : null;
	} catch {
		parsed = null;
	}
	if (res.ok) return parsed;
	if (res.status === 401) throw new UnauthorizedError();
	if (res.status === 404) throw new ActionRefusal("entitlement", SESSION_POLICY_UNAVAILABLE, "requireSecondFactor");
	const code = stringProp(parsed, "code");
	const message = stringProp(parsed, "message");
	if (res.status < 500 && code && message) {
		if (code === "ENTITLEMENT_REQUIRED") {
			throw new ActionRefusal("entitlement", message, stringProp(parsed, "capability") ?? "requireSecondFactor");
		}
		throw new ActionRefusal("conflict", message, undefined, code);
	}
	throw new Error(`session-policy endpoint ${path} answered HTTP ${res.status}`);
}

// ── The reads ─────────────────────────────────────────────────────────────────────────────────

/** The organization's second-factor and session-lifetime policy, as the settings page shows it. */
export interface SignInPolicyView {
	requireSecondFactor: boolean;
	secondFactorPhishingResistantOnly: boolean;
	requireIdpMfaClaim: boolean;
	/** Absolute lifetime in minutes; null is the instance default. */
	sessionMaxAgeMinutes: number | null;
	/** Idle timeout in minutes; null is none. */
	sessionIdleMinutes: number | null;
}

/** What the settings page needs: the policy, what the plan allows, and whether the viewer may edit. */
export interface SignInPolicyBootstrap {
	/** The organization the policy is ADDRESSED to; a change the page makes targets it. */
	organizationId: string;
	policy: SignInPolicyView;
	/** The plan switches (Q35): the second-factor settings, and the lifetime settings. */
	entitlements: { requireSecondFactor: boolean; sessionPolicy: boolean };
	/** Only an active owner of a real organization changes the policy. */
	canEdit: boolean;
	/**
	 * Who requiring a second factor would step up, counted under the proposed passkeys-only setting
	 * when the read was given one and under the current one otherwise; null unless the caller may
	 * manage members.
	 */
	wouldStepUp: SignInStepUp | null;
	/**
	 * The instance's own session lifetime in minutes: what `sessionMaxAgeMinutes: null` means here.
	 * Read from the running auth server's configuration, never typed, so the page prints what this
	 * instance does (#8656 Q7).
	 */
	instanceSessionMaxAgeMinutes: number;
}

/** One member a second-factor requirement would step up. */
export interface SignInStepUpMember {
	userId: string;
	/** The member's display name; null when they never set one. */
	name: string | null;
	email: string;
	reason: SignInStepUpReason;
}

/** The members a second-factor requirement would step up: all of them counted, the first few named. */
export interface SignInStepUp {
	/** How many active members (owners included) would be stepped up. */
	count: number;
	/** The first {@link SIGN_IN_STEP_UP_LIST_CAP} of them, ordered by name then email then id. */
	members: SignInStepUpMember[];
}

/** An active member as the step-up read sees one: who they are, and which factors they hold. */
export interface StepUpCandidate {
	userId: string;
	name: string | null;
	email: string;
	/** A confirmed authenticator app. */
	totp: boolean;
	/** At least one passkey or security key. */
	passkey: boolean;
}

/** The policy of an organization with no row: every column's default. */
const DEFAULT_POLICY: SignInPolicyView = {
	requireSecondFactor: false,
	secondFactorPhishingResistantOnly: false,
	requireIdpMfaClaim: false,
	sessionMaxAgeMinutes: null,
	sessionIdleMinutes: null,
};

/** Orders members by display name, then email, then id, so a capped list is stable. */
function byNameThenEmail(a: SignInStepUpMember, b: SignInStepUpMember): number {
	const fold = (v: string | null) => (v ?? "").toLowerCase();
	return (
		fold(a.name).localeCompare(fold(b.name), "en") ||
		fold(a.email).localeCompare(fold(b.email), "en") ||
		a.userId.localeCompare(b.userId, "en")
	);
}

/**
 * Who requiring a second factor would step up, from the active members and the factors each holds.
 * A member with neither factor is `no_second_factor`; under `phishingResistantOnly`, one with an
 * authenticator app and no passkey is `not_phishing_resistant`. A member with a passkey is never
 * listed. Owners are listed like anyone else. Every one is counted; at most `cap` are named.
 */
export function stepUpOf(
	members: readonly StepUpCandidate[],
	phishingResistantOnly: boolean,
	cap: number = SIGN_IN_STEP_UP_LIST_CAP,
): SignInStepUp {
	const out: SignInStepUpMember[] = [];
	for (const m of members) {
		const { userId, name, email } = m;
		if (!m.totp && !m.passkey) out.push({ userId, name, email, reason: "no_second_factor" });
		else if (phishingResistantOnly && !m.passkey) out.push({ userId, name, email, reason: "not_phishing_resistant" });
	}
	out.sort(byNameThenEmail);
	return { count: out.length, members: out.slice(0, cap) };
}

/**
 * Organization `orgId`'s ACTIVE members with the factors each holds: whether a confirmed
 * authenticator app row and any passkey row exist. Reads the user ids of those rows and nothing else.
 */
async function stepUpCandidates(orgId: string): Promise<StepUpCandidate[]> {
	const db = getServiceDb();
	const active = and(eq(member.organizationId, orgId), eq(member.status, "active"));
	const [members, totpRows, passkeyRows] = await Promise.all([
		db
			.select({ userId: member.userId, name: user.name, email: user.email })
			.from(member)
			.innerJoin(user, eq(user.id, member.userId))
			.where(active),
		db
			.select({ userId: userSecondFactor.user_id })
			.from(userSecondFactor)
			.innerJoin(member, eq(member.userId, userSecondFactor.user_id))
			.where(and(active, isNotNull(userSecondFactor.verified_at))),
		db
			.select({ userId: passkey.userId })
			.from(passkey)
			.innerJoin(member, eq(member.userId, passkey.userId))
			.where(active),
	]);
	const totp = new Set(totpRows.map((r) => r.userId));
	const keys = new Set(passkeyRows.map((r) => r.userId));
	return members.map((m) => ({ ...m, totp: totp.has(m.userId), passkey: keys.has(m.userId) }));
}

/**
 * The instance's own absolute session lifetime, in whole minutes: the auth server's configured
 * `session.expiresIn` as Better Auth resolved it (its own default when the configuration sets none).
 */
export async function instanceSessionMaxAgeMinutes(): Promise<number> {
	const context = await auth.$context;
	return Math.round(context.sessionConfig.expiresIn / 60);
}

/**
 * The addressed organization's policy, its plan switches and whether the viewer is an owner who may
 * change it. `member:view`; who requiring a second factor would step up only with
 * `member:manage_members`, counted under `input.proposedPhishingResistantOnly` when it is given.
 * Read whatever the plan, because a lapsed plan keeps its policy enforced.
 */
export async function readSignInPolicy(input: SignInPolicyReadInput = {}): Promise<SignInPolicyBootstrap> {
	const actor = await authorizeQuiet("view", { type: "member" });
	const db = getServiceDb();
	const [[row], [owner], manages] = await Promise.all([
		db
			.select({
				requireSecondFactor: orgSignInPolicy.require_second_factor,
				secondFactorPhishingResistantOnly: orgSignInPolicy.second_factor_phishing_resistant_only,
				requireIdpMfaClaim: orgSignInPolicy.require_idp_mfa_claim,
				sessionMaxAgeMinutes: orgSignInPolicy.session_max_age_minutes,
				sessionIdleMinutes: orgSignInPolicy.session_idle_minutes,
			})
			.from(orgSignInPolicy)
			.where(eq(orgSignInPolicy.org_id, actor.orgId))
			.limit(1),
		db
			.select({ role: member.role })
			.from(member)
			.where(
				and(
					eq(member.organizationId, actor.orgId),
					eq(member.userId, actor.userId),
					eq(member.status, "active"),
				),
			)
			.limit(1),
		getPdp()
			.can(actor, "manage_members", { type: "member" })
			.then((d) => d.allowed),
	]);
	const entitlements = getEntitlements(actor);
	const policy = row ?? DEFAULT_POLICY;
	const countedPhishingResistantOnly =
		input.proposedPhishingResistantOnly ?? policy.secondFactorPhishingResistantOnly;
	return {
		organizationId: actor.orgId,
		policy,
		entitlements: { requireSecondFactor: entitlements.requireSecondFactor, sessionPolicy: entitlements.sessionPolicy },
		canEdit: actor.orgId !== actor.userId && (owner?.role.split(",").includes("owner") ?? false),
		wouldStepUp: manages ? stepUpOf(await stepUpCandidates(actor.orgId), countedPhishingResistantOnly) : null,
		instanceSessionMaxAgeMinutes: await instanceSessionMaxAgeMinutes(),
	};
}

/** The signed-in person's own factors, without any secret. */
export interface SecondFactorStatus {
	/** False in a build without the session-policy module: there is nothing to set up. */
	available: boolean;
	totp: { verified: boolean; recoveryCodesLeft: number; locked: boolean } | null;
	passkey: boolean;
}

/** A boolean property, or false. */
function boolProp(value: unknown, key: string): boolean {
	return prop(value, key) === true;
}

/**
 * The signed-in person's factors: their authenticator app (confirmed or not, the recovery codes
 * left, whether it is locked) and whether they hold a passkey. Exported for a server component on a
 * page outside an organization (the step-up screens).
 */
export async function readSecondFactorStatus(): Promise<SecondFactorStatus> {
	let body: unknown;
	try {
		body = await callSessionPolicyEndpoint("/alethia/second-factor/status");
	} catch (error) {
		if (error instanceof ActionRefusal && error.kind === "entitlement") {
			return { available: false, totp: null, passkey: false };
		}
		throw error;
	}
	const totp = prop(body, "totp");
	const left = prop(totp, "recoveryCodesLeft");
	return {
		available: true,
		totp:
			typeof totp === "object" && totp !== null
				? {
						verified: boolProp(totp, "verified"),
						recoveryCodesLeft: typeof left === "number" ? left : 0,
						locked: boolProp(totp, "locked"),
					}
				: null,
		passkey: boolProp(body, "passkey"),
	};
}

/**
 * The second factor and session policy reads: `policy`, which answers `member:view` for the
 * addressed organization, and takes an optional proposed passkeys-only setting to count the step-up
 * list under. The person's own factors are not a procedure here: the step-up screens read them on
 * the server through {@link readSecondFactorStatus}, and the account dialog reads the module's own
 * status endpoint from the browser (components/account/security/factor-reads.ts). Which of the
 * person's organizations require a factor is `account.secondFactorRequirements`
 * (lib/rpc/procedures/account.ts).
 */
export const signInPolicyRouter = {
	policy: query.input(signInPolicyReadInput).handler(({ input }) => readSignInPolicy(input ?? {})),
};
