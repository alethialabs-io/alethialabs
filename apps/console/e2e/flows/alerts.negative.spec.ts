// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The Alerts page — the gated and refused paths: the plan gate on a community (Hobby) org, the
// read-only member, and a destination that stores a secret, including one whose endpoint cannot be
// verified. The happy paths are in alerts.spec.ts.
//
// WHAT THIS FILE ASSERTS. The page is one live surface (Open now over How you get told) whose rules
// and destinations are dialogs addressed in the URL (alerts-overlay.ts). So:
//   · A Hobby org gets the upsell, never the page, and a pasted dialog link opens nothing there.
//   · A member sees both sections but no entry point onto the map, and a rule opened by link reads
//     with every field disabled, no save and a Close.
//   · With the encryption key present, a secret-bearing destination asks for its URL — never for the
//     key — and a webhook that fails its test says why inside the form and saves nothing.
//
// NOTHING HERE SEEDS OR CLEANS ALERT ROWS. alerts.spec.ts owns the team org's alerting tables and
// wipes them between its own describes; these specs run in a different worker at the same time, so
// any assertion here that depended on a seeded rule or destination would be racing that wipe. Every
// assertion below therefore holds for an empty universe and a populated one alike: the dialogs it
// opens are a NEW rule (`?new=1&with=…`), the built-in rule and an add form, none of which reads a row.

import { test, expect } from "../fixtures/qa";
import type { Page } from "@playwright/test";

const ALERTS = (org: string) => `/${org}/~/alerts`;

/** How you get told: the section labelled by the routing map's heading (routing-map.tsx). */
const routingMap = (page: Page) => page.locator("section[aria-labelledby='alerts-routing']");

/** Opens the Alerts page with `query` and waits for the routing map's heading. */
// A link that opens a dialog makes the page behind it inert (aria-hidden), so the page's own heading
// is looked for among hidden nodes too: it is still painted, and `toBeVisible` asks only that.
async function gotoAlerts(page: Page, org: string, query = ""): Promise<void> {
	await page.goto(`${ALERTS(org)}${query}`);
	await expect(page).not.toHaveURL(/\/login/);
	await expect(
		page.getByRole("heading", { name: "How you get told", level: 2, includeHidden: true }),
	).toBeVisible({ timeout: 15_000 });
}

test.describe("Alerts — the plan gate (community org)", () => {
	test("a Hobby org gets the upsell instead of the page", async ({ owner }) => {
		await owner.page.goto(ALERTS(owner.orgSlug!));
		await expect(owner.page).not.toHaveURL(/\/login/);
		await expect(
			owner.page.getByRole("heading", { name: "Find out before your users do" }),
		).toBeVisible({ timeout: 15_000 });
		await expect(owner.page.getByRole("button", { name: /^Upgrade to Pro/ })).toBeVisible();
	});

	// The example of the page with alerting on (components/alerts/alerts-upsell.tsx) is an
	// illustration: `inert` and hidden from assistive technology, so nothing in it can be focused,
	// clicked or read as a control. Its rows are on screen; its headings are not in the outline.
	test("the example under the upsell is inert and hidden from assistive technology", async ({ owner }) => {
		await owner.page.goto(ALERTS(owner.orgSlug!));
		const example = owner.page.locator("[data-slot='alerts-upsell-example']");
		await expect(example).toBeVisible({ timeout: 15_000 });
		await expect(example).toHaveAttribute("aria-hidden", "true");
		await expect(example).toHaveAttribute("inert", "");
		await expect(example.getByText("Deploy failed").first()).toBeVisible();
	});

	test("the upsell offers no rule or destination entry point, and neither section", async ({
		owner,
	}) => {
		await owner.page.goto(ALERTS(owner.orgSlug!));
		await expect(
			owner.page.getByRole("heading", { name: "Find out before your users do" }),
		).toBeVisible({ timeout: 15_000 });
		for (const name of ["Rule", "Destination"]) {
			await expect(owner.page.getByRole("button", { name, exact: true })).toHaveCount(0);
		}
		for (const name of ["Open now", "How you get told"]) {
			await expect(owner.page.getByRole("heading", { name, exact: true })).toHaveCount(0);
		}
	});

	// The dialogs mount under the page, which the plan gate never renders, so a pasted link to one
	// lands on the upsell with no dialog open.
	test("a pasted dialog link opens nothing on a Hobby org", async ({ owner }) => {
		const links = [
			{ query: "?new=1", dialog: "New rule" },
			{ query: "?add=1&type=email", dialog: "Add Email" },
			{ query: "?rule=builtin:builtin", dialog: "Problems with alerting" },
		];
		for (const { query, dialog } of links) {
			await owner.page.goto(`${ALERTS(owner.orgSlug!)}${query}`);
			await expect(
				owner.page.getByRole("heading", { name: "Find out before your users do" }),
			).toBeVisible({ timeout: 15_000 });
			await expect(owner.page.getByRole("dialog", { name: dialog, exact: true })).toHaveCount(0);
		}
	});
});

test.describe("Alerts — a read-only member", () => {
	// The positive control the persona-integrity rule requires: a member with no access at all
	// renders the org 404 everywhere, and a 404 satisfies every "the control is absent" assertion for
	// the wrong reason. So the denial is only meaningful next to something the member DOES see — the
	// same two sections the owner of this org sees.
	test("sees the page, since the org's plan unlocks it", async ({ member }) => {
		await member.page.goto(ALERTS(member.orgSlug!));
		await expect(member.page).not.toHaveURL(/\/login/);
		for (const name of ["Open now", "How you get told"]) {
			await expect(
				member.page.getByRole("heading", { name, level: 2, exact: true }),
			).toBeVisible({ timeout: 15_000 });
		}
	});

	// The map gives a reader who cannot manage alerts no entry point at all (routing-map.tsx: the
	// heading's actions and each destination's `+` are `canManage`-only). The built-in rule's node is
	// asserted PRESENT first, so the absences are about a map that rendered.
	test("the map offers no new rule, no new destination and no rule to a destination", async ({
		member,
	}) => {
		await gotoAlerts(member.page, member.orgSlug!);
		const map = routingMap(member.page);
		await expect(map.getByRole("button", { name: /^Problems with alerting:/ })).toHaveCount(1, {
			timeout: 15_000,
		});
		for (const name of ["Rule", "Destination"]) {
			await expect(map.getByRole("button", { name, exact: true })).toHaveCount(0);
		}
		await expect(map.getByRole("button", { name: /^New rule to / })).toHaveCount(0);
	});

	// A rule opens for a member with every control disabled and no save (rule-dialog.tsx:
	// `readOnly = !hub.canManage`). A NEW rule by link, so nothing here depends on a seeded row.
	test("a rule opened by link is read only: a disabled name, no Create rule, only Close", async ({
		member,
	}) => {
		await gotoAlerts(member.page, member.orgSlug!, "?new=1&with=system.deploy.failed");
		const dialog = member.page.getByRole("dialog", { name: "New rule", exact: true });
		await expect(dialog).toBeVisible();
		await expect(dialog.getByLabel("Name", { exact: true })).toBeDisabled();
		await expect(dialog.getByRole("button", { name: "Create rule" })).toHaveCount(0);
		await expect(dialog.getByRole("button", { name: "Add signal" })).toHaveCount(0);
		await expect(dialog.getByRole("button", { name: "Add a destination" })).toHaveCount(0);
		await expect(dialog.getByRole("button", { name: "More actions" })).toHaveCount(0);
		// The footer's own button reads Close, not Cancel. (The dialog's corner close is also named
		// Close, so the footer is addressed by its slot.)
		const footer = dialog.locator("[data-slot='dialog-footer']");
		await expect(footer.getByRole("button", { name: "Close", exact: true })).toBeVisible();
		await expect(footer.getByRole("button", { name: "Cancel" })).toHaveCount(0);
	});

	test("the built-in rule opens for a member too, read only", async ({ member }) => {
		await gotoAlerts(member.page, member.orgSlug!, "?rule=builtin:builtin");
		const dialog = member.page.getByRole("dialog", { name: "Problems with alerting", exact: true });
		await expect(dialog).toBeVisible();
		await expect(dialog.getByText(/A destination that is down cannot be its own alarm/)).toBeVisible();
		await expect(dialog.getByRole("button", { name: "More actions" })).toHaveCount(0);
	});

	// destination-dialogs.tsx opens its writing layers (add, edit, rotate, pause, delete) only for a
	// manager, so a pasted link to one lands on the page with nothing open.
	test("a pasted link to add a destination opens nothing for a member", async ({ member }) => {
		await gotoAlerts(member.page, member.orgSlug!, "?add=1&type=email");
		await expect(member.page.getByRole("dialog")).toHaveCount(0);
	});
});

test.describe("Alerts — a secret-bearing destination, now that the leg promises a key", () => {
	// WHY THESE TWO TESTS EXIST. Every destination but Email keeps a credential, which needs
	// ALETHIA_CRED_ENCRYPTION_KEY. Before #4456 no gate leg set one, so the console refused to take a
	// credential and the only reachable assertion was that refusal. The `qa` leg now promises
	// `encryption`, so the paths the refusal stood in for are reachable: the submit is LIVE for a
	// destination that stores a secret, and a webhook whose endpoint cannot be verified reports that
	// failure to the user.
	//
	// `@needs:encryption` on both: on a leg that stops promising it these are RED, never a green skip
	// (helpers/capabilities.ts).
	//
	// STILL SEEDS AND CLEANS NOTHING, per this file's header: addChannel verifies BEFORE the insert
	// (app/server/actions/alerts.ts — "a channel never exists unverified"), so the failing path below
	// writes no row, and the passing assertions read the form, not the map.

	// BOTH url-credential types, not one: Microsoft Teams is a chat URL and Webhook is the one whose
	// signing secret the server generates, and the missing-key reason is computed per type
	// (destination-dialogs.tsx: `needsKey = meta.credential !== "email" && !hub.encryptionConfigured`).
	//
	// ⚠ THE REASON BESIDE THE BUTTON IS THE DISCRIMINATING ASSERTION. `why` checks `needsKey` FIRST, so
	// with an empty URL the note reads "Fill in the URL." only when the key is configured; without it,
	// it would read "Secret storage is not set up on this server." whatever else is filled. Each type's
	// own URL field is anchored first, so the note is read on that type's form and no other.
	test(
		"a secret-bearing destination asks for its URL, not a key, and its submit goes live",
		{ tag: "@needs:encryption" },
		async ({ team }) => {
			const types = [
				{ type: "teams", title: "Add Microsoft Teams", urlField: "Microsoft Teams webhook URL" },
				{ type: "webhook", title: "Add Webhook", urlField: "Payload URL" },
			];
			for (const { type, title, urlField } of types) {
				await gotoAlerts(team.page, team.orgSlug!, `?add=1&type=${type}`);
				const form = team.page.getByRole("dialog", { name: title, exact: true });
				const url = form.getByLabel(urlField, { exact: true });
				await expect(url).toBeVisible({ timeout: 10_000 });
				const note = form.getByRole("note");
				await expect(note).toHaveText("Fill in the URL.");
				await expect(form.getByText("Secret storage is not set up on this server.")).toHaveCount(0);

				await url.fill("https://alerts.example.com/e2e-hook");
				await expect(note).toHaveCount(0);
				await expect(form.getByRole("button", { name: "Add destination" })).toBeEnabled();
			}
		},
	);

	// THE PATH THE MISSING KEY MADE UNREACHABLE. addChannel checks the key, then verifies the endpoint,
	// so the outbound guard's answer proves the key check passed.
	//
	// 198.51.100.9 is TEST-NET-2 (RFC 5737, reserved for documentation and guaranteed unroutable).
	// lib/net/ssrf-guard.ts refuses it at CLASSIFICATION — `dns.lookup` short-circuits an IP literal,
	// so this test opens no socket, waits on no resolver and cannot flake on either.
	//
	// ⚠ THE ASSERTION NAMES THE GUARD'S SENTENCE. Two other failures reach the same "Test not
	// delivered" box: the missing-key error and the rate limiter's "Too many attempts". Both would
	// satisfy a bare "a failure appeared" — the first VACUOUSLY, since it is the state this test exists
	// to prove is over. The guard's refusal is one fixed sentence (`UNREACHABLE_DESTINATION`), which
	// only the guard path produces. The address must NOT be echoed: the sentence is the whole answer.
	test(
		"a webhook whose endpoint cannot be verified says so in the form, and creates nothing",
		{ tag: "@needs:encryption" },
		async ({ team }) => {
			await gotoAlerts(team.page, team.orgSlug!, "?add=1&type=webhook");
			const form = team.page.getByRole("dialog", { name: "Add Webhook", exact: true });
			await form.getByLabel("Channel name", { exact: true }).fill(`e2e-unreachable-${Date.now()}`);
			await form.getByLabel("Payload URL", { exact: true }).fill("https://198.51.100.9/e2e-alerts-webhook");
			await form.getByRole("button", { name: "Add destination" }).click();

			const failure = form.getByRole("alert");
			await expect(failure).toContainText("Test not delivered", { timeout: 20_000 });
			await expect(failure).toContainText("This destination isn't publicly reachable over HTTPS.");
			await expect(failure).not.toContainText("198.51.100.9");
			await expect(failure).not.toContainText("ALETHIA_CRED_ENCRYPTION_KEY");
			await expect(failure).not.toContainText("Too many attempts");
			// A refused test persists NOTHING: the form stays open on its answer instead of moving to a
			// new destination's detail (`?open=<id>`).
			await expect(form).toBeVisible();
			await expect(team.page).toHaveURL(/[?&]type=webhook/);
			await expect(team.page).not.toHaveURL(/[?&]open=/);
		},
	);
});
