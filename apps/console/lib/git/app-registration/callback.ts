// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// What the registration callback DOES, apart from HTTP (GIT-G8, #6882). GitHub sends the admin to
// `GITHUB_APP_PATHS.manifestRedirect` with `?code=…&state=…` after they click Create GitHub App; the
// route (app/api/git/app-registration/callback/route.ts) authenticates them and calls this.
//
// THE ORDER IS THE SECURITY ARGUMENT, so it is fixed here and nowhere else:
//   1. the query carries a code and a state — else `bad_request`;
//   2. the state is one this console issued, to THIS person, unredeemed and under an hour old
//      (state.ts) — else `state_invalid`, `state_used` or `state_expired`;
//   3. that person is an instance admin NOW, re-read from `ALETHIA_INSTANCE_ADMINS` and their
//      verified email — else `not_admin`. A link forwarded to someone else stores nothing here;
//   4. the state is redeemed (one conditional UPDATE) — losing that race is `state_used`;
//   5. only then is the code exchanged (conversion.ts) — a failure is `exchange_failed`;
//   6. the App is stored, unless one already is — `already_registered`, naming the App just made so
//      it can be deleted on GitHub.
// The deployment is checked before any of it: the hosted service's App is configuration, never a
// registration, so its callback answers `bad_request` and exchanges nothing.
//
// WHAT A REFUSAL DOES NOT DO. GitHub has already created the App when it sends the person here,
// and a refusal before step 5 leaves the one-time code unexchanged: it stays good at GitHub until the
// hour is up, for whoever holds it, and it travels in this URL. This console stores nothing on a
// refusal, but it cannot un-create the App or void the code — which is why the sheet tells the admin
// to delete an App GitHub made and this console did not keep.
//
// No outcome carries a key or a secret: only the outcome, the return slug, and — for
// `already_registered` — the discarded App's public slug and owner.

import { deploymentMode } from "@/lib/billing/config";
import type { FetchLike } from "@/lib/git/github-app/api";
import { type ConvertedApp, convertManifestCode, isManifestCode } from "./conversion";
import { isInstanceAdmin } from "./instance-admins";
import {
	decodeRegistrationState,
	readRegistrationState,
	redeemRegistrationState,
	registrationStateProblem,
} from "./state";
import { type RegistrationSummary, storeRegistration } from "./store";

/**
 * How a registration callback ended. The sheet says one sentence for each (the canvas's "Back from
 * GitHub" board).
 */
export const REGISTRATION_OUTCOMES = [
	"created",
	"state_expired",
	"state_used",
	"state_invalid",
	"not_admin",
	"already_registered",
	"exchange_failed",
	"bad_request",
] as const;

/** One of {@link REGISTRATION_OUTCOMES}. */
export type RegistrationOutcome = (typeof REGISTRATION_OUTCOMES)[number];

/** Whether a query value is a registration outcome; the sheet reads it back from its address. */
export function isRegistrationOutcome(value: string | null): value is RegistrationOutcome {
	return REGISTRATION_OUTCOMES.some((o) => o === value);
}

/** The result of {@link completeRegistrationCallback}. */
export interface RegistrationCallbackResult {
	outcome: RegistrationOutcome;
	/** The org slug the setup was started from, when the state named one. */
	returnSlug: string | null;
	/** The stored registration, for `created`. */
	registration?: RegistrationSummary;
	/** The App GitHub created and this console did NOT keep, for `already_registered`. */
	discarded?: { slug: string; ownerLogin: string; ownerType: "organization" | "user" };
}

/** What the callback can be given instead of the real thing, for a test. */
export interface RegistrationCallbackDeps {
	fetchImpl?: FetchLike;
	isAdmin?: (userId: string) => Promise<boolean>;
	readState?: typeof readRegistrationState;
	redeem?: typeof redeemRegistrationState;
	convert?: (code: string, fetchImpl?: FetchLike) => ReturnType<typeof convertManifestCode>;
	store?: (app: ConvertedApp, userId: string) => ReturnType<typeof storeRegistration>;
	decode?: (state: string | null) => string | null;
	hosted?: () => boolean;
	now?: Date;
}

/**
 * Runs the callback for the signed-in `userId` and returns how it ended. Throws only for a bug or a
 * database failure; every refusal is an outcome.
 */
export async function completeRegistrationCallback(
	query: { code: string | null; state: string | null },
	userId: string,
	deps: RegistrationCallbackDeps = {},
): Promise<RegistrationCallbackResult> {
	const now = deps.now ?? new Date();
	if ((deps.hosted ?? (() => deploymentMode() === "hosted"))()) return { outcome: "bad_request", returnSlug: null };
	if (!isManifestCode(query.code) || !query.state) return { outcome: "bad_request", returnSlug: null };

	const id = (deps.decode ?? ((s: string | null) => decodeRegistrationState(s)))(query.state);
	const row = id === null ? null : await (deps.readState ?? readRegistrationState)(id);
	const problem = registrationStateProblem(row, userId, now);
	// A state that is not this person's says nothing about where it came from.
	if (problem === "state_invalid" || row === null) return { outcome: "state_invalid", returnSlug: null };
	const returnSlug = row.return_slug;
	if (problem) return { outcome: problem, returnSlug };

	if (!(await (deps.isAdmin ?? isInstanceAdmin)(userId))) return { outcome: "not_admin", returnSlug };
	if (!(await (deps.redeem ?? redeemRegistrationState)(row.id, now))) return { outcome: "state_used", returnSlug };

	const converted = await (deps.convert ?? convertManifestCode)(query.code, deps.fetchImpl);
	if (!converted.ok) return { outcome: "exchange_failed", returnSlug };

	const stored = await (deps.store ?? storeRegistration)(converted.app, userId);
	if (!stored.stored) {
		return {
			outcome: "already_registered",
			returnSlug,
			discarded: { slug: converted.app.slug, ownerLogin: converted.app.ownerLogin, ownerType: converted.app.ownerType },
		};
	}
	return { outcome: "created", returnSlug, registration: stored.registration };
}

/** Where every outcome lands: the GitHub connector's sheet on the org the setup started from. */
export const REGISTRATION_RETURN_FALLBACK = "/dashboard";

/** A GitHub App slug as this console will put it in a query: lower-case letters, digits and hyphens. */
const APP_SLUG = /^[a-z0-9][a-z0-9-]{0,99}$/;

/**
 * The relative `Location` for a result: `/<slug>/~/connectors?connect=github&github_app_registration=<outcome>`
 * (plus `discarded_app=<slug>` for `already_registered`), or the dashboard when the state named no
 * org. Relative, because the request host is internal behind the tunnel.
 */
export function registrationReturnLocation(result: Pick<RegistrationCallbackResult, "outcome" | "returnSlug" | "discarded">): string {
	const params = new URLSearchParams({ github_app_registration: result.outcome });
	if (result.discarded && APP_SLUG.test(result.discarded.slug)) params.set("discarded_app", result.discarded.slug);
	if (!result.returnSlug) return `${REGISTRATION_RETURN_FALLBACK}?${params.toString()}`;
	return `/${encodeURIComponent(result.returnSlug)}/~/connectors?connect=github&${params.toString()}`;
}
