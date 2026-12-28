// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Negative / edge / permission paths for the Connectors page (redesign 2026-12-26): the Add
// connection picker lists no dead entry — a managed cloud whose platform credentials are absent, a
// coming-soon connector and a cloud this deployment does not offer are simply not there — client-side
// validation in the connect flows, and the member's read-only page.
//
// Happy paths live in connectors.spec.ts; read its header for what the page is now.

import type { Page } from "@playwright/test";
import { test, expect } from "../fixtures/qa";
import { seedCloudIdentity } from "../helpers/seed";

// The connectors route reads the catalogue with per-provider health — allow generous headroom.
test.describe.configure({ timeout: 120_000 });

/**
 * Opens the Add connection picker straight from its URL (`?add=1`), which works whether the org's
 * page shows the table or Start here, and returns it once its search box is there.
 */
async function openPicker(page: Page, orgSlug: string) {
	await page.goto(`/${orgSlug}/~/connectors?add=1`, { waitUntil: "commit" });
	const picker = page.getByRole("dialog", { name: "Add connection" });
	await expect(picker).toBeVisible({ timeout: 60_000 });
	await expect(picker.getByRole("combobox", { name: "Search the catalogue" })).toBeVisible();
	return picker;
}

/** Searches the picker for `term`. */
async function searchPicker(picker: ReturnType<Page["getByRole"]>, term: string): Promise<void> {
	await picker.getByRole("combobox", { name: "Search the catalogue" }).fill(term);
}

test.describe("Connectors — the picker lists no dead entry", () => {
	test("a managed cloud with no platform credentials is not offered", async ({ owner }) => {
		// `computePlatformConfigured()` gates aws/gcp/azure/alibaba on the OIDC signing key, which the
		// release-gate job does not set; the picker leaves out a flow this instance cannot run
		// (`notPickable` → `not_configured`) rather than drawing a pill beside a doomed Connect.
		const picker = await openPicker(owner.page, owner.orgSlug);
		await searchPicker(picker, "Microsoft Azure");
		await expect(picker.getByRole("option", { name: /^Microsoft Azure/ })).toHaveCount(0);
	});

	test("a coming-soon connector is not offered", async ({ owner }) => {
		const picker = await openPicker(owner.page, owner.orgSlug);
		await searchPicker(picker, "Amazon ECR (cross-account)");
		await expect(picker.getByRole("option", { name: /Amazon ECR \(cross-account\)/ })).toHaveCount(0);
		await expect(picker.getByText("Coming soon", { exact: true })).toHaveCount(0);
	});

	test("a cloud this deployment does not offer is not offered, and can be requested", async ({ owner }) => {
		const picker = await openPicker(owner.page, owner.orgSlug);
		await searchPicker(picker, "DigitalOcean");
		await expect(picker.getByRole("option", { name: /^DigitalOcean$/ })).toHaveCount(0);
		// The footer names the clouds a person can ask for instead.
		await expect(picker.getByText(/Need another cloud\?/)).toBeVisible();
	});
});

test.describe("Connectors — connect-flow validation", () => {
	test("the token-cloud flow refuses a token that is too short", async ({ owner }) => {
		await owner.page.goto(`/${owner.orgSlug}/~/connectors?wizard=cloud-connect&step=hetzner`, { waitUntil: "commit" });
		const window = owner.page.getByRole("dialog", { name: "Connect Hetzner Cloud" });
		const token = window.getByLabel("API Token", { exact: true });
		await expect(token).toBeVisible({ timeout: 60_000 });
		await token.fill("too-short");
		// The form says what is wrong when Connect is pressed (#6842), and sends nothing.
		await window.getByRole("button", { name: "Connect", exact: true }).click();
		await expect(window.getByText("Enter a valid Hetzner API token.")).toBeVisible();
	});

	test("the api-key flow reports the SECOND missing field once the first is filled", async ({ owner }) => {
		await owner.page.goto(`/${owner.orgSlug}/~/connectors?connect=dockerhub`, { waitUntil: "commit" });
		const window = owner.page.getByRole("dialog", { name: "Connect Docker Hub" });
		await expect(window.getByLabel(/^Username/)).toBeVisible({ timeout: 60_000 });
		await window.getByLabel(/^Username/).fill("e2e-fake-user");
		await window.getByRole("button", { name: "Connect", exact: true }).click();
		await expect(window.getByText("Access Token is required.")).toBeVisible();
	});
});

test.describe("Connectors — member permissions (read-only)", () => {
	// READ `flows/_persona-integrity.spec.ts` BEFORE TRUSTING A RESULT HERE. A member with no access
	// at all renders the org 404 on every route, and an absence assertion then passes while measuring
	// nothing. So the member's page is first asserted to RENDER its read-only line, and the denial is
	// COMPARATIVE — the owner of the same org is asked for the same thing in the same test.
	test("the member's page renders, and says it is read-only for them", async ({ member, team }) => {
		await seedCloudIdentity({ userId: team.userId!, orgId: team.orgId! }, { provider: "aws", name: `e2e-member-${Date.now()}` });
		await member.page.goto(`/${member.orgSlug}/~/connectors`, { waitUntil: "commit" });
		await expect(member.page).not.toHaveURL(/\/login/);
		await expect(member.page.locator('[data-slot="connectors-read-only"]')).toBeVisible({ timeout: 60_000 });
		await expect(member.page.getByRole("rowheader", { name: "Clouds", exact: true })).toBeVisible();
	});

	test("a member without manage rights sees the picker's entries drawn disabled with the reason", async ({
		member,
		team,
	}) => {
		const owners = await openPicker(team.page, team.orgSlug);
		await searchPicker(owners, "Docker Hub");
		await expect(owners.getByRole("option", { name: /Docker Hub/ })).toBeEnabled();

		const members = await openPicker(member.page, member.orgSlug);
		await searchPicker(members, "Docker Hub");
		const denied = members.getByRole("option", { name: /Docker Hub/ });
		await expect(denied).toBeVisible();
		await expect(denied).toHaveAccessibleDescription(/doesn't allow this/);
	});
});

// NO unauthenticated-bounce test here on purpose: `flows/cross-cutting.negative.spec.ts` already
// drives an anonymous visitor at `/{org}/~/connectors` and asserts both the /login redirect and
// that the authed shell did not leak.
