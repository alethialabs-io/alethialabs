// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// R9 (lab Web Vitals) and R11 (visual baselines) over every PRIVATE route (#9379), written to
// `test-results/ui-audit-vitals.json` — the `vitals` section of `apps/console/scripts/audit-report.mjs`.
// The public routes get the same two predicates, signed out, from `public.spec.ts`.
//
// A FILE OF ITS OWN, NOT TWO MORE STEPS IN `routes.spec.ts`. Each route here loads ten times or more
// (four shots, then three throttled loads per theme), and `routes.spec.ts`'s per-route test already
// spends most of its 180 s budget on four widths, two axe scans, every overlay and a fault injection.
// Separate tests get separate budgets, and a timeout here cannot take a `routes` verdict with it.
//
// IT RUNS AFTER `routes.spec.ts` (Playwright orders the files of one worker by name) and reads the
// rows that spec seeded, through `restoreContext` — so the parameterised routes are measured against
// the same real project, job and case. Run alone, with nothing seeded, those routes report NOT
// MEASURED with that reason; they are never skipped and never passed.

import { expect, test } from "@playwright/test";
import { STORAGE_STATE } from "../fixtures/auth";
import { materialize, needsOnlyOrg, resolveOrgSlug, restoreContext, type AuditContext } from "./context";
import { recordLab, routesRecorded } from "./lab";
import { consoleRoutes } from "./manifest";
import { createReport } from "./report";
import { loadLabBudgets } from "./vitals";

const manifest = consoleRoutes();
const ctx: AuditContext = { orgSlug: "", owner: { userId: "", orgId: "" } };
const report = createReport();

test.beforeAll(async ({ browser }, testInfo) => {
	// The budgets file is read BEFORE a route is scored: an unreadable one raises here, once, rather
	// than as 47 NOT MEASURED cells that look like a ledger nobody filled in.
	loadLabBudgets();
	const context = await browser.newContext({ baseURL: testInfo.project.use.baseURL, storageState: STORAGE_STATE });
	const page = await context.newPage();
	try {
		ctx.orgSlug = await resolveOrgSlug(page);
		restoreContext(ctx);
	} finally {
		await context.close();
	}
});

test.afterAll(() => {
	console.log(`ui-audit: ${report.write(ctx.orgSlug, "ui-audit-vitals.json")}`);
});

test.describe("R9 + R11 · every private route", () => {
	for (const route of manifest.routes) {
		test(`${route.route}`, async ({ page }) => {
			let url: string;
			try {
				url = materialize(route, ctx);
			} catch (err) {
				// Only reachable when `routes.spec.ts` did not seed this run (the file run alone).
				const reason = `cannot materialise without the rows routes.spec.ts seeds: ${err instanceof Error ? err.message.split(".")[0] : String(err)}`;
				expect(needsOnlyOrg(route), "an org-only route must always materialise").toBe(false);
				report.notMeasured({ route: route.route, url: route.route, predicate: "R9", reason });
				report.notMeasured({ route: route.route, url: route.route, predicate: "R11", reason });
				return;
			}
			const runStrings = [ctx.orgSlug, ctx.projectSlug ?? "", ctx.jobId ?? "", ctx.supportCaseId ?? ""];
			await recordLab(page, report, route, url, runStrings);
		});
	}
});

// The belt the other audit specs wear: a manifest that silently produced nothing would make this a
// green file over no pages.
test("R9 + R11 measured every private route the manifest names", () => {
	expect(manifest.routes.length, "the private manifest is empty").toBeGreaterThan(0);
	const covered = routesRecorded(report, "ui-audit-vitals.json", ctx.orgSlug);
	expect(manifest.routes.filter((r) => !covered.has(r.route)).map((r) => r.route)).toEqual([]);
});
