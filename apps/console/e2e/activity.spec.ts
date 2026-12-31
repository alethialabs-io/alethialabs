// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// E2E: the Settings → Activity feed for a BRAND-NEW org. Asserts the page-level wiring on a fresh
// authed org: the reusable filter bar renders, CSV export is not drawn on a fresh (Hobby) plan, and
// selecting a server-side filter drives a refetch — narrowing to denials, which an org created
// seconds ago has none of, lands on the empty state.
//
// The FILTER STANDARD itself — that all five `ActivityFilters` keys (search, actorIds,
// projectIds, eventTokens, range) round-trip through the URL in both directions —
// is `e2e/flows/agent-usage-activity.spec.ts`'s, because it needs seeded members and projects to
// select. What this file owns is the fresh-org half: a filter bar with nothing behind it still
// filters, and still says so.
//
// Note: the bold actor/target rendering and the "Load more" trigger need seeded rows, so they
// are covered by the unit tests (tests/components/activity-feed.test.tsx) rather than here.
//
// Ask for the filter bar's search box BY ROLE, never `getByPlaceholder`/`getByLabel` (#5785, the
// same defect #5777 hit on connectors.spec.ts). A full-page load can leave the server's copy of a
// streamed Suspense segment in the DOM as `<div hidden id="S:n">` until React's segment script
// removes it. `getByPlaceholder` matches that hidden copy too, so an assertion landing in the window
// fails strict mode with "resolved to 2 elements". Role queries leave out `hidden` subtrees — which
// is also what a person and a screen reader get: one search box.
//
// Run locally with `pnpm dev:up` + `pnpm -C apps/console run test:e2e`.

import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures/auth";
import { untilFilterBarHydrated } from "./helpers/hydration";

/** The feed's search box: the visible, accessible one, never a hidden streamed copy. */
function searchBox(page: Page) {
	// `FilterSearch` (packages/ui/src/filter-search.tsx) names the input by its placeholder.
	return page.getByRole("textbox", { name: "Search events…", exact: true });
}

test.describe("Activity page (a brand-new org)", () => {
	test("renders the filter bar and draws no export on a fresh plan", async ({
		authedPage: page,
		orgSlug,
	}) => {
		await page.goto(`/${orgSlug}/~/settings/activity`);

		// The reusable filter bar the user liked: one range control, and "Event type".
		await expect(searchBox(page)).toBeVisible();
		await untilFilterBarHydrated(page, /^event type$/i);
		await expect(page.getByRole("button", { name: /^Last 7 days$/i })).toHaveCount(1);
		await expect(page.getByRole("button", { name: "Date range", exact: true })).toHaveCount(0);

		// CSV export is Enterprise-only; on a fresh Hobby org it is not drawn at all (2026-12-31
		// design, Δ5: the Streaming card is the page's one upsell and names export).
		await expect(page.getByRole("button", { name: /export csv/i })).toHaveCount(0);
	});

	// The #5777 race, made deterministic: put a server-shaped copy of the search box in a hidden
	// `S:` segment, exactly as React leaves one while a streamed segment waits to be removed, and the
	// locator must still resolve to the one box a person can see. `getByPlaceholder` fails this.
	test("a hidden streamed copy of the feed does not make the search box ambiguous", async ({
		authedPage: page,
		orgSlug,
	}) => {
		await page.goto(`/${orgSlug}/~/settings/activity`);
		await expect(searchBox(page)).toBeVisible();
		await page.evaluate(() => {
			const segment = document.createElement("div");
			segment.hidden = true;
			segment.id = "S:5785";
			const copy = document.createElement("input");
			copy.setAttribute("aria-label", "Search events…");
			copy.placeholder = "Search events…";
			segment.appendChild(copy);
			document.body.appendChild(segment);
		});
		await expect(searchBox(page)).toBeVisible();
		await searchBox(page).fill("nothing-matches-this");
		await expect(searchBox(page)).toHaveValue("nothing-matches-this");
	});

	test("narrowing to denials drives a server refetch to the empty state", async ({
		authedPage: page,
		orgSlug,
	}) => {
		await page.goto(`/${orgSlug}/~/settings/activity`);
		await expect(searchBox(page)).toBeVisible();
		// VISIBLE IS NOT INTERACTIVE (e2e/helpers/hydration.ts): the click below opens a dialog, and a
		// click on the server's markup before the bar hydrates is dropped. Since #6114 the shell paints
		// from the layout's seed and does more before the page's boundary hydrates, so the window this
		// test used to win by timing is one it lost on all four attempts in #6193's gate. Wait until the bar is live.
		await untilFilterBarHydrated(page, /^event type$/i);

		// Open the event-type dialog and keep only denials — a fresh org has none. Every option is
		// visible at once (no collapsed groups), and the pick is a draft until the primary button
		// applies it, which says what it will show.
		await page.getByRole("button", { name: /^event type$/i }).click();
		const dialog = page.getByRole("dialog", { name: "Filter by event type" });
		await dialog.getByRole("button", { name: /^Denied\b/ }).click();
		await dialog.getByRole("button", { name: "Show 1 event type", exact: true }).click();
		await expect(dialog).toHaveCount(0);

		// The token reached the URL (the store's own contract) AND the feed refetched to nothing.
		// Both, because either alone is satisfiable without the other: a filter that never leaves
		// the client still empties an empty feed, and a URL that updates without a refetch is the
		// bug the standard's server half exists to prevent.
		await expect(page).toHaveURL(/[?&]eventTokens=result%3Adeny\b/, { timeout: 15_000 });
		await expect(page.getByText(/no activity matches these filters/i)).toBeVisible({
			timeout: 30_000,
		});
	});
});
