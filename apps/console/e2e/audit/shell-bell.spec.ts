// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// R11 for the notifications bell OPEN (#10701). Every route's R11 shots (`vitals.spec.ts`) are of the
// page as it loads, so the bell is in them only as its closed trigger; its panel, the part the
// 2026-12-31 design is about, was in no baseline. This shoots the org overview with the bell open,
// the same four ways and through the same procedure (`measureRouteVisual` in ./visual.ts, with a
// `VisualState`), into baselines of its own: `__screenshots__/bell-open-<theme>-<width>.png`.
//
// THE ROWS ARE THE AUDIT'S SEEDED ONES. Like `vitals.spec.ts`, it adopts the rows `routes.spec.ts`
// seeded when they exist (one run of the whole project, where this file sorts after it) and seeds
// them itself when they do not (its own gate slot, a fresh database). So the panel is shot over the
// owner's seeded job, support case and approval, not over "Nothing new". The person has never marked
// the bell read in that org, so every row that asks for attention reads unread: the first-visit state.
//
// AT 768 THE DRAWER IS OPEN. Below 1024 px the sidebar is the menu drawer, where the bell lives; the
// design's 768 shots have it open, and so do these.
//
// WHAT IS MASKED BEYOND THE COMMON SET. A row's time ("12 min ago" is already masked by shape; "2 h
// ago" too) and a waiting request's "expires in …", which no common shape covers and which moves
// with the clock.

import { expect, test, type Page } from "@playwright/test";
import { STORAGE_STATE } from "../fixtures/auth";
import { waitForShell } from "../helpers/shell";
import { resolveOrgSlug, resolveOwner, restoreContext, saveContext, seedRouteFixtures, type AuditContext } from "./context";
import { measureRouteVisual, type VisualState } from "./visual";

const ctx: AuditContext = { orgSlug: "", owner: { userId: "", orgId: "" } };

test.beforeAll(async ({ browser }, testInfo) => {
	const context = await browser.newContext({ baseURL: testInfo.project.use.baseURL, storageState: STORAGE_STATE });
	const page = await context.newPage();
	try {
		ctx.orgSlug = await resolveOrgSlug(page);
		restoreContext(ctx);
		if (!ctx.projectSlug) {
			ctx.owner = await resolveOwner(ctx.orgSlug);
			await seedRouteFixtures(ctx);
			saveContext(ctx);
		}
	} finally {
		await context.close();
	}
});

/** The open bell's panel. */
function panel(page: Page) {
	return page.locator('[data-slot="popover-content"]').filter({ has: page.getByText("Notifications", { exact: true }) });
}

/** The bell, opened on the loaded page and settled: its reads answered, no skeleton left. */
const BELL_OPEN: VisualState = {
	stem: "bell-open",
	async prepare(page) {
		// Below 1024 px the sidebar is the menu drawer, and the bell is in it: the design's 768 shots
		// have the drawer open, so this opens it first.
		const drawer = page.getByRole("button", { name: /^Open navigation/ });
		await expect(drawer.or(page.getByRole("complementary").getByRole("link", { name: "Overview", exact: true })).first()).toBeVisible({
			timeout: 20_000,
		});
		if (await drawer.isVisible()) {
			await drawer.click();
			await expect(page.getByRole("dialog").getByRole("link", { name: "Overview", exact: true })).toBeVisible();
		} else {
			await waitForShell(page);
		}
		await page.getByRole("button", { name: /^Notifications/ }).click();
		await expect(panel(page)).toBeVisible();
		await expect(panel(page).locator('[data-state="pending"]')).toHaveCount(0, { timeout: 15_000 });
		// The open animation (zoom/fade) runs on open; `animations: "disabled"` ends a running one at
		// its last frame, and this lets the layout below the panel settle as well.
		await page.waitForTimeout(250);
	},
	masks: (page) => [panel(page).locator("[data-bell-time]"), panel(page).getByText(/expires in/)],
};

test.describe("R11 · the notifications bell, open", () => {
	test("bell open on the org overview — light and dark at 1280 and 768", async ({ page }) => {
		test.setTimeout(180_000);
		const url = `/${ctx.orgSlug}`;
		// The warm-up puts the page on the console's origin, where the theme is stored.
		await page.goto(url, { waitUntil: "domcontentloaded" });
		const runStrings = [ctx.orgSlug, ctx.projectSlug ?? "", ctx.jobId ?? "", ctx.supportCaseId ?? "", ctx.approvalId ?? ""];
		const outcome = await measureRouteVisual(page, "/[org]", url, runStrings, BELL_OPEN);
		test.info().annotations.push({
			type: "R11",
			description: `${outcome.kind === "verdict" ? (outcome.pass ? "PASS" : "FAIL") : `NOT MEASURED: ${outcome.reason}`} ${JSON.stringify(outcome.evidence)}`,
		});
		if (outcome.kind === "verdict") {
			const differs = outcome.evidence
				.filter((s) => s.status !== "match")
				.map((s) => `${s.file} ${s.status}${s.diffRatio === null ? "" : ` (${(s.diffRatio * 100).toFixed(2)}% of pixels)`}`);
			expect(differs, "the open bell no longer matches its committed baselines (renders in test-results/ui-audit-screenshots/)").toEqual([]);
		}
	});
});
