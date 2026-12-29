// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Evidence — a verification exception granted, and one renewed, through the Exception window.
//
// The component tests (tests/components/evidence/evidence-client-states.test.tsx) pin what each window
// SHOWS; the action tests pin what each action REFUSES. Neither proves the successful path end to end:
// the form posts, the server action accepts it, and the row it writes is the one the next deploy
// reads. That is what this file measures, from the page to the database.
//
// GRANT. A deploy with an exception applies a CURRENT reviewed plan (lib/approvals/plan-binding.ts):
// the plan's `configuration_hash` must equal the one the console computes for the design now. That
// hash is the console's to compute, so the plan is queued through the console itself (the canvas
// Run menu), and only what a runner would have written afterwards is stamped onto it here: SUCCESS,
// a plan digest, and a check report with one failed check. That is the "stopped plan" the Evidence
// page offers an exception for. The deploy it queues is asserted as a row (QUEUED is where
// AUTHORING.md says to stop): a DEPLOY of that plan carrying the exception and the reason typed.
//
// RENEW. A renewal writes the exception the NEXT deploy carries (lib/evidence/pending-exception.ts);
// it queues nothing. The in-force exception it renews is seeded directly, as the DEPLOY row the grant
// above would have produced, ending in two days.
//
// The persona org is shared and runs in parallel, so each project is uniquely named and every
// assertion is scoped to its ids. Nothing is cleaned up (AUTHORING.md).

import type { Page } from "@playwright/test";
import { test, expect } from "../fixtures/qa";
import { db } from "../helpers/db";
import { seedCloudIdentity, seedProject, type Owner, type SeededProject } from "../helpers/seed";

/** The persona's Owner id tuple for seeding. */
function ownerId(s: { userId?: string; orgId?: string }): Owner {
	return { userId: s.userId!, orgId: s.orgId! };
}

/** The one check the seeded plan fails, in the shape the runner's verify report writes. */
const FAILED_CHECK = "KEYLESS-001";

/** A check report with {@link FAILED_CHECK} failed: what makes the plan "stopped". */
const FAILED_REPORT = {
	verdict: "fail",
	catalog_version: "1",
	provider: "aws",
	summary: { pass: 0, fail: 1, warn: 0, not_evaluable: 0 },
	controls: [
		{
			id: FAILED_CHECK,
			title: "Keyless",
			severity: "high",
			status: "fail",
			provider: "aws",
			findings: [{ address: "aws_iam_access_key.ci", message: "A long-lived access key" }],
		},
	],
};

/** The Evidence page with one environment selected and a window open on it. */
function evidenceUrl(orgSlug: string, project: SeededProject, window: string): string {
	return `/${orgSlug}/~/evidence?env=${encodeURIComponent(`${project.slug}/production`)}&${window}`;
}

/** Queues a PLAN of the project's default environment from the canvas Run menu; returns its job id. */
async function queuePlan(page: Page, orgSlug: string, project: SeededProject): Promise<string> {
	await page.goto(`/${orgSlug}/${project.slug}/architecture`);
	const run = page.getByRole("button", { name: "Run", exact: true });
	await expect(run).toBeVisible({ timeout: 60_000 });
	await run.click();
	await page.getByRole("menuitem", { name: "Plan" }).click();
	let planId: string | null = null;
	await expect
		.poll(
			async () => {
				const [row] = await db()<{ id: string }[]>`
					select id from jobs where project_id = ${project.projectId} and job_type = 'PLAN'
					order by created_at desc limit 1`;
				planId = row?.id ?? null;
				return planId;
			},
			{ timeout: 20_000 },
		)
		.not.toBeNull();
	return planId!;
}

/**
 * Stamps what a runner writes when a plan finishes and a check fails: the plan is now "stopped". The
 * job-status route also settles the environment, which queuing the plan moved to QUEUED: a plan of a
 * never-deployed environment returns it to DRAFT (`planSuccess`, lib/db/env-status.ts). Left QUEUED,
 * the deploy is refused as "a job may already be in progress".
 */
async function finishPlanWithFailedCheck(planId: string, envId: string): Promise<void> {
	const sql = db();
	await sql`update project_environments set status = 'DRAFT', updated_at = now() where id = ${envId} and status = 'QUEUED'`;
	await sql`
		update jobs set
			status = 'SUCCESS',
			completed_at = now(),
			plan_sha256 = ${"e2e0".repeat(16)},
			execution_metadata = coalesce(execution_metadata, '{}'::jsonb) || ${sql.json({ verify_result: FAILED_REPORT })}
		where id = ${planId}`;
}

test.describe.configure({ timeout: 150_000 });

test.describe("Evidence — verification exceptions", () => {
	test("a stopped plan is deployed with an exception: the deploy carries the checks and the reason", async ({ owner }) => {
		const { page } = owner;
		const identity = await seedCloudIdentity(ownerId(owner), { provider: "aws" });
		const project = await seedProject(ownerId(owner), {
			name: `e2e-exc-grant-${Date.now()}`,
			cloudIdentityId: identity.id,
		});
		const planId = await queuePlan(page, owner.orgSlug, project);
		await finishPlanWithFailedCheck(planId, project.envId);

		await page.goto(evidenceUrl(owner.orgSlug, project, `open=exception&mode=new&job=${planId}`));
		await expect(page).not.toHaveURL(/\/login/);
		const dialog = page.getByRole("dialog");
		await expect(dialog).toContainText("Deploy with an exception", { timeout: 30_000 });
		await expect(dialog).toContainText(FAILED_CHECK);

		const reason = `e2e: replaced next week (${Date.now()})`;
		await dialog.getByLabel("Why is this acceptable?").fill(reason);
		await dialog.getByRole("button", { name: "Queue deploy with exception" }).click();

		await expect(page.locator("[data-sonner-toast]").filter({ hasText: "Deploy queued with an exception" })).toBeVisible({
			timeout: 20_000,
		});
		await expect
			.poll(
				async () => {
					const rows = await db()<{ controls: string[]; reason: string; plan: string | null }[]>`
						select verify_override -> 'controls' as controls, verify_override ->> 'reason' as reason,
							plan_job_id as plan
						from jobs where project_id = ${project.projectId} and job_type = 'DEPLOY'`;
					return rows;
				},
				{ timeout: 15_000 },
			)
			.toEqual([{ controls: [FAILED_CHECK], reason, plan: planId }]);
	});

	test("an exception in force is renewed: the renewal waits for the next deploy, from the current end", async ({ owner }) => {
		const { page } = owner;
		const id = ownerId(owner);
		const identity = await seedCloudIdentity(id, { provider: "aws" });
		const project = await seedProject(id, {
			name: `e2e-exc-renew-${Date.now()}`,
			cloudIdentityId: identity.id,
			status: "ACTIVE",
		});
		// The deploy a grant produces: it carries the exception, ending in two days.
		const sql = db();
		const endsAt = new Date(Date.now() + 2 * 24 * 60 * 60 * 1000);
		const [deploy] = await sql<{ id: string }[]>`
			insert into jobs ${sql({
				user_id: id.userId,
				org_id: id.orgId,
				project_id: project.projectId,
				environment_id: project.envId,
				cloud_identity_id: identity.id,
				job_type: "DEPLOY",
				status: "SUCCESS",
				provider: "aws",
				config_snapshot: sql.json({}),
				completed_at: new Date(),
				verify_override: sql.json({
					controls: [FAILED_CHECK],
					reason: "e2e: bucket replaced next week",
					by: id.userId,
					expiry: endsAt.toISOString(),
				}),
			})}
			returning id`;

		await page.goto(evidenceUrl(owner.orgSlug, project, `open=exception&job=${deploy.id}&mode=renew`));
		await expect(page).not.toHaveURL(/\/login/);
		const dialog = page.getByRole("dialog");
		await expect(dialog).toContainText("Renew the exception", { timeout: 30_000 });
		// The reason carries over; it is the next deploy's receipt that will read it.
		await expect(dialog.getByLabel("Why is it still acceptable?")).toHaveValue("e2e: bucket replaced next week");

		await dialog.getByRole("button", { name: "24 hours" }).click();
		await dialog.getByRole("button", { name: /^Renew until / }).click();

		// The answer is on screen: the window returns to the exception, now showing the renewal.
		await expect(page.getByRole("button", { name: "Withdraw renewal" })).toBeVisible({ timeout: 20_000 });
		const [renewal] = await sql<{ expiry: Date; controls: string[]; cancelled: Date | null }[]>`
			select expiry, controls, cancelled_at as cancelled from environment_pending_exceptions
			where renews_job_id = ${deploy.id}`;
		expect(renewal.cancelled).toBeNull();
		expect(renewal.controls).toEqual([FAILED_CHECK]);
		// Counted from the current end, not from now: 24 hours past the two days.
		expect(Math.abs(renewal.expiry.getTime() - (endsAt.getTime() + 24 * 60 * 60 * 1000))).toBeLessThan(60_000);
	});
});
