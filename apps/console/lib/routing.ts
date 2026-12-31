// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// C2 slug routing — the single source of truth for the Vercel-style drilldown URLs
// `/{org}/{project}/{env}`. Every link/navigation builds its href from these so
// the path shape changes in one place. The personal (no-org) scope uses the reserved
// `~` segment, which the `[org]` layout maps back to the user's personal scope.

import { AUTH_ALIAS_SEGMENTS } from "@/lib/auth/auth-routes";
import { DEAD_PATH_SEGMENTS } from "@/lib/dead-paths";
import { MARKETING_RESERVED_SEGMENTS } from "@/lib/marketing-zone";
import { PUBLIC_SHORT_PATH_SEGMENTS } from "@/lib/public-short-paths";

/** Reserved org segment for the personal (no organization) scope. */
export const PERSONAL_ORG_SLUG = "~";

/** Console route shadows + sibling apps (docs/news) that aren't owned by the marketing
 * zone. The marketing-owned segments (`pricing`, `enterprise`, `contact`, the legal
 * pages, `mkt-assets`, …) are NOT listed here — they're derived from
 * marketing-zones.json (see RESERVED_SLUGS) so they can never drift from the routing. */
const STATIC_RESERVED_SLUGS = [
	PERSONAL_ORG_SLUG,
	"dashboard",
	// The legacy approval link (`app/(private)/approvals/[id]/route.ts`, AGT-L2 G1).
	"approvals",
	"auth",
	"api",
	"start",
	"cli",
	"invites",
	"_next",
	// The news app is served at /news. Its old address, /blog, is reserved by lib/dead-paths.ts.
	"news",
	"docs",
	// PostHog reverse-proxy path (next.config.ts rewrites /ingest/* → eu.i.posthog.com). The rewrites
	// only match a subpath, so reserve the bare segment too — no org can be slugged `ingest`.
	"ingest",
	// THE `(public)` ROUTES, which were missing (#4133). Five top-level console routes were absent
	// from this list for as long as it has existed: an org could be minted shadowing `/login`, and
	// — the reason they were found — anything reading the first path segment as an org slug read
	// `accept-terms` as one. `(private)/layout.tsx` redirects EVERY private route to /accept-terms
	// while a Terms version is unaccepted, so that particular omission is the difference between a
	// legal version bump and a console with no way back into it.
	//
	// `check:marketing-routes` now fails when a top-level console route is not listed here, so the
	// next route added cannot repeat this. `auth`, `invites` and `start` were already present.
	"accept-terms",
	"login",
	"onboarding",
	"signup",
	"sso",
	// The gift and guest-pass links and the typed-code page (#8003): `/gift/{code}`,
	// `/pass/{code}`, `/redeem`. Their server actions read the tenant from the session, which only
	// holds while the first segment is not taken for an org slug.
	"gift",
	"pass",
	"redeem",
	// The sign-in policy's step-up screens (`/step-up/sso`, EDN-E5-UI #8650; the other three are
	// EDN-E9-UI's, lib/auth/step-up.ts `STEP_UP_PATHS`). An org slugged `step-up` would shadow them,
	// and the gate would send its own members to that org's page instead of the screen.
	"step-up",
	// Where a card payment returns after a full-page 3-D Secure redirect (`/checkout/return`,
	// lib/billing/checkout-return.ts).
	"checkout",
	// Next metadata convention routes are static top-level paths too. Keep these reserved so
	// an organization cannot be minted with a slug that shadows the metadata asset.
	"icon",
	"apple-icon",
	// `app/favicon.ico` (web#104). The route checker reads the file's stem as the segment; a
	// `favicon` org slug would sit beside the asset and read as one.
	"favicon",
	"opengraph-image",
	"twitter-image",
	"manifest",
];

/** Org-segment values that must never be a real org slug — the static console/sibling
 * shadows plus the marketing zone's owned segments derived from marketing-zones.json. A path
 * added to marketing-zones.json is reserved automatically; scripts/check-marketing-routes.mjs
 * guards the rest of the chain (the marketing app/ routes + the Caddy mirror). */
export const RESERVED_SLUGS = new Set([
	...STATIC_RESERVED_SLUGS,
	// The auth pages' other spellings (`/sign-up`, `/register`, …): redirected to `/signup` and
	// `/login` by next.config.ts, so an org slugged after one could never be reached.
	...AUTH_ALIAS_SEGMENTS,
	// The short public addresses (`/evidence`, `/compare`, …): redirected by next.config.ts to the
	// pages they name (lib/public-short-paths.ts), so an org slugged after one could never be reached.
	...PUBLIC_SHORT_PATH_SEGMENTS,
	// The addresses proxy.ts answers 404 (`/services`, `/careers`, …), so an org slugged after one
	// could never be reached (lib/dead-paths.ts).
	...DEAD_PATH_SEGMENTS,
	...MARKETING_RESERVED_SEGMENTS,
]);

/** The sentence for an org slug a console route or sibling app owns. The create-a-team sheet, the
 * Settings slug rename and the server-side organization hooks (ee/) all say exactly this, so a
 * refusal reads the same whichever of them caught it. */
export const ORG_SLUG_RESERVED_MESSAGE = "That slug is reserved — try another.";

/** The machine-readable code the organization hooks attach to that refusal, so a client can tell
 * "reserved" from "taken" without matching on the sentence. */
export const ORG_SLUG_RESERVED_CODE = "ORGANIZATION_SLUG_RESERVED";

/** A reserved-slug refusal: the code a client branches on and the sentence it shows. */
export interface OrgSlugRefusal {
	code: typeof ORG_SLUG_RESERVED_CODE;
	message: string;
}

/**
 * Why `slug` cannot be an organization's slug because a console route, the marketing zone or a
 * sibling app owns that first path segment — or `null` when nothing reserves it.
 *
 * Normalized the way every slug check here normalizes (trim + lowercase), so `Docs` is refused like
 * `docs`: a URL segment is matched case-insensitively by nobody, but a slug stored as `Docs` would
 * still be one keystroke from shadowing `/docs`. This answers RESERVED only; whether another org
 * already holds the slug is a database question and is answered where the database is.
 */
export function reservedOrgSlugRefusal(slug: string): OrgSlugRefusal | null {
	return RESERVED_SLUGS.has(slug.trim().toLowerCase())
		? { code: ORG_SLUG_RESERVED_CODE, message: ORG_SLUG_RESERVED_MESSAGE }
		: null;
}

/** `/{org}` — org overview (its projects). */
export function orgHref(orgSlug: string): string {
	return `/${orgSlug}`;
}

/** `/{org}/~/{sub}` — an org-global page (jobs, runners, settings/…). The `~`
 * segment separates org-global routes from the `/{org}/{project}` project drilldown. */
export function globalHref(orgSlug: string, sub: string): string {
	return `/${orgSlug}/~/${sub}`;
}

/** `/{org}/~/jobs/{id}` — one job's page: its log, its outcome and whatever it is waiting on. The jobs
 * LIST has no `job` filter, so a `job` query parameter on it landed on every job in the organization. */
export function jobDetailHref(orgSlug: string, jobId: string): string {
	return globalHref(orgSlug, `jobs/${encodeURIComponent(jobId)}`);
}

/** `/{org}/{project}` — a project's home. Targets the project's default view (**Architecture**, the
 * design canvas) directly rather than the bare `/{org}/{project}`. The bare URL still works (its page
 * server-`redirect()`s to architecture) for direct / deep-link hits, but in-app navigation goes
 * straight to the final URL so Next's client Router never has to process a redirect mid-navigation —
 * that mid-nav redirect is what threw "Rendered more hooks than during the previous render" on soft
 * clicks (a hard reload was fine because the redirect is then a plain server 307). */
export function projectHref(orgSlug: string, projectSlug: string): string {
	return `/${orgSlug}/${projectSlug}/architecture`;
}

/** `/{org}/{project}/{sub}` — a project-scoped global page (jobs, clusters, usage,
 * environments), the project analogue of `globalHref`. `sub` is reserved
 * (RESERVED_PROJECT_CHILD_SLUGS) so it never collides with an environment name. */
export function projectGlobalHref(
	orgSlug: string,
	projectSlug: string,
	sub: string,
): string {
	return `/${orgSlug}/${projectSlug}/${sub}`;
}

/** `/{org}/{project}/settings/{sub}` — a project-scoped settings page (context-aware mirror
 * of the org `~/settings`). The literal `settings` segment is reserved per-project (see
 * RESERVED_PROJECT_CHILD_SLUGS) so it never collides with an environment name. */
export function projectSettingsHref(
	orgSlug: string,
	projectSlug: string,
	sub: string,
): string {
	return `/${orgSlug}/${projectSlug}/settings/${sub}`;
}

/** Literal path segments that live directly under `/{org}/{project}` and therefore shadow an
 * environment name — the project-scoped pages (settings + the project nav subs). A project slug
 * must also never be `~` (the org-global scope). `createProject` / `addEnvironment` feed these to
 * `pickFreeSlug` / name validation so generated slugs and env names skip them. */
export const RESERVED_PROJECT_CHILD_SLUGS = [
	"architecture",
	"settings",
	"jobs",
	"clusters",
	"usage",
	"environments",
];

/** `/{org}/{project}/architecture?environment_id={id}` — the project's Architecture (design canvas)
 * view focused on a specific environment. The environment lives in a query param (not a path
 * segment) so switching envs updates the active view in place; it carries the env id (stable across
 * renames). Architecture is the project's default view — the bare `/{org}/{project}` redirects here. */
export function envHref(
	orgSlug: string,
	projectSlug: string,
	environmentId: string,
): string {
	return `/${orgSlug}/${projectSlug}/architecture?environment_id=${encodeURIComponent(environmentId)}`;
}

/**
 * The environment's Architecture view with its settings already open on the rail — the one place
 * the console offers Destroy for an environment (`DestroyEnvironmentZone`, at the foot of the
 * settings' Configure tab). A link that promises a destroy goes here, not to {@link envHref}: the
 * bare board shows no destroy control until the settings are opened, so a FAILED environment's
 * "Open … to destroy it" used to land somewhere with no way to do what it said (#9286).
 * `card=env-settings` is the board's deep-link grammar (`card-param.tsx`).
 */
export function envDestroyHref(
	orgSlug: string,
	projectSlug: string,
	environmentId: string,
): string {
	return `${envHref(orgSlug, projectSlug, environmentId)}&card=env-settings`;
}

/**
 * `/{org}/~/clusters/{id}` — one cluster's record, its own page (clusters design 2026-12-29). The
 * page reads the cluster by id (`clusters.detail`), so the link opens it whichever page of the list
 * its row is on. An old `?selected={id}` link to the list redirects here.
 */
export function clusterHref(orgSlug: string, clusterId: string): string {
	return `${globalHref(orgSlug, "clusters")}/${encodeURIComponent(clusterId)}`;
}

/**
 * `/{org}/~/evidence?env={environmentId}&open=receipt` — the Evidence page with one environment
 * selected and its Receipt window open (the page's `env` and `open` params, evidence-url.ts; `env`
 * takes an environment id as well as the page's own `project/environment` form).
 */
export function evidenceReceiptHref(orgSlug: string, environmentId: string): string {
	return `${globalHref(orgSlug, "evidence")}?env=${encodeURIComponent(environmentId)}&open=receipt`;
}

/**
 * Picks a slug that doesn't collide with `taken` by appending `-2`, `-3`, …
 * (used by createZone / createProject to keep the per-scope unique constraints). The base is cut
 * so that base and suffix together stay within the 63-character slug limit.
 */
export function pickFreeSlug(
	base: string,
	taken: (string | null)[],
): string {
	const used = new Set(taken.filter((s): s is string => !!s));
	if (!used.has(base)) return base;
	/** `base` with the suffix for `n`, the base cut (and any dash the cut exposes trimmed) to fit 63. */
	const candidate = (n: number) => {
		const suffix = `-${n}`;
		return `${base.slice(0, PICK_FREE_SLUG_MAX - suffix.length).replace(/-+$/, "")}${suffix}`;
	};
	let n = 2;
	while (used.has(candidate(n))) n++;
	return candidate(n);
}

/** The slug limit `pickFreeSlug` keeps a suffixed slug within (DNS-1123 label, `SLUG_MAX_LENGTH`). */
const PICK_FREE_SLUG_MAX = 63;
