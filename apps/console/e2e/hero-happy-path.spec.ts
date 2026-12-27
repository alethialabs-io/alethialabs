// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// THE HERO HAPPY-PATH — the sellable browser flow a human demos, end to end, hermetically:
//
//   sign in (email-OTP) → onboarding → create org → see the "connect a cloud" surface →
//   create a project → design on the canvas → reach the Deploy / pending-changes state →
//   land on the evidence + clusters surfaces.
//
// Everything here is deterministic and needs NO real cloud creds, no external email, no OAuth:
//   • Auth is the real email-OTP flow with the code scraped from the console log (fixtures/auth).
//   • The project is created via the "Create empty project" path (name only — no cloud identity),
//     so we reach the design canvas without connecting a real account.
//
// THE HONEST BOUNDARY (read before extending): we assert we reach the pending-changes state, open
// the review-and-deploy view from it, and find Deploy there — present, and DISABLED with its reason,
// because this project has no cloud account and so no plan. Deploy is not on the bar (#6833): it is
// offered only in the review view, for a plan that was reviewed. We press neither Run plan nor
// Deploy: a plan queues a real job and a deploy would stand up real infrastructure, and both need
// a *verified* cloud identity. A truthful browser test stops here; it does not fake a QUEUED job
// or a live cluster. To extend to an actual "DEPLOY job is QUEUED" assertion, seed a
// verified cloud_identity for the org (a mocked/seeded connector) and select it in create-project —
// see e2e/README.md. The clusters surface below correctly shows its empty state ("appears after you
// deploy"), which is exactly the truth for this hermetic run.

import { expect, test } from "@playwright/test";
import { signUpWithOtp } from "./fixtures/auth";

test.describe("Hero happy-path", () => {
	// The full path crosses many routes (auth → onboarding → org → create → canvas → evidence);
	// give it room over the per-assertion defaults, especially on a cold CI server.
	test.slow();

	test("sign in → org → connect-a-cloud → design → deploy state → evidence/clusters", async ({
		page,
	}) => {
		// 1. Onboarding / sign-in → a brand-new org (the live demo of the auth+onboarding surface).
		//    Onboarding hands a new org straight to the new-project screen (WIZ-W6).
		const { orgSlug } = await signUpWithOtp(page);
		expect(page.url()).toContain(`/${orgSlug}/~/new`);

		// 2. Org overview — the first-run "Get started" setup guide is the sellable onboarding surface.
		//    Opening it proves the org exists and surfaces the "Connect a cloud" step.
		await page.goto(`/${orgSlug}`);
		await page.getByRole("button", { name: /setup guide/i }).click();
		// .first(): the "connect a cloud" copy appears in several components; the visible one here is
		// the setup-guide step title. Pin to the first match to stay strict-mode-safe if others mount.
		await expect(page.getByText(/connect a cloud/i).first()).toBeVisible();
		await page.keyboard.press("Escape");

		// 3. The connect-a-cloud surface. A brand-new org lands on Connectors' Start here, which offers
		//    a real cloud (AWS) as its first step — the entry point to connecting an account. Actually
		//    verifying a cloud needs real creds, so the hero path asserts the surface, not a live
		//    connection.
		await page.goto(`/${orgSlug}/~/connectors`);
		await expect(page.getByRole("heading", { name: "Connect your first cloud account", exact: true })).toBeVisible();
		// Hetzner, a token cloud, is offered on every instance; the keyless clouds need the OIDC
		// issuer, which this job does not configure, so Start here leaves them out.
		await expect(page.getByRole("button", { name: "Connect Hetzner Cloud", exact: true })).toBeVisible();

		// 4. Design a project. `~/new` is one screen: pick the "Blank" starting point, name it,
		//    create. Blank needs no cloud identity (an empty project, cloud chosen later on the
		//    canvas) — which keeps this step hermetic and lands us on the design canvas.
		await page.goto(`/${orgSlug}/~/new`);
		await expect(
			page.getByRole("heading", { name: /deploy the future/i }),
		).toBeVisible();
		await page
			.locator("label")
			.filter({ has: page.getByRole("radio", { name: "Blank", exact: true }) })
			.click({ timeout: 45_000 });
		await page.locator("#project_name").fill("hero-e2e");
		await page.getByRole("button", { name: /create project/i }).click();

		// 5. The project canvas is ready once its chrome (the "Add" control) is painted. (This used to
		//    anchor on the "Project settings" cog, which was removed — the project root is edited via
		//    its board card now — so it anchors on the Add button, which the next step drives anyway.)
		const addButton = page.getByRole("button", { name: "Add", exact: true });
		await expect(addButton).toBeVisible({ timeout: 45_000 });

		// 6. Design something — open the Add palette and drop a Bucket (object storage) onto the
		//    canvas. Bucket has no variant step, so selecting it adds the node and closes the palette.
		await addButton.click();
		const search = page.getByPlaceholder(/search services/i);
		await expect(search).toBeVisible();
		await search.fill("bucket");
		await page.getByRole("option", { name: /bucket/i }).first().click();

		// 7. The pending-changes state, and the way from it to a deploy. The bar surfaces the staged
		//    change and offers Review plan; the review view is where Deploy is. THIS IS THE HONEST
		//    BOUNDARY: Deploy is there and disabled, with the reason on screen (the design has issues
		//    — no cloud account — so there is no plan to deploy), and nothing here is pressed that
		//    could queue a job.
		await expect(page.getByText("Pending changes").first()).toBeVisible();
		const bar = page.getByTestId("pending-changes-bar");
		await expect(bar.getByRole("button", { name: /^deploy$/i })).toHaveCount(0);
		await bar.getByRole("button", { name: "Review plan", exact: true }).click();
		const review = page.getByTestId("review-view");
		await expect(review).toBeVisible();
		await expect(review.getByRole("button", { name: /^deploy$/i })).toBeDisabled();
		await expect(review.getByTestId("deploy-reason")).toHaveAttribute("data-block", "issues");

		// 8. Land on the evidence surface — the org's "keep proving it" roll-up. Creating a
		//    project ALWAYS seeds its environment matrix (four rows from
		//    DEFAULT_ENVIRONMENT_MATRIX — production/staging/dev/preview, declared in
		//    components/design-project/placement-selector.tsx and fanned out by
		//    insertProjectWithDefaultFabric in lib/queries/projects.ts; two on the legacy path),
		//    so by now the org has environments and the page renders the posture table. They are
		//    DRAFT and unverified, which is the honest state for a run that stops before a deploy.
		//
		//    ASSERT THE CONTENT, NOT A HEADING (#4059). This step used to wait for an
		//    `<h2>Environments</h2>`, and when it went red on `dev` the missing heading read as the
		//    "no page titles" rule having deleted it. It had not — `SectionHeading level={2}` still
		//    renders a real `<h2>` with that accessible name. The page had taken the OTHER branch:
		//    evidence-client.tsx renders `EvidenceOnboarding` whenever `summary.environments === 0`,
		//    and that branch contains no heading, no filter bar and no table at all. A missing
		//    heading is therefore a SYMPTOM of an empty scope, and it names the wrong cause.
		//
		//    So the onboarding copy is asserted by name, and asserted FIRST: it is the branch that
		//    actually fires, so it is the assertion whose failure states the real finding. Do NOT
		//    relax any of this to `getByText(/environments/i)` — that matches the onboarding copy
		//    too, and would turn the exact defect being caught here into a pass.
		await page.goto(`/${orgSlug}/~/evidence`);
		// Anchor on chrome both branches paint. `toHaveCount(0)` is satisfied by a page that has
		// not rendered yet, so without this the negative below could pass on a blank document.
		await expect(
			page.getByRole("navigation", { name: "breadcrumb" }),
		).toContainText("Evidence");
		await expect(page.getByText("No environments yet")).toHaveCount(0);
		// …and the content the surface exists to show: the seeded production environment's row.
		await expect(page.getByText("production").first()).toBeVisible();

		// 9. …and the clusters surface. Nothing is provisioned (we stopped before a real deploy), so it
		//    correctly renders the empty state — the truthful end of a hermetic hero run. (List pages no
		//    longer render a page-title heading since #762's "no list-page headers" pass, so assert the
		//    empty state itself, not a "Clusters" heading.) That empty state is the path to a first
		//    cluster, whose current step depends on what this run connected — so assert the path.
		await page.goto(`/${orgSlug}/~/clusters`);
		await expect(page.getByRole("list", { name: "Steps to a first cluster" })).toBeVisible();
	});
});
