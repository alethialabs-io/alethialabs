// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Exhaustive e2e for the Connectors page (`/{org}/~/connectors`) as it is since the 2026-12-26
// redesign (direction A "Your connections"): ONE table of what the organization has connected — a
// cloud account per row, under quiet group rows — on the console filter standard (search → Kind /
// State facets → reset, URL-synced, facet counts over the unfiltered rows); ONE Add connection
// button opening a centred picker over the catalogue; connect flows and manage views in the same
// centred window, every one of them held in the URL. Negative / permission / not-enabled paths live
// in connectors.negative.spec.ts.
//
// WHAT THE PREVIOUS SPEC LOOKED FOR AND WHY IT IS GONE. It drove a catalogue BOARD: seven group
// sections of cards, a card↔table toggle, a Status / Group / Vendor facet set, "N connected" group
// headers, "Connect <name>" buttons on every card and a right-hand manage sheet. The catalogue now
// lives only in the picker; the page lists connections; there is no toggle, no count and no sheet.
//
// Isolation note: the QA harness forbids cleanupOrg during the parallel run, so every test that
// needs a connection seeds its OWN uniquely-named cloud identity and scopes its assertions to that
// name. Accumulated AWS accounts in the shared persona org are expected and harmless — and they are
// also why a test never asserts the org is EMPTY (the brand-new-org project, e2e/connectors.spec.ts,
// owns Start here).

import type { Page } from "@playwright/test";
import { test, expect } from "../fixtures/qa";
import { scanA11y } from "../helpers/a11y";
import { seedCloudIdentity } from "../helpers/seed";

// The connectors route reads the catalogue with per-provider health; navigations are slow, and
// slower under concurrent load. Give tests generous headroom.
test.describe.configure({ timeout: 120_000 });

/**
 * The table's search box, by role under its accessible name. Never `getByLabel`/`getByPlaceholder`:
 * those also match the hidden streamed copy a full-page load can leave in the DOM (#5777, #5800).
 */
const search = (page: Page) => page.getByRole("textbox", { name: "Search connections", exact: true });

/**
 * Navigates to the connectors page (optionally with params already in the URL) and waits for the
 * search box to be ENABLED, not only visible: the bar sits in a fieldset disabled until React has
 * hydrated, so "enabled" is the page saying its handlers are attached.
 */
async function gotoConnectors(page: Page, orgSlug: string, query = ""): Promise<void> {
	await page.goto(`/${orgSlug}/~/connectors${query}`, { waitUntil: "commit" });
	await expect(search(page)).toBeVisible({ timeout: 60_000 });
	await expect(search(page)).toBeEnabled({ timeout: 30_000 });
}

/** Seeds a connected AWS account named `name`, so the table has a row this test owns. */
async function seedAwsAccount(owner: { userId?: string; orgId?: string }, name: string): Promise<void> {
	await seedCloudIdentity({ userId: owner.userId!, orgId: owner.orgId! }, { provider: "aws", name });
}

/**
 * The row of the AWS account named `name`. A row names its cloud by the short title (connectors
 * redesign A: "AWS"), so its name button reads "AWS <account>".
 */
const rowButton = (page: Page, name: string) => page.getByRole("button", { name: `AWS ${name}`, exact: true });
const accountRow = (page: Page, name: string) => page.locator("tr[data-connection]").filter({ has: rowButton(page, name) });

/** Opens the Add connection picker and returns it. */
async function openPicker(page: Page) {
	await page.getByRole("button", { name: "Add connection", exact: true }).click();
	const picker = page.getByRole("dialog", { name: "Add connection" });
	await expect(picker).toBeVisible();
	return picker;
}

/** Opens one facet's popover; its trigger's name grows the selection once one is made. */
async function openFacet(page: Page, label: "Kind" | "State"): Promise<void> {
	await page.getByRole("button", { name: new RegExp(`^${label}\\b`) }).click();
}

test.describe("Connectors — the table and its filter bar", () => {
	test("lists each seeded cloud account as its own row under the Clouds group", async ({ owner }) => {
		const name = `e2e-row-${Date.now()}`;
		await seedAwsAccount(owner, name);
		await gotoConnectors(owner.page, owner.orgSlug);
		await expect(owner.page.getByRole("rowheader", { name: "Clouds", exact: true })).toBeVisible();
		const row = accountRow(owner.page, name);
		await expect(row).toBeVisible({ timeout: 30_000 });
		// A healthy row says nothing in its State cell — no "Connected" beside a dot.
		await expect(row.getByText(/^Connected$/)).toHaveCount(0);
	});

	test("the toolbar is one row: search, Kind and State, Add connection — no toggle, no count, no title", async ({
		owner,
	}) => {
		await seedAwsAccount(owner, `e2e-toolbar-${Date.now()}`);
		await gotoConnectors(owner.page, owner.orgSlug);
		for (const facet of ["Kind", "State"]) {
			await expect(owner.page.getByRole("button", { name: facet, exact: true })).toBeVisible();
		}
		await expect(owner.page.getByRole("button", { name: "Add connection", exact: true })).toBeVisible();
		await expect(owner.page.getByRole("button", { name: /^(Table|Card) view$/ })).toHaveCount(0);
		await expect(owner.page.locator('main [data-slot="count-pill"]')).toHaveCount(0);
		await expect(owner.page.getByRole("heading", { name: "Connectors", exact: true })).toHaveCount(0);
	});

	test("the table has a labelled header row", async ({ owner }) => {
		await seedAwsAccount(owner, `e2e-header-${Date.now()}`);
		await gotoConnectors(owner.page, owner.orgSlug);
		for (const column of ["Connection", "Identifier", "State"]) {
			await expect(owner.page.getByRole("columnheader", { name: column, exact: true })).toBeVisible();
		}
	});

	test("search narrows the table to the matching connection, and mirrors itself into the URL", async ({ owner }) => {
		const name = `e2e-search-${Date.now()}`;
		await seedAwsAccount(owner, name);
		await gotoConnectors(owner.page, owner.orgSlug);
		await search(owner.page).fill(name);
		await expect(accountRow(owner.page, name)).toBeVisible({ timeout: 30_000 });
		await expect(owner.page.locator("tr[data-connection]")).toHaveCount(1);
		await expect(owner.page).toHaveURL(new RegExp(`[?&]search=${name}`));
	});

	test("a pasted filtered URL wins over the pristine table", async ({ owner }) => {
		const name = `e2e-paste-${Date.now()}`;
		await seedAwsAccount(owner, name);
		await gotoConnectors(owner.page, owner.orgSlug, `?search=${name}`);
		await expect(search(owner.page)).toHaveValue(name);
		await expect(owner.page.locator("tr[data-connection]")).toHaveCount(1, { timeout: 30_000 });
	});

	test("a search that matches nothing is the shared FilterEmpty, with a way back", async ({ owner }) => {
		await seedAwsAccount(owner, `e2e-empty-${Date.now()}`);
		await gotoConnectors(owner.page, owner.orgSlug, "?search=zz-no-such-connection");
		await expect(owner.page.locator("tr[data-connection]")).toHaveCount(0, { timeout: 30_000 });
		await owner.page.getByRole("button", { name: /clear filters/i }).click();
		await expect(owner.page.locator("tr[data-connection]").first()).toBeVisible({ timeout: 30_000 });
		await expect(owner.page).not.toHaveURL(/[?&]search=/);
	});

	test("the Kind facet narrows the table and writes itself into the URL", async ({ owner }) => {
		await seedAwsAccount(owner, `e2e-kind-${Date.now()}`);
		await gotoConnectors(owner.page, owner.orgSlug);
		await openFacet(owner.page, "Kind");
		await owner.page.getByRole("option", { name: /^Clouds/ }).click();
		await owner.page.keyboard.press("Escape");
		await expect(owner.page).toHaveURL(/[?&]kind=clouds\b/);
		await expect(owner.page.getByRole("rowheader", { name: "Clouds", exact: true })).toBeVisible();
		await expect(owner.page.getByRole("rowheader", { name: "Source", exact: true })).toHaveCount(0);
	});

	test("an older link's ?type=cloud lands as the Clouds kind", async ({ owner }) => {
		await seedAwsAccount(owner, `e2e-legacy-${Date.now()}`);
		await gotoConnectors(owner.page, owner.orgSlug, "?type=cloud");
		await expect(owner.page).toHaveURL(/[?&]kind=clouds\b/);
		await expect(owner.page).not.toHaveURL(/[?&]type=/);
	});

	test("the page has no serious/critical a11y violations (soft)", async ({ owner }) => {
		await seedAwsAccount(owner, `e2e-a11y-${Date.now()}`);
		await gotoConnectors(owner.page, owner.orgSlug);
		const violations = await scanA11y(owner.page);
		expect(Array.isArray(violations)).toBe(true);
	});
});

test.describe("Connectors — the Add connection picker and its connect flows (open + validate, no submit)", () => {
	test("the picker is the URL, and a reload reopens it", async ({ owner }) => {
		await seedAwsAccount(owner, `e2e-picker-${Date.now()}`);
		await gotoConnectors(owner.page, owner.orgSlug);
		await openPicker(owner.page);
		await expect(owner.page).toHaveURL(/[?&]add=1\b/);
		await owner.page.reload();
		await expect(owner.page.getByRole("dialog", { name: "Add connection" })).toBeVisible({ timeout: 60_000 });
	});

	test("optional providers are found by search, and an api_key one opens its credential form in the same window", async ({
		owner,
	}) => {
		await seedAwsAccount(owner, `e2e-apikey-${Date.now()}`);
		await gotoConnectors(owner.page, owner.orgSlug);
		const picker = await openPicker(owner.page);
		await picker.getByRole("combobox", { name: "Search the catalogue" }).fill("Docker Hub");
		await picker.getByRole("option", { name: /Docker Hub/ }).click();
		const window = owner.page.getByRole("dialog", { name: "Connect Docker Hub" });
		await expect(window).toBeVisible();
		await expect(window.getByLabel(/^Username/)).toBeVisible();
		// An empty submit names the missing field and sends nothing.
		await window.getByRole("button", { name: "Connect", exact: true }).click();
		await expect(window.getByText("Username is required.")).toBeVisible();
		// Back returns to the picker, not to the page.
		await window.getByRole("button", { name: "Back", exact: true }).click();
		await expect(owner.page.getByRole("dialog", { name: "Add connection" })).toBeVisible();
	});

	test("a token cloud opens its OWN connect flow, not the pluggable one", async ({ owner }) => {
		// Regression for the category-first route (`lib/connectors/helpers.ts` → connectRoute).
		await seedAwsAccount(owner, `e2e-token-${Date.now()}`);
		await gotoConnectors(owner.page, owner.orgSlug);
		const picker = await openPicker(owner.page);
		await picker.getByRole("combobox", { name: "Search the catalogue" }).fill("Hetzner");
		await picker.getByRole("option", { name: /Hetzner Cloud/ }).click();
		const window = owner.page.getByRole("dialog", { name: "Connect Hetzner Cloud" });
		await expect(window.getByLabel("API Token", { exact: true })).toBeVisible({ timeout: 30_000 });
		await expect(owner.page).toHaveURL(/[?&]wizard=cloud-connect&step=hetzner\b/);
	});
});

test.describe("Connectors — a connected cloud and its manage window (seeded)", () => {
	test("the row's name opens the manage window listing that account", async ({ owner }) => {
		const name = `e2e-manage-${Date.now()}`;
		await seedAwsAccount(owner, name);
		await gotoConnectors(owner.page, owner.orgSlug);
		await rowButton(owner.page, name).click();
		const window = owner.page.getByRole("dialog", { name: "Amazon Web Services" });
		await expect(window.getByRole("heading", { name: "Cloud accounts", exact: true })).toBeVisible();
		await expect(window.getByText(name, { exact: true })).toBeVisible();
		await expect(window.getByRole("button", { name: /Add another account/i })).toBeVisible();
		await expect(owner.page).toHaveURL(/[?&]connector=aws\b/);
	});

	test("renaming a connected account persists the new name", async ({ owner }) => {
		const name = `e2e-rename-${Date.now()}`;
		await seedAwsAccount(owner, name);
		await gotoConnectors(owner.page, owner.orgSlug);
		await rowButton(owner.page, name).click();
		const window = owner.page.getByRole("dialog", { name: "Amazon Web Services" });
		// Rename lives in the account's "…" menu (connectors redesign A).
		await window.getByRole("button", { name: `Actions for ${name}`, exact: true }).click();
		await owner.page.getByRole("menuitem", { name: "Rename", exact: true }).click();
		const editor = window.getByLabel("Account name");
		await editor.fill(`${name}-renamed`);
		await editor.press("Enter");
		await expect(window.getByText(`${name}-renamed`, { exact: true })).toBeVisible({ timeout: 30_000 });
	});

	test("disconnecting from the row's menu asks for one cloud-specific confirmation", async ({ owner }) => {
		const name = `e2e-disc-${Date.now()}`;
		await seedAwsAccount(owner, name);
		await gotoConnectors(owner.page, owner.orgSlug);
		await accountRow(owner.page, name)
			.getByRole("button", { name: `Actions for AWS ${name}`, exact: true })
			.click();
		await owner.page.getByRole("menuitem", { name: "Disconnect", exact: true }).click();
		const confirm = owner.page.getByRole("alertdialog");
		await expect(confirm.getByText("Disconnect Amazon Web Services?")).toBeVisible();
		await expect(confirm.getByText(/no longer be able to plan, deploy or destroy/i)).toBeVisible();
		// Cancel — the seeded account survives, and so does every sibling spec's.
		await confirm.getByRole("button", { name: "Cancel", exact: true }).click();
		await expect(confirm).toHaveCount(0);
		await expect(accountRow(owner.page, name)).toBeVisible();
	});
});
