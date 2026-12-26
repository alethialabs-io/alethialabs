// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Deploy-jobs domain — negative / empty-state / edge paths, rewritten against today's console
// (#4274): a missing job id, the clusters empty state for an undeployed project, the two DIFFERENT
// things a short environment list says, and the two form reveals on the promotion gates.
//
// EMPTY-STATE COPY IS THE ASSERTION HERE, not scenery. Three of this domain's surfaces have two
// empty states that differ only in words — "no clusters yet" vs "this fetch failed", "no jobs yet"
// vs "no jobs match", "no environments" vs "only one environment" — and picking the wrong one tells
// the user their data is gone. A test that matched either would not be measuring anything.
//
// Everything is scoped to uniquely-named seeded rows (the persona org is shared and parallel).

import { test, expect } from "../fixtures/qa";
import type { Owner } from "../helpers/seed";
import { seedCloudIdentity, seedProject, type SeededProject } from "../helpers/seed";

/** Navigate without waiting for the full `load` event (slow QA SSR / open SSE streams). */
async function visit(page: import("@playwright/test").Page, path: string) {
	await page.goto(path, { waitUntil: "domcontentloaded" });
}

let ownerId: Owner;
let singleEnvProject: SeededProject; // DRAFT project, no finished deploy → no clusters, 1 env

test.beforeAll(async () => {
	const fs = await import("node:fs");
	const path = await import("node:path");
	const meta = JSON.parse(
		fs.readFileSync(path.resolve(process.cwd(), "e2e/.auth/personas.json"), "utf8"),
	);
	ownerId = { userId: meta.ownerHobby.userId, orgId: meta.ownerHobby.orgId };
	const identity = await seedCloudIdentity(ownerId, { provider: "aws" });
	singleEnvProject = await seedProject(ownerId, {
		name: `e2e-deployjobs-neg-${Date.now()}`,
		cloudIdentityId: identity.id,
		status: "DRAFT",
	});
});

// The QA dev server SSR is slow under parallel load, and Next cold-compiles routes on first hit;
// give each test generous headroom.
test.beforeEach(() => {
	test.setTimeout(180_000);
});

test.describe("Deploy jobs — negative & empty states", () => {
	test("a non-existent job id renders the not-found state with a way back", async ({ owner }) => {
		// A well-formed but unseeded uuid.
		const ghost = "00000000-0000-4000-8000-000000000000";
		await visit(owner.page, `/${owner.orgSlug}/~/jobs/${ghost}`);
		await expect(owner.page).not.toHaveURL(/\/login/);
		// The segment's `not-found.tsx` (#7875): `JobDetail` hands a settled no-job read to
		// notFound(), so this is the same 404 an id that cannot be a job gets — a real heading, then
		// the reason line that says the JOB is what is missing (exact, so no other 404's line can
		// match), so a reader moving by heading lands on the thing that went wrong.
		await expect(
			owner.page.getByRole("heading", { name: "Nothing here.", exact: true }),
		).toBeVisible({ timeout: 25_000 });
		await expect(
			owner.page.getByText("This job doesn't exist, or it belongs to another organization.", { exact: true }),
		).toBeVisible();
		// An empty state with nowhere to go from it is the defect the shared component replaced.
		//
		// ROLE `link`. This assertion used to read `getByRole("button")`, deliberately: the action
		// is `<Button nativeButton={false} render={<Link …/>}>`, and base-ui's `useButton` adds
		// `role: 'button'` to any non-native element it renders through (`use-button/useButton.js`),
		// so the anchor was announced as a button and `getByRole("link")` found nothing. That was
		// the defect, not the contract: #5444 made `@repo/ui/button` announce any href-carrying
		// render as a link, and this now asserts what a screen reader should hear. The href stays
		// asserted alongside it, because this test's whole claim is that there IS a way back.
		const back = owner.page.getByRole("link", { name: "Back to jobs" });
		await expect(back).toBeVisible();
		await expect(back).toHaveAttribute("href", `/${owner.orgSlug}/~/jobs`);
	});

	test("an undeployed project shows the clusters empty state", async ({ owner }) => {
		await visit(owner.page, `/${owner.orgSlug}/${singleEnvProject.slug}/clusters`);
		// The project page's empty state is that project's next step (design 2026-12-26, variant B):
		// a verified cloud and a project that was never previewed is "preview it first".
		await expect(
			owner.page.getByRole("heading", { name: `Preview ${singleEnvProject.name} before you deploy it` }),
		).toBeVisible({ timeout: 25_000 });
		await expect(owner.page.getByText(`alethia project preview --project ${singleEnvProject.name}`)).toBeVisible();
		// Its one action stays IN the project (#6819): every new project is here before its first
		// deploy, and "Back to projects" was the only thing it used to be offered.
		await expect(owner.page.getByRole("link", { name: `Preview ${singleEnvProject.name}` })).toHaveAttribute(
			"href",
			`/${owner.orgSlug}/${singleEnvProject.slug}/architecture`,
		);
		// WHAT THIS MEASURES IS THE EMPTY PREDICATE, and its other direction is
		// `deploy-jobs.spec.ts` › "the project's clusters page names the cluster and its endpoint":
		// the project is the read's SCOPE (`clusters.page`), so a scope that dropped a project's real
		// clusters would show this same empty state, and that sibling test is the only thing that
		// would notice. The two together are the measurement. An undeployed
		// project's cluster row is a DRAFT environment's PENDING row — not under management
		// (lib/queries/usage-counts.ts), which is why this page is empty for it.
		//
		// The list's other renders — pending, refused, failed, a failed refresh over rows — are
		// mutually exclusive branches of one component, so asserting one's absence from inside
		// another has no failing input here. They are pinned at the component level
		// (tests/components/clusters/clusters-client.test.tsx).
	});

	test("a single-environment project disables Promote and says why, without claiming to be empty", async ({
		owner,
	}) => {
		await visit(owner.page, `/${owner.orgSlug}/${singleEnvProject.slug}/environments`);
		// No in-content page title since #6120 (F010): the breadcrumb names the page, and the page
		// opens with its one-row toolbar (#7738: search, facets, and the actions on the right; no
		// description line). Its count pill went in LST-3 (#7541: no count pills anywhere); the one
		// environment is the one rendered list item (`data-list-item`, #7673) — a single-environment
		// project has no promotions, so nothing else on the page is a list item.
		const actions = owner.page.locator('[data-slot="list-toolbar-end"]');
		await expect(actions).toBeVisible({ timeout: 25_000 });
		await expect(owner.page.locator('[data-slot="page-toolbar"]')).toHaveCount(0);
		await expect(owner.page.locator("main [data-list-item]")).toHaveCount(1);
		await expect(owner.page.locator('main [data-slot="count-pill"]')).toHaveCount(0);
		// Promote stays in the toolbar at every count (#6120, so the route skeleton can reserve the
		// row exactly) but cannot be pressed with one environment — there is nothing to promote to.
		await expect(actions.getByRole("button", { name: /^Promote$/i })).toBeDisabled();
		// But New Environment is always available — a one-environment project is exactly the one
		// that needs it.
		await expect(owner.page.getByRole("button", { name: /New Environment/i })).toBeEnabled();
		// The note under a POPULATED list, not the empty state. The predicate behind these two used
		// to be `<= 1`, which asserted "Only one environment" over none at all.
		await expect(owner.page.getByText(/Only one environment/)).toBeVisible();
		await expect(owner.page.getByText("No environments", { exact: true })).toHaveCount(0);
	});

	test("the New Environment dialog refuses an empty name", async ({ owner }) => {
		await visit(owner.page, `/${owner.orgSlug}/${singleEnvProject.slug}/environments`);
		await owner.page.getByRole("button", { name: /New Environment/i }).click();
		const dialog = owner.page.getByRole("dialog");
		await expect(dialog).toBeVisible({ timeout: 15_000 });
		await dialog.getByRole("button", { name: "Create environment" }).click();
		// The old assertion here was `if (await submit.count()) { … }` — a test that passed by
		// doing nothing whenever the button's name changed. This one names the validation.
		await expect(owner.page.getByText("Environment name is required")).toBeVisible({
			timeout: 10_000,
		});
		await expect(dialog).toBeVisible();
	});

	test("toggling 'Require approval' reveals the approvals-required input", async ({ owner }) => {
		await visit(owner.page, `/${owner.orgSlug}/${singleEnvProject.slug}/environments`);
		await owner.page.getByRole("button", { name: "Edit rules" }).first().click();
		const sheet = owner.page.getByRole("dialog");
		await expect(sheet).toBeVisible({ timeout: 15_000 });
		// The min-count input is hidden until require-approval is on.
		await expect(sheet.getByText("Approvals required")).toHaveCount(0);
		// THE TESTID GAP RECORDED HERE IS CLOSED (#4630), so this is rule 1's first choice again.
		//
		// It used to reach the gate through `sheet.locator("label").filter({ hasText: … })`,
		// because the three gates had no accessible name between them: `ToggleRow` wrapped its text
		// and its `Switch` in a bare `<label>` and `@repo/ui/switch` is base-ui, which renders a
		// `<span role="switch">` — not a labelable element, so the implicit association never
		// happened and `getByRole("switch", { name: … })` hung to the timeout on this file's first
		// run. That is what found the defect.
		//
		// `ToggleRow` now names its switch with `aria-labelledby` pointing at the visible title, and
		// the row is a `<div>` — so the old locator would match nothing, exactly as its comment
		// promised it would if `ToggleRow` stopped being a `<label>`. The role query below is both
		// the correct selector and the assertion that the name is really there.
		await sheet.getByRole("switch", { name: "Require approval" }).click();
		await expect(sheet.getByText("Approvals required")).toBeVisible();
	});

	test("the gates drawer offers the two numeric gates as off-by-default", async ({ owner }) => {
		await visit(owner.page, `/${owner.orgSlug}/${singleEnvProject.slug}/environments`);
		await owner.page.getByRole("button", { name: "Edit rules" }).first().click();
		const sheet = owner.page.getByRole("dialog");
		await expect(sheet).toBeVisible({ timeout: 15_000 });
		// Blank = null = off, which is why the placeholder says so rather than showing a 0 that
		// would read as "wait zero minutes" — a real instruction, not an absent one.
		await expect(sheet.getByText("Soak timer (min)")).toBeVisible();
		await expect(sheet.getByText("Cost threshold ($/mo)")).toBeVisible();
		await expect(sheet.getByPlaceholder("off")).toHaveCount(2);
	});
});
