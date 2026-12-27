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
// IT READS THE ROWS `routes.spec.ts` SEEDED WHEN THEY EXIST, AND SEEDS THEM ITSELF WHEN THEY DO NOT.
// In one run of the whole project (one worker — the project pins `workers: 1`) this file runs after
// `routes.spec.ts`, which orders files by name, and `restoreContext` hands it the same real project, job
// and case. The release gate runs it in slots of its own instead (on release-gate run 51294105029 this
// file was 33 of the `audit` leg's 82 test-minutes, so it is split two ways with `--shard`, and a slot
// is a fresh job with a fresh database), and there `restoreContext` finds nothing. The rows are then written by the same
// `seedRouteFixtures` call `routes.spec.ts` makes — exactly what `destructive.spec.ts` does — so the
// parameterised routes are measured against the same shape of org either way, and never skipped.
//
// THE ROUTE TESTS ARE `parallel`, AND THAT IS ABOUT SHARDING, NOT WORKERS. A file that is not parallel
// is ONE test group, and `--shard` cannot split a group. Each route test is independent of the others
// (it navigates, measures and records its own route), so marking them parallel lets `--shard=k/n`
// divide them; with the project's single worker they still run one at a time. The file-level
// `beforeAll` runs once per worker that picks a share up.

import { expect, test } from "@playwright/test";
import { STORAGE_STATE } from "../fixtures/auth";
import {
	materialize,
	needsOnlyOrg,
	resolveOrgSlug,
	resolveOwner,
	restoreContext,
	saveContext,
	seedRouteFixtures,
	type AuditContext,
} from "./context";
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
		if (!ctx.projectSlug) {
			// Nothing to restore: `routes.spec.ts` is not part of this run (a gate slot, or this file
			// run alone). Seed the same rows it would have, and persist them so a restarted worker
			// re-adopts them rather than seeding a second set.
			ctx.owner = await resolveOwner(ctx.orgSlug);
			await seedRouteFixtures(ctx);
			saveContext(ctx);
		}
	} finally {
		await context.close();
	}
});

test.afterAll(() => {
	console.log(`ui-audit: ${report.write(ctx.orgSlug, "ui-audit-vitals.json")}`);
});

test.describe("R9 + R11 · every private route", () => {
	test.describe.configure({ mode: "parallel" });
	for (const route of manifest.routes) {
		test(`${route.route}`, async ({ page }) => {
			let url: string;
			try {
				url = materialize(route, ctx);
			} catch (err) {
				// Reachable only for a parameter `context.ts` has no seeded value for — `beforeAll` restored
				// or seeded the project, job and case, so a route that still cannot materialise is a route
				// `context.ts` does not know how to resolve (and `routes.spec.ts` raises for it).
				const reason = `cannot materialise without the rows routes.spec.ts seeds: ${err instanceof Error ? err.message.split(".")[0] : String(err)}`;
				expect(needsOnlyOrg(route), "an org-only route must always materialise").toBe(false);
				report.notMeasured({ route: route.route, url: route.route, predicate: "R9", reason });
				report.notMeasured({ route: route.route, url: route.route, predicate: "R11", reason });
				return;
			}
			const runStrings = [
				ctx.orgSlug,
				ctx.projectSlug ?? "",
				ctx.jobId ?? "",
				ctx.supportCaseId ?? "",
				ctx.approvalId ?? "",
				ctx.accessChangeId ?? "",
			];
			await recordLab(page, report, route, url, runStrings);
			// Every route this test measured is in the report — as a verdict or as NOT MEASURED with a
			// reason. Asked HERE, per route, because the file is split across gate slots and no single
			// worker sees every route; that the merged run holds a test for EVERY manifest route is the
			// gate's question (`scripts/e2e-ratchet.mjs --listed`, against the leg's full `--list`).
			const recorded = routesRecorded(report, "ui-audit-vitals.json", ctx.orgSlug);
			expect(recorded.has(route.route), `R9/R11 recorded nothing for ${route.route}`).toBe(true);
		});
	}
});

// The belt the other audit specs wear: a manifest that silently produced nothing would make this a
// green file over no pages. (The per-route half of the old "measured every route" test is the last
// assertion in each route test above; the "every route has a test that ran" half is the gate's.)
test("R9 + R11 has a private manifest to measure", () => {
	expect(manifest.routes.length, "the private manifest is empty").toBeGreaterThan(0);
});
