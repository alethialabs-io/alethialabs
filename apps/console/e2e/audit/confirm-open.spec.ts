// SPDX-FileCopyrightText: 2027 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// R11 for a destructive confirmation OPEN (#10852). Every route's R11 shots (`vitals.spec.ts`) are of
// the page as it loads, and a destructive button lives inside a confirmation or a row menu, so no
// baseline showed one. The 2027-01-01 ruling made destructive actions red (#10845). This pins that
// red in pixels: it opens "Delete project" on the seeded project's settings and shoots the open
// confirmation the same four ways and through the same procedure as every route
// (`measureRouteVisual` in ./visual.ts, with a `VisualState`), into baselines of its own:
// `__screenshots__/confirm-delete-project-<theme>-<width>.png`. The shot shows the red "Delete
// project" trigger behind the scrim and the destroy-level dialog with its name typed, so its red
// confirm button is armed beside the outline Cancel. This test never presses it. A second shot,
// `danger-zone-org-<theme>-<width>.png`, scrolls Settings › General to its danger zone, which sits
// below the fold of the route's own shots, so "Leave organization" and "Delete organization" are
// pinned too.
//
// THE PROJECT IS THE AUDIT'S SEEDED ONE. Like `shell-bell.spec.ts`, it adopts the rows `routes.spec.ts`
// seeded when they exist, and seeds them itself when they do not (its own gate slot, a fresh database).
// Its name is a run string, masked with the rest.

import { expect, test, type Page } from "@playwright/test";
import { STORAGE_STATE } from "../fixtures/auth";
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

/** The open confirmation. */
function dialog(page: Page) {
	return page.getByRole("alertdialog");
}

/** "Delete project", opened on the loaded settings page and settled: its reads answered. */
const DELETE_PROJECT_OPEN: VisualState = {
	stem: "confirm-delete-project",
	async prepare(page) {
		const trigger = page.getByRole("button", { name: "Delete project", exact: true });
		await expect(trigger).toBeEnabled({ timeout: 20_000 });
		await trigger.click();
		await expect(dialog(page)).toBeVisible();
		// The destroy level reads what still runs in the cloud before it offers the typed field; the
		// shot waits for that answer rather than catching a loading line.
		const field = dialog(page).getByRole("textbox");
		await expect(field).toBeVisible({ timeout: 15_000 });
		// Typing the subject ARMS the confirm button, so the shot holds the red destructive button at
		// rest beside the outline Cancel — the pair the ruling is about. Nothing is pressed: the form
		// submits only on a click or Enter, and this test sends neither.
		const subject = (await dialog(page).locator("label .font-mono").first().textContent())?.trim() ?? "";
		expect(subject, "the typed-confirm label names its subject").not.toBe("");
		await field.fill(subject);
		await expect(dialog(page).locator('button[data-variant="destructive"]')).toBeEnabled();
		// The open animation (zoom/fade) ends at its last frame under `animations: "disabled"`; this lets
		// the focus move and the layout settle as well.
		await page.waitForTimeout(250);
	},
};

/**
 * Settings › General scrolled to its danger zone. The route's own shots are viewport-sized and the
 * danger zone sits below the fold at 900 px, so "Leave organization" and "Delete organization" —
 * the controls the 2027-01-01 ruling named — were in no baseline.
 */
const ORG_DANGER_ZONE: VisualState = {
	// Not `org-…`: the inventory reads any baseline starting `org-` as the `/[org]` route's own.
	stem: "danger-zone-org",
	async prepare(page) {
		const del = page.getByRole("button", { name: "Delete organization", exact: true });
		await expect(del).toBeVisible({ timeout: 20_000 });
		await del.scrollIntoViewIfNeeded();
		await page.waitForTimeout(250);
	},
};

test.describe("R11 · a destructive confirmation, open", () => {
	test("Delete project open on project settings — light and dark at 1280 and 768", async ({ page }) => {
		test.setTimeout(180_000);
		expect(ctx.projectSlug, "the audit's seeded project").toBeTruthy();
		const url = `/${ctx.orgSlug}/${ctx.projectSlug}/settings/general`;
		// The warm-up puts the page on the console's origin, where the theme is stored.
		await page.goto(url, { waitUntil: "domcontentloaded" });
		const runStrings = [ctx.orgSlug, ctx.projectSlug ?? "", ctx.jobId ?? "", ctx.supportCaseId ?? "", ctx.approvalId ?? ""];
		const outcome = await measureRouteVisual(page, "/[org]/[project]/settings/general", url, runStrings, DELETE_PROJECT_OPEN);
		test.info().annotations.push({
			type: "R11",
			description: `${outcome.kind === "verdict" ? (outcome.pass ? "PASS" : "FAIL") : `NOT MEASURED: ${outcome.reason}`} ${JSON.stringify(outcome.evidence)}`,
		});
		if (outcome.kind === "verdict") {
			const differs = outcome.evidence
				.filter((s) => s.status !== "match")
				.map((s) => `${s.file} ${s.status}${s.diffRatio === null ? "" : ` (${(s.diffRatio * 100).toFixed(2)}% of pixels)`}`);
			expect(differs, "the open Delete project confirmation no longer matches its committed baselines (renders in test-results/ui-audit-screenshots/)").toEqual([]);
		}
	});

	test("the org's danger zone on Settings › General — light and dark at 1280 and 768", async ({ page }) => {
		test.setTimeout(180_000);
		const url = `/${ctx.orgSlug}/~/settings/general`;
		await page.goto(url, { waitUntil: "domcontentloaded" });
		const runStrings = [ctx.orgSlug, ctx.projectSlug ?? "", ctx.jobId ?? "", ctx.supportCaseId ?? "", ctx.approvalId ?? ""];
		const outcome = await measureRouteVisual(page, "/[org]/~/settings/general", url, runStrings, ORG_DANGER_ZONE);
		test.info().annotations.push({
			type: "R11",
			description: `${outcome.kind === "verdict" ? (outcome.pass ? "PASS" : "FAIL") : `NOT MEASURED: ${outcome.reason}`} ${JSON.stringify(outcome.evidence)}`,
		});
		if (outcome.kind === "verdict") {
			const differs = outcome.evidence
				.filter((s) => s.status !== "match")
				.map((s) => `${s.file} ${s.status}${s.diffRatio === null ? "" : ` (${(s.diffRatio * 100).toFixed(2)}% of pixels)`}`);
			expect(differs, "the org danger zone no longer matches its committed baselines (renders in test-results/ui-audit-screenshots/)").toEqual([]);
		}
	});
});
