// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The Connectors page (`/{org}/~/connectors`) against a BRAND-NEW org — this project drives a
// full email-OTP signup per test, so every assertion here is about the pristine state that the
// shared-persona `qa` suite (e2e/flows/connectors*.spec.ts) can never observe: nothing connected,
// no accounts, no phantom verification, an untouched setup guide.
//
// Since the 2026-12-26 redesign (direction A "Your connections") the page lists what an organization
// HAS connected; the catalogue lives in the Add connection picker. A brand-new org therefore lands on
// Start here — three steps with their providers — and not on an empty table or a search box.
//
// Ask for controls BY ROLE, never `getByLabel`/`getByPlaceholder` (#5777). A full-page load streams
// the page into a Suspense boundary, and a streamed segment waits in a `<div hidden id="S:n">` until
// React's segment script moves it into place. Role queries leave `hidden` subtrees out, which is also
// what a person and a screen reader get.

import type { Page } from "@playwright/test";
import { test, expect } from "./fixtures/auth";

/** Start here's panel: the visible one, never a hidden streamed copy. */
function startHere(page: Page) {
	return page.getByRole("heading", { name: "Connect your first cloud account", exact: true });
}

test.describe("Connectors page", () => {
	test("a brand-new org lands on Start here, with each step's providers", async ({ authedPage: page, orgSlug }) => {
		await page.goto(`/${orgSlug}/~/connectors`);
		await expect(startHere(page)).toBeVisible();
		// Hetzner is a token cloud: offered whether or not this instance has an OIDC issuer (the
		// release-gate job has none, so the keyless clouds are left out of Start here there).
		await expect(page.getByRole("button", { name: "Connect Hetzner Cloud", exact: true })).toBeVisible();
		await expect(page.getByRole("table")).toHaveCount(0);
		// No view toggle: there is one view.
		await expect(page.getByRole("button", { name: /^(Table|Card) view$/ })).toHaveCount(0);
	});

	test("the picker opens from Start here, keeps the URL, and finds an optional provider by search", async ({
		authedPage: page,
		orgSlug,
	}) => {
		await page.goto(`/${orgSlug}/~/connectors`);
		await page.getByRole("button", { name: "Use another provider", exact: true }).click();
		const picker = page.getByRole("dialog", { name: "Add connection" });
		await expect(picker).toBeVisible();
		await expect(page).toHaveURL(/[?&]add=1\b/);
		// Optional kinds are behind one line until searched for. Docker Hub is a registry the beta
		// catalogue offers; Datadog, which this used to search for, is unlisted for beta (#10069), so a
		// search for it rightly finds nothing.
		await expect(picker.getByRole("option", { name: /Docker Hub/ })).toHaveCount(0);
		await picker.getByRole("combobox", { name: "Search the catalogue" }).fill("Docker Hub");
		await expect(picker.getByRole("option", { name: /Docker Hub/ })).toBeVisible();
		// The window is the URL: a reload reopens it.
		await page.reload();
		await expect(page.getByRole("dialog", { name: "Add connection" })).toBeVisible();
	});

	// #5786: the streamed page must HYDRATE — the panel the server sent is the one left on the page —
	// and at no point may two exist. A client render of the boundary replaces the server's node with a
	// new one, so node identity catches it on every load. Three loads, because the failure was a race.
	test("the page the server streamed is the page that hydrates", async ({ authedPage: page, orgSlug }) => {
		await page.addInitScript(() => {
			const probe = window as unknown as { __firstPanel?: Element; __mostPanels?: number };
			probe.__mostPanels = 0;
			new MutationObserver(() => {
				const panels = document.querySelectorAll('[data-slot="connectors-start"]');
				if (!probe.__firstPanel && panels[0]) probe.__firstPanel = panels[0];
				probe.__mostPanels = Math.max(probe.__mostPanels ?? 0, panels.length);
			}).observe(document, { childList: true, subtree: true });
		});
		for (let load = 0; load < 3; load++) {
			await page.goto(`/${orgSlug}/~/connectors`);
			await expect(startHere(page)).toBeVisible();
			const seen = await page.evaluate(() => {
				const probe = window as unknown as { __firstPanel?: Element; __mostPanels?: number };
				const live = document.querySelector('main [data-slot="connectors-start"]');
				return {
					mostAtOnce: probe.__mostPanels,
					serverNodeIsLive: probe.__firstPanel !== undefined && probe.__firstPanel === live,
				};
			});
			expect(seen, `load ${load + 1}`).toEqual({ mostAtOnce: 1, serverNodeIsLive: true });
		}
	});

	test("an older link's ?type=cloud still lands, and is rewritten as the Clouds kind", async ({
		authedPage: page,
		orgSlug,
	}) => {
		await page.goto(`/${orgSlug}/~/connectors?type=cloud`);
		await expect(startHere(page)).toBeVisible();
		await expect(page).not.toHaveURL(/[?&]type=/);
	});

	// Regression: a fresh org has never attempted any cloud connection. Viewing the page eagerly
	// creates pending placeholder identities; neither those nor the background sweep may ever
	// surface a phantom "Verification failed → Re-verify" for a connection the user never made.
	test("a fresh org shows no phantom 'Verification failed' / 'Re-verify'", async ({
		authedPage: page,
		orgSlug,
	}) => {
		await page.goto(`/${orgSlug}/~/connectors`);
		await expect(startHere(page)).toBeVisible();
		await expect(page.getByText(/verification failed/i)).toHaveCount(0);
		await expect(page.getByRole("button", { name: /^Re-verify/ })).toHaveCount(0);
	});

	// Regression: visiting the connectors page pre-creates pending placeholder cloud identities.
	// Those must NOT count as a connected cloud, so the setup guide's "Connect a cloud" stays
	// unticked (the guide's progress still reads 0) until a cloud is actually verified.
	test("visiting connectors does not falsely complete 'Connect a cloud'", async ({
		authedPage: page,
		orgSlug,
	}) => {
		// Trigger the eager placeholder creation.
		await page.goto(`/${orgSlug}/~/connectors`);
		await expect(startHere(page)).toBeVisible();

		// Back on the overview, open the setup guide from the topbar.
		await page.goto(`/${orgSlug}`);
		await page.getByRole("button", { name: /setup guide/i }).click();
		// Scoped to the guide: the overview's first-run empty state also says "Connect a cloud account"
		// (#6817), and this asserts the guide's step, not that sentence.
		const guide = page.getByRole("region", { name: "Setup guide" });
		await expect(guide.getByText("Connect a cloud account", { exact: true })).toBeVisible();
		// Nothing is done on a brand-new org (pre-fix, the phantom cloud made this "1 of …").
		await expect(guide.getByRole("progressbar", { name: "Setup guide" })).toHaveAttribute("aria-valuenow", "0");
	});
});
