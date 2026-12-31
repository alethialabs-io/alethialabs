// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// E2E — Navigation shell, negative / not-found paths. Unknown routes under a *valid* org (an
// unknown project slug, an unknown project sub-page, an unknown org-global sub) and an unknown org
// slug entirely. All resolve to the branded ErrorState — never a redirect to /login for an
// authenticated user, and never a leaked 500.
//
// THREE DIFFERENT 404s, AND THE DIFFERENCES ARE LOAD-BEARING. Each test below states which one it
// is driving, because a positive assertion on any of them passes on another the moment somebody
// edits its copy.
//
// SINCE #7875 THEY ALL SAY THE SAME HEADING. Every 404 is the signed-off form — `[ 404 ]`,
// "Nothing here.", then a SPECIFIC reason line — so the heading tells them apart no longer and the
// REASON LINE is what each test below asserts, exactly. A regex on the heading would now pass on
// every one of the three; that is the trap this paragraph exists to keep anyone out of.
//
//   · an unknown ORG slug is thrown by `[org]/layout.tsx`, which is OUTSIDE the boundary
//     `[org]/not-found.tsx` provides (Next hands a segment's not-found.tsx to the LayoutRouter for
//     that segment's CHILDREN slot), so it is answered FULL PAGE by `(private)/not-found.tsx` —
//     "This organization doesn't exist, or you don't have access to it.", with no shell behind it;
//   · an unknown PROJECT slug is answered IN-SHELL by `[org]/[project]/not-found.tsx` (#3880) —
//     "This project doesn't exist in <org>, or you don't have access to it.", whose way out is the
//     org's project list rather than the app root;
//   · `[org]/not-found.tsx` is the org-level FALLBACK for anything below `[org]` with no nearer
//     boundary. THIS FILE DRIVES NOTHING THAT REACHES IT, and saying so is the point: the only
//     `notFound()` calls below `[org]` today are in `[project]/**` and `~/support/cases/[id]`, and
//     both have their own nearer boundary. Its copy is generic on purpose, so a test that asserted
//     it here would in fact be measuring whichever boundary really answered.
//
// THE FIRST DRAFT OF THIS FILE GOT THAT WRONG, and the way it got it wrong is worth keeping. It
// asserted a "Go home" action on the unknown-project 404 — because `[org]/not-found.tsx`'s own
// header names "a project slug that does not resolve" as one of the throws that arrive at it. That
// sentence has been false since #3880 added the project boundary. The tree was read, the comment
// was believed, and the run said "Project not found … All projects" (the project 404's heading
// before #7875).
//
// WHAT #4267 CHANGED HERE. The way out of a 404 is reachable as a LINK on every boundary this file
// drives. Each always rendered an `<a href>`, but base-ui's Button stamps `role="button"` on any
// non-native render (`use-button/useButton.js` merges `{role: "button"}` when `nativeButton` is
// false), so the only way off the page announced itself as a button and
// `getByRole("link", …)` could not find it at all.
//
// THIS FILE IS NOT THE ONLY INSTRUMENT. The layout boundary-escape invariant in
// `scripts/check-route-states.mjs` is a required check and watches the same mechanism statically;
// before the release gate the `qa` project ran nowhere in CI, so this file sat green-by-absence
// while a bad org slug rendered the root "Page not found" for months (#3891).
//
// The reason lines are written out here rather than imported: this file asserts what a USER reads,
// and importing the copy from the page would make a reworded page pass by construction.
//
// Run (self-check):
//   REUSE_AUTH=1 E2E_BASE_URL=http://localhost:3100 DEV_CONSOLE_LOG=/tmp/alethia-qa-console.log \
//     E2E_WORKERS=1 E2E_RETRIES=1 npx playwright test e2e/flows/navigation-shell.negative.spec.ts

import { test, expect } from "../fixtures/qa";

/** `(private)/not-found.tsx`'s reason line — the ORG 404. */
const ORG_REASON = "This organization doesn't exist, or you don't have access to it.";

/** `app/not-found.tsx`'s reason line — the ROOT 404, which a bad org slug rendered before #3891. */
const ROOT_REASON = "There's no page at this address. The link may be out of date, or the page has moved.";

/** `[org]/[project]/not-found.tsx`'s reason line for an org — the PROJECT 404, naming the org it looked in. */
function projectReason(orgSlug: string): string {
	return `This project doesn't exist in ${orgSlug}, or you don't have access to it.`;
}

test.describe("Navigation shell — unknown routes (404)", () => {
	test("an unknown project slug renders the PROJECT 404, which names the project", async ({ owner }) => {
		await owner.page.goto(`/${owner.orgSlug}/does-not-exist-${Date.now()}`);
		await expect(owner.page.getByText("404", { exact: true })).toBeVisible({ timeout: 20_000 });
		// `[org]/[project]/not-found.tsx` (#3880), NOT the org-level fallback. The distinction is
		// the whole finding of this file's first run: the reason line here names the resource that
		// is actually missing, and asserting the shared "Nothing here." heading alone would pass on
		// a regression that deleted this boundary. Exact text, so the fallback's line cannot match.
		await expect(owner.page.getByText(projectReason(owner.orgSlug), { exact: true })).toBeVisible();
		await expect(owner.page.getByRole("heading", { name: "Nothing here.", exact: true })).toBeVisible();
		await expect(owner.page).not.toHaveURL(/\/login/);
	});

	test("it is answered INSIDE the shell — the org resolved, so the sidebar is still there", async ({ owner }) => {
		// The variant matters: `[org]/not-found.tsx` renders the compact in-content ErrorState, not
		// the `fullPage` one, precisely because the org DID resolve. A full-page panel painted
		// inside the dashboard chrome is the defect this asserts against.
		await owner.page.goto(`/${owner.orgSlug}/does-not-exist-${Date.now()}`);
		await expect(owner.page.getByText("404", { exact: true })).toBeVisible({ timeout: 20_000 });
		await expect(owner.page.getByRole("complementary")).toBeVisible();
	});

	test("an unknown project sub-page also 404s", async ({ owner }) => {
		await owner.page.goto(`/${owner.orgSlug}/does-not-exist-${Date.now()}/jobs`);
		await expect(owner.page.getByText("404", { exact: true })).toBeVisible({ timeout: 20_000 });
		await expect(owner.page).not.toHaveURL(/\/login/);
	});

	test("an unknown org-global (~) sub-page 404s", async ({ owner }) => {
		await owner.page.goto(`/${owner.orgSlug}/~/no-such-page-${Date.now()}`);
		await expect(owner.page.getByText("404", { exact: true })).toBeVisible({ timeout: 20_000 });
		await expect(owner.page).not.toHaveURL(/\/login/);
	});

	test("an unknown org slug renders the non-leaky ORG 404, not the root one", async ({ owner }) => {
		await owner.page.goto(`/e2e-no-such-org-${Date.now()}`);
		await expect(owner.page.getByText(ORG_REASON, { exact: true })).toBeVisible({
			timeout: 20_000,
		});
		await expect(owner.page.getByRole("heading", { name: "Nothing here.", exact: true })).toBeVisible();
		await expect(owner.page.getByRole("link", { name: /go home/i })).toBeVisible();
		// AND NOT the root app/not-found.tsx, which is what actually rendered before #3891. Its
		// reason line is its own — so a positive assertion on the org copy alone passes on the
		// wrong page the moment somebody rewords a line. Both halves are asserted for that reason.
		// The root 404 offers "Sign in" only to a signed-out visitor (first-run design 2026-12-29),
		// so for this signed-in owner the reason line is what tells the two apart; the absent Sign
		// in link still holds on both and is kept as the no-"you were signed out" check.
		await expect(owner.page.getByText(ROOT_REASON, { exact: true })).toHaveCount(0);
		await expect(owner.page.getByRole("link", { name: /sign in/i })).toHaveCount(0);
		await expect(owner.page).not.toHaveURL(/\/login/);
	});

	test("the org 404 is FULL PAGE — there is no shell behind an org that did not resolve", async ({ owner }) => {
		// The mirror of the in-shell assertion above, and the reason the two boundaries cannot be
		// merged: with no resolved org there is no id to render the dashboard chrome with, so the
		// sidebar landmark must be absent here and present there.
		await owner.page.goto(`/e2e-no-such-org-${Date.now()}`);
		await expect(owner.page.getByText(ORG_REASON, { exact: true })).toBeVisible({
			timeout: 20_000,
		});
		await expect(owner.page.getByRole("complementary")).toHaveCount(0);
	});

	test("the way out of the project 404 is a LINK, and it lands on the org's projects", async ({ owner }) => {
		await owner.page.goto(`/${owner.orgSlug}/does-not-exist-${Date.now()}`);
		// Scoped to `main`: the topbar's project switcher is also named "All projects", and it is
		// a button. The one being measured is the 404's own action.
		const out = owner.page.getByRole("main").getByRole("link", { name: "All projects", exact: true });
		await expect(out).toBeVisible({ timeout: 20_000 });
		await out.click();
		await owner.page.waitForURL(new RegExp(`/${owner.orgSlug}(\\?|$)`), { timeout: 20_000 });
		await expect(owner.page).not.toHaveURL(/\/login/);
	});
});

test.describe("Navigation shell — addresses nothing is served at (lib/dead-paths.ts)", () => {
	test("a dead address is the root 404 page with status 404, signed out and signed in", async ({ page, owner }) => {
		// Asserted on the built app because the page comes from Next's own not-found route: the unit
		// test sees the proxy's rewrite, not what is rendered for it.
		for (const visitor of [page, owner.page]) {
			const response = await visitor.goto("/services");
			expect(response?.status()).toBe(404);
			expect(response?.headers()["x-robots-tag"]).toBe("noindex");
			await expect(visitor.getByText(ROOT_REASON, { exact: true })).toBeVisible({ timeout: 20_000 });
			await expect(visitor).toHaveURL(/\/services$/);
		}
	});
});
