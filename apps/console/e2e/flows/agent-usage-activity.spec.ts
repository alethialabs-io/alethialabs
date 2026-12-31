// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// E2E — the "insights" surfaces of the console, none of which need a real AI/runner round-trip:
//   • the AGENT, reached from the topbar "Ask AI" control (components/shell/ask-ai-button.tsx →
//     the Elench docked panel). `/${org}/~/agent` IS NOT A ROUTE ANY MORE — there is no
//     `app/(private)/[org]/~/agent` directory — and the six tests that drove it were deleted with
//     it (#4272). They had been recorded `failed` in gate-baseline.json, which reads as debt on a
//     surface someone will fix; the surface is gone, so the honest ledger entry is no entry.
//   • /${org}/~/usage   — components/settings/usage/usage-panel.tsx: plan & limits meters,
//                         resources, the over-time CSS bar chart + its range picker + metric tabs,
//                         AI plan & usage.
//   • /${org}/~/settings/activity — components/settings/activity/*: the natural-language audit feed
//                         + the reusable filter bar, ON THE CONSOLE FILTER STANDARD (both halves —
//                         see "Activity — the five filter keys" below).
//   • account menu → Settings dialog — components/shell/account-settings-dialog.tsx.
//
// Personas: `owner` = Hobby (community, free), `team` = Pro (card-less trialing). Gating /
// validation / empty-state paths live in agent-usage-activity.negative.spec.ts.
//
// ── WHAT THIS FILE DELIBERATELY DOES NOT RE-TEST ────────────────────────────────────────────
// `e2e/elench-agent.spec.ts` (the `console` leg) already drives the assistant's INSIDE: the
// fullscreen modal's empty landing, the composer, the Ask-mode popover, minimize ↔ maximize,
// thread persistence and the AI-off 503. Repeating any of that here would buy a second copy of a
// measurement, not a second measurement. What this file owns is the one thing that spec cannot
// say, because it opens the panel from the org home: that the launcher is a TOPBAR affordance
// available from an arbitrary authenticated route.

import { untilFilterBarHydrated } from "../helpers/hydration";
import { seedProject } from "../helpers/seed";
import { expect, test } from "../fixtures/qa";

const usagePath = (slug: string) => `/${slug}/~/usage`;
const activityPath = (slug: string) => `/${slug}/~/settings/activity`;

// The QA console at :3100 is shared across parallel agents — GETs can spike under load. Give each
// test headroom so a slow render never masquerades as a real failure.
test.beforeEach(() => {
	test.setTimeout(120_000);
});

// ── Agent — reached from the topbar ─────────────────────────────────────────────────────────
test.describe("Agent — reached from the topbar (owner)", () => {
	test(
		"Ask AI opens the assistant as a docked panel from an arbitrary route",
		{ tag: "@needs:stripe" },
		async ({ owner }) => {
			// Deliberately NOT the org home: `ask-ai-button.tsx` promises the launcher on "every
			// authenticated view", and the org home is the one view elench-agent.spec.ts already
			// proves. A settings-shaped route is the other side of that promise.
			await owner.page.goto(usagePath(owner.orgSlug));
			await expect(owner.page).not.toHaveURL(/\/login/);

			await owner.page.getByRole("button", { name: "Ask AI" }).click();

			// Two assertions, and the second is the load-bearing one. The panel is a `role="dialog"`
			// labelled "Elench assistant" (elench-panel.tsx) — but a dialog can be present and empty,
			// so the composer, which only the OPEN surface mounts, is what proves the click did
			// something rather than that something was already there.
			const panel = owner.page.getByRole("dialog", { name: /elench assistant/i });
			await expect(panel).toBeVisible({ timeout: 30_000 });
			await expect(owner.page.getByTestId("elench-composer")).toBeVisible();
		},
	);
});

// ── Usage — meters + over-time chart ────────────────────────────────────────────────────────
//
// `@needs:stripe` IS A PROPERTY OF THE SURFACE, NOT OF THE ASSERTION, and the two Pro tests are
// not the only reason. `UsagePanel` is fronted by `getBillingSummary()`
// (app/server/actions/billing.ts), which resolves the org's LIVE subscription through Stripe
// whenever the org has one, and overrides the plan, the status and the period the card renders
// with what it finds. The `team` persona has one, so its card is Stripe's answer; the Hobby card
// is only meaningful as the other side of that comparison. Tagging the surface — not just the
// tests that name "Pro" — is what makes "this leg measured the plan" a true sentence. The `qa`
// leg promises `stripe` (.github/workflows/release-gate.yml); on a leg that does not,
// `fixtures/qa.ts` fails the test in CI and skips it locally with a reason that begins NOT
// MEASURED. Never a `test.skip(!env)`.
//
// SO THE TAG FOLLOWS `usagePath`, NOT A DESCRIBE AND NOT A FILE (#4619 review). Every test that
// navigates there carries it, wherever it lives — the nine `Usage —` tests below; "Ask AI opens
// the assistant as a docked panel from an arbitrary route" above; both "Account settings dialog
// (owner)" tests; and both "Account settings — validation (owner)" tests in
// agent-usage-activity.negative.spec.ts. The last five reach `usagePath` only to get a shell to
// open an affordance from, which is the point: the Stripe-fronted panel renders behind the
// dialog either way, so the tag is a property of the surface a test puts on screen and not of
// the assertion it happens to make. Tagging only the describes whose assertions name a plan left
// five counter-examples, which made this paragraph un-checkable by anything but reading it and
// disagreeing — and scoping it to "this file" would only have made it true by the accident of
// where it sits. The grep that checks it: every `goto(usagePath(` in both files is inside a
// tagged test.
test.describe("Usage — meters + over-time chart", () => {
	test(
		"authed persona reaches usage (not bounced to /login)",
		{ tag: "@needs:stripe" },
		async ({ owner }) => {
			await owner.page.goto(usagePath(owner.orgSlug));
			await expect(owner.page).not.toHaveURL(/\/login/);
			await expect(
				owner.page.getByRole("heading", { name: "Plan & limits", level: 2 }),
			).toBeVisible({ timeout: 30_000 });
		},
	);

	test(
		"the four taxonomy sections all render, as the page's outline",
		{ tag: "@needs:stripe" },
		async ({ owner }) => {
			await owner.page.goto(usagePath(owner.orgSlug));
			// `SettingsSection` renders its title through `SectionHeading level={2}`, i.e. an
			// `<h2>` — so these are the page's OUTLINE, not four strings that happen to be on
			// screen. Located by role for that reason, and because `getByText` here was wrong in
			// a way nothing caught: the fourth section is titled "AI plan & usage"
			// (ai-usage-section.tsx:111), and the old assertion asked for "AI usage", which is a
			// substring of nothing. It had been red in the ledger for that alone.
			await expect(
				owner.page.getByRole("heading", { name: "Plan & limits", level: 2 }),
			).toBeVisible({ timeout: 30_000 });
			await expect(
				owner.page.getByRole("heading", { name: "Usage over time", level: 2 }),
			).toBeVisible();
			await expect(
				owner.page.getByRole("heading", { name: "Resources", level: 2 }),
			).toBeVisible();
			await expect(
				owner.page.getByRole("heading", { name: "AI plan & usage", level: 2 }),
			).toBeVisible();
		},
	);

	test(
		"plan & limits shows the three point-in-time meters",
		{ tag: "@needs:stripe" },
		async ({ owner }) => {
			await owner.page.goto(usagePath(owner.orgSlug));
			await expect(owner.page.getByText("Seats")).toBeVisible({ timeout: 30_000 });
			await expect(owner.page.getByText("Runner minutes").first()).toBeVisible();
			await expect(owner.page.getByText("Concurrency")).toBeVisible();
		},
	);

	test(
		"the cloud-spend disclaimer is surfaced",
		{ tag: "@needs:stripe" },
		async ({ owner }) => {
			await owner.page.goto(usagePath(owner.orgSlug));
			await expect(
				owner.page.getByText(/cloud-resource spend is billed separately/i),
			).toBeVisible({ timeout: 30_000 });
		},
	);

	test(
		"switching the quick range updates the over-time trigger label",
		{ tag: "@needs:stripe" },
		async ({ owner }) => {
			await owner.page.goto(usagePath(owner.orgSlug));
			await expect(
				owner.page.getByRole("heading", { name: "Usage over time", level: 2 }),
			).toBeVisible({ timeout: 30_000 });

			// The picker's trigger carries the CURRENT label and the popover's preset list
			// carries every label, so from the first open onwards a bare `Last 14 days` is two
			// nodes. Before that first click only the trigger exists, which is why this one
			// needs no disambiguation.
			await owner.page.getByRole("button", { name: /^Last 7 days$/i }).click();
			await owner.page.getByRole("button", { name: "Last 14 days", exact: true }).click();

			// `expanded: false` — the DISCLOSURE control, which the preset inside it is not.
			//
			// This test was red on a comment that was simply untrue: it said the popover closes
			// on apply "so exactly one node can carry this name afterwards". `apply()` does call
			// `setOpen(false)`, but base-ui KEEPS THE CLOSED PANEL MOUNTED — the run resolved two
			// buttons named "Last 14 days", the trigger (`aria-expanded="false"`) and the preset
			// still in the tree behind it. Closing is not unmounting, and the second half of that
			// sentence never followed from the first.
			//
			// Matching on `aria-expanded` rather than on DOM order or a `data-slot`: the trigger
			// is the only one of the two that HAS the attribute, and it has it because of what it
			// is, not because of where the panel was portalled.
			await expect(
				owner.page.getByRole("button", { name: /^Last 14 days$/i, expanded: false }),
			).toBeVisible();
		},
	);

	test(
		"the over-time metric tabs say WHICH series is showing, accessibly",
		{ tag: "@needs:stripe" },
		async ({ owner }) => {
			await owner.page.goto(usagePath(owner.orgSlug));
			const jobs = owner.page.getByRole("button", { name: "Jobs", exact: true });
			const minutes = owner.page.getByRole("button", { name: "Runner minutes", exact: true });
			await expect(jobs).toBeVisible({ timeout: 30_000 });

			// `aria-pressed`, NOT `aria-selected`, and not a class either.
			//
			// The old assertion was `toHaveClass(/bg-surface-muted/)` — a Tailwind utility, which
			// says nothing about what a screen-reader user is told and goes red on a restyle that
			// broke nothing. The accessible state is the thing to assert.
			//
			// It is `aria-pressed` because `usage-primitives.tsx:275-281` RULED on this: these are
			// toggle buttons in a `role="group"` labelled "Metric", deliberately not
			// `role="tab"` + `aria-selected`, because the tab role promises the whole APG pattern
			// (a `tabpanel` per tab, roving tabindex, arrow-key navigation) and a tablist that
			// announces "tab 1 of 3" and then ignores an arrow key is worse than plain buttons.
			// A test that demanded `aria-selected` here would be asking for that regression back.
			await expect(minutes).toHaveAttribute("aria-pressed", "true");
			await expect(jobs).toHaveAttribute("aria-pressed", "false");

			await jobs.click();
			// The state MOVED — both halves, so a control that reports every tab pressed cannot
			// pass this.
			await expect(jobs).toHaveAttribute("aria-pressed", "true");
			await expect(minutes).toHaveAttribute("aria-pressed", "false");
		},
	);

	test(
		"Hobby usage exposes the inline Upgrade to Pro CTA",
		{ tag: "@needs:stripe" },
		async ({ owner }) => {
			await owner.page.goto(usagePath(owner.orgSlug));
			await expect(
				owner.page.getByRole("button", { name: /upgrade to pro/i }).first(),
			).toBeVisible({ timeout: 30_000 });
		},
	);
});

test.describe("Usage — Pro trial (team)", () => {
	test(
		"Pro usage shows the plan name and Manage billing (no upgrade CTA)",
		{ tag: "@needs:stripe" },
		async ({ team }) => {
			await team.page.goto(usagePath(team.orgSlug));
			await expect(team.page.getByText("Pro plan")).toBeVisible({ timeout: 30_000 });
			await expect(team.page.getByRole("link", { name: /manage billing/i })).toBeVisible();
		},
	);

	test(
		"Pro usage exposes the spend-control hard-cap toggle",
		{ tag: "@needs:stripe" },
		async ({ team }) => {
			await team.page.goto(usagePath(team.orgSlug));
			await expect(
				team.page.getByText(/pause new jobs at my included minutes/i),
			).toBeVisible({ timeout: 30_000 });
		},
	);
});

// ── Activity — feed + filter bar (org scope) ────────────────────────────────────────────────
test.describe("Activity — org feed (owner)", () => {
	test("authed persona reaches activity (not bounced to /login)", async ({ owner }) => {
		await owner.page.goto(activityPath(owner.orgSlug));
		await expect(owner.page).not.toHaveURL(/\/login/);
		await expect(
			owner.page.getByRole("textbox", { name: "Search events…", exact: true }),
		).toBeVisible({ timeout: 30_000 });
	});

	test("the reusable filter bar renders all facets", async ({ owner }) => {
		await owner.page.goto(activityPath(owner.orgSlug));
		await expect(
			owner.page.getByRole("textbox", { name: "Search events…", exact: true }),
		).toBeVisible({ timeout: 30_000 });
		await expect(owner.page.getByRole("button", { name: /^member$/i })).toBeVisible();
		await expect(owner.page.getByRole("button", { name: /^project$/i })).toBeVisible();
		await expect(owner.page.getByRole("button", { name: /^event type$/i })).toBeVisible();
	});

	test("the Event type dialog shows every group's options at once", async ({ owner }) => {
		await owner.page.goto(activityPath(owner.orgSlug));
		await untilFilterBarHydrated(owner.page, /^event type$/i);
		await owner.page.getByRole("button", { name: /^event type$/i }).click();
		const dialog = owner.page.getByRole("dialog", { name: "Filter by event type" });
		await expect(dialog.getByText("Result", { exact: true })).toBeVisible({
			timeout: 15_000,
		});

		// No group is collapsed (2026-12-31 design, Δ2: a 680 dialog, not a sheet of collapsibles),
		// so the options are there without a click on their group.
		await expect(dialog.getByRole("button", { name: /^Denied\b/ })).toBeVisible();
		await expect(dialog.getByRole("button", { name: /^Allowed\b/ })).toBeVisible();
		await expect(dialog.getByRole("button", { name: /^Projects\b/ })).toBeVisible();
	});

	test("the quick-range filter is present on the feed", async ({ owner }) => {
		await owner.page.goto(activityPath(owner.orgSlug));
		await expect(
			owner.page.getByRole("button", { name: /^Last 7 days$/i }),
		).toBeVisible({ timeout: 30_000 });
	});
});

// ── Activity — the five filter keys ─────────────────────────────────────────────────────────
//
// `ActivityFilters` (components/settings/activity/activity-filters.ts) has exactly five fields —
// `search, actorIds, projectIds, eventTokens, range` (one `range` since #6740 replaced the
// three-key `from`, `to`, `rangeLabel` window, which links may still carry) — and `useFilterUrlSync`
// mirrors each one into the search params under its own name. That mirror is the console filter
// standard's shareable-view half, and until now NOTHING measured it: every activity test drove a
// control and looked at the feed, which passes just as well if the URL is never written.
//
// So both directions, because they fail independently:
//   • URL → store, on mount ("a pasted link shows what it says"), and
//   • store → URL, on every change.
test.describe("Activity — the five filter keys round-trip through the URL (owner)", () => {
	test("a pasted link hydrates search and the three facet selections", async ({ owner }) => {
		// Real ids, not placeholders: `actorIds` and `projectIds` are handed to the server query,
		// and a made-up id would send the feed to its error branch — which still renders the
		// filter bar, so the assertions below would pass while measuring a broken page.
		//
		// `userId`/`orgId` are optional on `PersonaRecord` (global-setup resolves them from the
		// DB), so an absent one is failed LOUDLY rather than seeded against `undefined` — the
		// same reason the negative spec's project seed throws.
		const { userId, orgId } = owner;
		if (!userId || !orgId) {
			throw new Error("ownerHobby persona has no userId/orgId — global-setup did not complete");
		}
		const projectName = `e2e-activity-url-${Date.now()}`;
		const project = await seedProject({ userId, orgId }, { name: projectName });
		const params = new URLSearchParams({
			search: "grant",
			actorIds: userId,
			projectIds: project.projectId,
			eventTokens: "result:deny",
		});
		await owner.page.goto(`${activityPath(owner.orgSlug)}?${params}`);

		await expect(
			owner.page.getByRole("textbox", { name: "Search events…", exact: true }),
		).toHaveValue("grant", { timeout: 30_000 });
		// Each of these names exists ONLY once the URL has been decoded into the store:
		//   • Member and Project are `FacetFilter`s, which read `Name` alone until something is
		//     selected, then name the selection (`Name: A`, #7737) beside a sibling `Clear <Name>`.
		//     The project's label is the seeded name, so it is pinned exactly; the member's label is
		//     the server's, so that one asserts the selected form.
		//   • Event type is a `GroupedFilterDialog`, whose trigger still carries a count badge.
		await expect(
			owner.page.getByRole("button", { name: `Project: ${projectName}`, exact: true }),
		).toBeVisible();
		await expect(owner.page.getByRole("button", { name: /^member: \S/i })).toBeVisible();
		for (const facet of ["Member", "Project"]) {
			await expect(owner.page.getByRole("button", { name: `Clear ${facet}`, exact: true })).toBeVisible();
		}
		await expect(owner.page.getByRole("button", { name: /^event type 1$/i })).toBeVisible();
	});

	test("an old from/to link still opens its window, rewritten as one `range`", async ({ owner }) => {
		// A window INSIDE Hobby's 7-day retention: the retention guard lives in `applyRange`, so
		// hydration is not gated by it, but a window the plan cannot show would make every later
		// interaction in this test meaningless.
		const to = new Date();
		const from = new Date(to.getTime() - 2 * 86_400_000);
		const params = new URLSearchParams({
			from: from.toISOString(),
			to: to.toISOString(),
			rangeLabel: "Last 2 days",
		});
		await owner.page.goto(`${activityPath(owner.orgSlug)}?${params}`);

		// The audit log keeps an old link's window (activity-filters.ts → `activityFiltersFromUrl`).
		// Those bounds were frozen when the link was made, so the one range control names the window
		// itself ("29 Dec, 14:05 – 31 Dec, 14:05" — the calendar button that used to print it is gone,
		// 2026-12-31 design Δ1) and never the old relative label. Its arrival also proves the mount
		// effects have run. The dash, not the dates: the dates would test the CI box's timezone.
		const rangeTrigger = owner.page.locator("button[data-range-trigger]");
		await expect(rangeTrigger).toHaveText(/ – /, { timeout: 30_000 });
		await expect(rangeTrigger).not.toHaveText(/Last 2 days/);

		// The window SURVIVED as one `range` interval, and the retired params are gone. Asserted on
		// the URL rather than on a formatted date, which would test the CI box's timezone.
		await expect(owner.page).toHaveURL(/[?&]range=\d{4}-\d{2}-\d{2}T[^&]*%2F\d{4}-\d{2}-\d{2}T/);
		await expect(owner.page).not.toHaveURL(/[?&](from|to|rangeLabel)=/);
	});

	test("typing a search writes `search` to the URL", async ({ owner }) => {
		await owner.page.goto(activityPath(owner.orgSlug));
		const search = owner.page.getByRole("textbox", { name: "Search events…", exact: true });
		await expect(search).toBeVisible({ timeout: 30_000 });
		await search.fill("connector");
		// `toHaveURL` polls, which is what absorbs the 300ms debounce without a sleep.
		await expect(owner.page).toHaveURL(/[?&]search=connector\b/, { timeout: 15_000 });
	});

	test("picking an event writes `eventTokens` to the URL", async ({ owner }) => {
		await owner.page.goto(activityPath(owner.orgSlug));
		await untilFilterBarHydrated(owner.page, /^event type$/i);
		await owner.page.getByRole("button", { name: /^event type$/i }).click();
		const dialog = owner.page.getByRole("dialog", { name: "Filter by event type" });
		await dialog.getByRole("button", { name: /^Denied\b/ }).click();
		// The selection is a draft until the primary button applies it (Δ2): nothing is written yet.
		await expect(owner.page).not.toHaveURL(/[?&]eventTokens=/);
		await dialog.getByRole("button", { name: "Show 1 event type", exact: true }).click();

		// `result%3Adeny` — the codec joins an array with commas and `URLSearchParams` escapes
		// the colon. Asserting the ENCODED token is the point: it is the shape a pasted link has
		// to survive, and the previous test proves the decode side of the same string.
		await expect(owner.page).toHaveURL(/[?&]eventTokens=result%3Adeny\b/, {
			timeout: 15_000,
		});
	});

	test("picking a window writes one `range` to the URL", async ({ owner }) => {
		// THE CLICK LANDS THE MOMENT THE TRIGGER IS VISIBLE after `load` — no hydration wait (#5849).
		// This used to need `untilFilterBarHydrated`: the click went to server HTML that React could
		// not hydrate yet because the shell's modules were still evaluating, or to where the trigger
		// had been before the date-range label grew at mount and slid it 136 px left. #5849 removed
		// both causes, and this test is what says so.
		//
		// `load`, not `commit`: before the page's scripts have run there is no React listener at all,
		// and no product change can answer a click made then — one cold `commit`-and-click in four
		// lost its click (run 37924269448). By `load` the scripts have run; React hydrates a boundary
		// synchronously when a click lands on it, and the cold-load probe's clicks after that point
		// were delivered 8 of 8 (run 37921891867).
		await owner.page.goto(activityPath(owner.orgSlug));
		const trigger = owner.page.getByRole("button", { name: /^Last 7 days$/i });
		await expect(trigger).toBeVisible({ timeout: 30_000 });
		await trigger.click();

		// The "yesterday" relative chip, not a preset: the shortest preset IS the default, and the
		// next one up (14 days) predates Hobby's 7-day retention and opens the upgrade sheet
		// instead of applying — which is the negative spec's test, not this one. Addressed by
		// ROLE because the chip is a `<button>` wrapping a `<Badge>`, and the text lives on the
		// badge while the click has to land on the button.
		await owner.page.getByRole("button", { name: "yesterday", exact: true }).click();

		// A typed chip is a fixed window, not a preset, so it travels as an explicit interval and
		// the trigger names the window (#6740).
		await expect(owner.page).toHaveURL(/[?&]range=\d{4}-\d{2}-\d{2}T[^&]*%2F\d{4}-\d{2}-\d{2}T/, {
			timeout: 15_000,
		});
		await expect(owner.page).not.toHaveURL(/[?&](from|to|rangeLabel)=/);
	});
});

// ── Account settings dialog ─────────────────────────────────────────────────────────────────
test.describe("Account settings dialog (owner)", () => {
	test(
		"opens from the account menu and shows the user email",
		{ tag: "@needs:stripe" },
		async ({ owner }) => {
			await owner.page.goto(usagePath(owner.orgSlug));
			await owner.page.getByRole("button", { name: /account menu/i }).click();
			await owner.page.getByRole("button", { name: /account settings/i }).click();

			const dialog = owner.page.getByRole("dialog");
			await expect(
				dialog.getByRole("heading", { name: /account settings/i }),
			).toBeVisible({ timeout: 15_000 });
			await expect(dialog.getByText(owner.email)).toBeVisible();
		},
	);

	test(
		"the dialog exposes the profile fields, auth badge and danger zone",
		{ tag: "@needs:stripe" },
		async ({ owner }) => {
			await owner.page.goto(usagePath(owner.orgSlug));
			await owner.page.getByRole("button", { name: /account menu/i }).click();
			await owner.page.getByRole("button", { name: /account settings/i }).click();

			const dialog = owner.page.getByRole("dialog");
			await expect(dialog.getByLabel(/display name/i)).toBeVisible({ timeout: 15_000 });
			// The email input is read-only (immutable after registration).
			await expect(dialog.getByLabel("Email", { exact: true })).toBeDisabled();
			// The danger zone's control REQUESTS deletion — it opens an erasure request, and the
			// copy says so (#4273). A "Delete account" name would promise what the click does not do.
			await expect(
				dialog.getByRole("button", { name: /^request deletion$/i }),
			).toBeVisible();
		},
	);
});
