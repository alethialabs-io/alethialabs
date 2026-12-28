// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The Alerts page — the happy paths, driven as the `team` (Pro) persona because the whole page is
// behind the `alerting` entitlement. The Hobby upsell, the read-only member and the verification
// failure live in alerts.negative.spec.ts.
//
// WHAT THIS FILE ASSERTS. The page is ONE live surface (alerts final design 2026-12-26, §1): "Open now"
// over "How you get told" (the routing map), and nothing else. Rules, destinations, alerts and
// deliveries are dialogs addressed in the URL (§4, components/alerts/alerts-overlay.ts), so:
//
//   · The page draws exactly those two section headings, and none of the old Policies / Channels /
//     Activity sections. Open now's empty answers go through `@repo/ui/empty`.
//   · A destination is added from the map's "Destination" button: type picker → form, the reason a
//     submit is off sits beside the disabled button, and a successful add lands on its detail.
//   · A destination's detail sends a test; Pause asks first (and Cancel leaves it sending); Resume
//     does not ask; Delete names what stops arriving and what then reaches nobody.
//   · A rule is started from the map's "Rule" button: signal picker → form, with the reason a save is
//     off beside it. An existing rule's "Turn off" fires at once with an Undo toast; "Delete rule…"
//     opens a confirm that offers "Turn it off instead".
//   · Open now lists a seeded alert; its preview opens `?alert=`, whose timeline opens `?delivery=`.
//   · Every dialog URL opens directly, and Escape (or the close button) removes only its own key.
//
// The destructive controls are cross-referenced to apps/console/destructive-actions.yaml in a comment
// on each test (alerts.channel.disable, alerts.channel.delete, alerts.policy.disable,
// alerts.policy.delete); e2e/audit drives those entries on its own.
//
// WHAT WAS DROPPED, because its subject no longer exists: the three filter stores (`channel*`,
// `policy*`, `activity*`) and their facet counts, the rail's `option`-vs-pill role split, the
// per-section Docs links and count pills, the Enabled switches, the inline rename save bar and the
// delivery ledger table. Open now's own filters are covered by its component test.
//
// `mode: "default"` — THE FILE RUNS SEQUENTIALLY IN ONE WORKER. The config is `fullyParallel`, and
// this file's fixtures are ORG-WIDE: `cleanAlerts()` wipes every alerting row for the team org, so
// under full parallelism one describe's `beforeAll` deletes the rows another describe is
// mid-assertion on. `default` and not `serial`: serial SKIPS every later test once one fails, and the
// ratchet refuses an unrecorded skip — a red would silently become many.

import { test, expect } from "../fixtures/qa";
import type { Page } from "@playwright/test";
import {
	cleanAlerts,
	seedAlert,
	seedChannel,
	seedDelivery,
	seedRule,
} from "../helpers/seed-alerts";
import type { Owner } from "../helpers/seed";

test.describe.configure({ mode: "default" });

const ALERTS = (org: string) => `/${org}/~/alerts`;

/** Escapes `s` for a RegExp. */
function re(s: string): string {
	return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Open now: `<section id="open">` (open-now.tsx). */
const openNow = (page: Page) => page.locator("section#open");

/** How you get told: the section labelled by the map's heading (routing-map.tsx). */
const routingMap = (page: Page) => page.locator("section[aria-labelledby='alerts-routing']");

/**
 * A destination's node on the map. Its name is the destination's name followed by its type line
 * ("Email", "Webhook"), so it is matched as a prefix ending at a word boundary — the "New rule to
 * <name>" button beside it does not start with the name.
 */
const destinationNode = (page: Page, name: string) =>
	routingMap(page).getByRole("button", { name: new RegExp(`^${re(name)}(\\s|$)`) });

/** A rule's node on the map. Its accessible name is `<rule>: <signals>, to <destinations>[. Off]`. */
const ruleNode = (page: Page, name: string) =>
	routingMap(page).getByRole("button", { name: new RegExp(`^${re(name)}:`) });

/** A toast (`@repo/ui/notify`): role `status`, named by its message. */
const toast = (page: Page, say: string) => page.getByRole("status", { name: say, exact: true });

/** Opens the Alerts page (optionally with a query) and waits for the routing map's heading. */
// A link that opens a dialog makes the page behind it inert (aria-hidden), so the page's own heading
// is looked for among hidden nodes too: it is still painted, and `toBeVisible` asks only that.
async function gotoAlerts(page: Page, org: string, query = ""): Promise<void> {
	await page.goto(`${ALERTS(org)}${query}`);
	await expect(page).not.toHaveURL(/\/login/);
	await expect(
		page.getByRole("heading", { name: "How you get told", level: 2, includeHidden: true }),
	).toBeVisible({ timeout: 15_000 });
}

/** The persona as the seed helpers take it. */
function ownerOf(team: { userId?: string; orgId?: string }): Owner {
	return { userId: team.userId!, orgId: team.orgId! };
}

test.describe("Alerts — the page", () => {
	test("a Pro org gets Open now over How you get told, and none of the old sections", async ({
		team,
	}) => {
		await gotoAlerts(team.page, team.orgSlug!);
		for (const name of ["Open now", "How you get told"]) {
			await expect(team.page.getByRole("heading", { name, level: 2, exact: true })).toBeVisible();
		}
		// Asserted after the two headings above are PRESENT, so the absences are not vacuous.
		for (const name of ["Policies", "Channels", "Activity"]) {
			await expect(team.page.getByRole("heading", { name, exact: true })).toHaveCount(0);
		}
		for (const id of ["policies", "channels", "activity"]) {
			await expect(team.page.locator(`#${id}`)).toHaveCount(0);
		}
	});

	test("the routing map offers a manager a new rule and a new destination", async ({ team }) => {
		await gotoAlerts(team.page, team.orgSlug!);
		const map = routingMap(team.page);
		await expect(map.getByRole("button", { name: "Rule", exact: true })).toBeVisible();
		await expect(map.getByRole("button", { name: "Destination", exact: true })).toBeVisible();
	});

	test("an authenticated Pro user is never bounced to login", async ({ team }) => {
		await team.page.goto(ALERTS(team.orgSlug!));
		await expect(team.page).not.toHaveURL(/\/login/);
	});
});

test.describe("Alerts — empty states", () => {
	test.beforeAll(async ({ team }) => {
		await cleanAlerts(team.orgId!);
	});

	// An org with no rule, and so no alert: the first-run answer (it follows the rules that are on, not
	// whether an alert ever existed — an org whose rules have matched nothing yet is quiet), through the shared EmptyState, with
	// no resolved disclosure and no filter bar (Open now shows its toolbar only when there is
	// something to filter).
	test("an org with no alert says nothing is watching yet, and offers no history or filters", async ({
		team,
	}) => {
		await gotoAlerts(team.page, team.orgSlug!);
		const section = openNow(team.page);
		const empty = section.locator("[data-slot='empty']");
		await expect(empty).toBeVisible();
		await expect(empty.getByText("Nothing is watching yet", { exact: true })).toBeVisible();
		await expect(section.getByRole("listbox", { name: "Open alerts" })).toHaveCount(0);
		await expect(section.getByRole("button", { name: "Resolved in the last 7 days" })).toHaveCount(0);
		await expect(section.getByPlaceholder("Search alerts")).toHaveCount(0);
	});

	// A new org's map leads with the recommended rules. "Choose rules" opens `?recommended=1`, where all
	// six start picked; the dialog is cancelled, so the org stays empty for the tests after it.
	test("with no rule, the map offers the recommended rules, and Choose rules opens them all picked", async ({
		team,
	}) => {
		await gotoAlerts(team.page, team.orgSlug!);
		const map = routingMap(team.page);
		await expect(map.getByRole("button", { name: "Turn on 6 rules", exact: true })).toBeVisible();
		await map.getByRole("button", { name: "Choose rules", exact: true }).click();
		await expect(team.page).toHaveURL(/[?&]recommended=1/);
		const dialog = team.page.getByRole("dialog", { name: "Recommended rules" });
		await expect(dialog.getByRole("button", { name: "Turn on 6 rules" })).toBeEnabled();
		await dialog.getByRole("button", { name: "Cancel" }).click();
		await expect(team.page).not.toHaveURL(/[?&]recommended=/);
	});

	test("with no rule, the map draws only the built-in one and offers the coverage toggle", async ({
		team,
	}) => {
		await gotoAlerts(team.page, team.orgSlug!);
		const map = routingMap(team.page);
		await expect(map.getByRole("button", { name: /^Problems with alerting:/ })).toHaveCount(1);
		await expect(map.getByRole("switch", { name: "Show signals that reach nobody" })).toBeVisible();
	});

	// Seeds a rule that is on and a RESOLVED alert, so it runs after the first-run tests above. The quiet
	// state follows the rules that are on (one here), not whether an alert ever existed.
	test("with every alert resolved, it says nothing is wrong and keeps the history one click away", async ({
		team,
	}) => {
		const title = `e2e-resolved-${Date.now()}`;
		const rule = await seedRule(ownerOf(team), { enabled: true });
		await seedAlert(ownerOf(team), { title, status: "resolved", ruleId: rule.id });
		await gotoAlerts(team.page, team.orgSlug!);
		const section = openNow(team.page);
		const empty = section.locator("[data-slot='empty']");
		await expect(empty.getByText("Nothing is wrong right now", { exact: true })).toBeVisible();
		await expect(empty).toContainText("1 rule is watching.");
		await section.getByRole("button", { name: "Resolved in the last 7 days" }).click();
		await expect(team.page).toHaveURL(/[?&]history=1/);
		await expect(section.getByText(title, { exact: true })).toBeVisible({ timeout: 15_000 });
	});

	// Seeds an OPEN alert, so it runs last in this describe.
	test("a filter that matches nothing says so, and Clear filters brings the alert back", async ({
		team,
	}) => {
		const title = `e2e-filtered-${Date.now()}`;
		await seedAlert(ownerOf(team), { title });
		await gotoAlerts(team.page, team.orgSlug!, "?search=zzz-no-such-alert");
		const section = openNow(team.page);
		await expect(
			section.locator("[data-slot='empty']").getByText("No alert matches these filters", { exact: true }),
		).toBeVisible({ timeout: 15_000 });
		await section.getByRole("button", { name: "Clear filters" }).click();
		await expect(team.page).not.toHaveURL(/[?&]search=/, { timeout: 15_000 });
		await expect(
			section.getByRole("listbox", { name: "Open alerts" }).getByRole("option").filter({ hasText: title }),
		).toBeVisible({ timeout: 15_000 });
	});
});

test.describe("Alerts — adding a destination", () => {
	test.beforeAll(async ({ team }) => {
		await cleanAlerts(team.orgId!);
	});

	/** Opens the type picker from the map's "Destination" button and returns the dialog. */
	async function openPicker(page: Page, org: string) {
		await gotoAlerts(page, org);
		await routingMap(page).getByRole("button", { name: "Destination", exact: true }).click();
		const dialog = page.getByRole("dialog", { name: "Add destination", exact: true });
		await expect(dialog).toBeVisible();
		await expect(page).toHaveURL(/[?&]add=1/);
		return dialog;
	}

	/** Opens the Email form through the picker and returns it. */
	async function openEmailForm(page: Page, org: string) {
		const picker = await openPicker(page, org);
		await picker.getByRole("button", { name: /^Email/ }).click();
		const form = page.getByRole("dialog", { name: "Add Email", exact: true });
		await expect(form).toBeVisible();
		await expect(page).toHaveURL(/[?&]type=email/);
		return form;
	}

	test("the type picker groups the destinations, and picking Email opens its form", async ({
		team,
	}) => {
		const picker = await openPicker(team.page, team.orgSlug!);
		for (const group of ["Email and webhooks", "On-call", "Chat"]) {
			await expect(picker.getByRole("group", { name: group })).toBeVisible();
		}
		await picker.getByRole("button", { name: /^Email/ }).click();
		await expect(team.page.getByRole("dialog", { name: "Add Email", exact: true })).toBeVisible();
	});

	test("a blank name is refused inline, with the reason beside the disabled Add", async ({
		team,
	}) => {
		const form = await openEmailForm(team.page, team.orgSlug!);
		await form.getByLabel("Channel name", { exact: true }).fill("");
		await expect(form.getByText("Name your channel", { exact: true })).toBeVisible();
		await expect(form.getByRole("note")).toHaveText("Fill in the name.");
		await expect(form.getByRole("button", { name: "Add destination" })).toBeDisabled();
	});

	test("no recipients is refused before any server call", async ({ team }) => {
		const form = await openEmailForm(team.page, team.orgSlug!);
		await expect(form.getByRole("note")).toHaveText("Choose at least one person.");
		await expect(form.getByRole("button", { name: "Add destination" })).toBeDisabled();
	});

	test("the recipients editor rejects a malformed address", async ({ team }) => {
		const form = await openEmailForm(team.page, team.orgSlug!);
		const input = form.getByRole("textbox", { name: "Add recipient email" });
		await input.fill("not-an-email");
		await input.press("Enter");
		await expect(form.getByText("Not a valid email: not-an-email")).toBeVisible();
	});

	test("the happy path sends a test, lands on the destination, and draws it on the map", async ({
		team,
	}) => {
		const name = `e2e-email-${Date.now()}`;
		const form = await openEmailForm(team.page, team.orgSlug!);
		await form.getByLabel("Channel name", { exact: true }).fill(name);
		// Alert email goes only to members of the organization: the persona itself is one.
		const input = form.getByRole("textbox", { name: "Add recipient email" });
		await input.fill(team.email);
		await input.press("Enter");
		await form.getByRole("button", { name: "Add destination" }).click();

		// A successful add replaces the form with the new destination's detail (`?open=<id>`).
		const detail = team.page.getByRole("dialog", { name, exact: true });
		await expect(detail).toBeVisible({ timeout: 20_000 });
		await expect(team.page).toHaveURL(/[?&]open=/);
		await expect(team.page).not.toHaveURL(/[?&]add=/);

		await team.page.keyboard.press("Escape");
		await expect(detail).toBeHidden();
		await expect(destinationNode(team.page, name)).toBeVisible({ timeout: 15_000 });
	});
});

test.describe("Alerts — a destination's detail", () => {
	let channelName: string;
	let ruleName: string;

	test.beforeAll(async ({ team }) => {
		await cleanAlerts(team.orgId!);
		const owner = ownerOf(team);
		channelName = `e2e-detail-${Date.now()}`;
		const ch = await seedChannel(owner, {
			type: "email",
			name: channelName,
			recipients: ["ops@e2e.test"],
			verified: true,
		});
		ruleName = `e2e-userof-${Date.now()}`;
		await seedRule(owner, {
			name: ruleName,
			eventPatterns: ["system.deploy.failed"],
			enabled: true,
			channelIds: [ch.id],
		});
	});

	test("opening a destination from the map shows its type and the rules that use it", async ({
		team,
	}) => {
		await gotoAlerts(team.page, team.orgSlug!);
		await destinationNode(team.page, channelName).click();
		const detail = team.page.getByRole("dialog", { name: channelName, exact: true });
		await expect(detail).toBeVisible();
		await expect(team.page).toHaveURL(/[?&]open=/);
		await expect(detail.getByText("Used by", { exact: true })).toBeVisible();
		await expect(detail.getByRole("button", { name: ruleName, exact: true })).toBeVisible();
		await expect(detail.getByRole("button", { name: "Send test" })).toBeVisible();
	});

	test("Send test reaches a member's address and says it was delivered", async ({ team }) => {
		const name = `e2e-test-${Date.now()}`;
		// A member's address: the test send goes only to members.
		const ch = await seedChannel(ownerOf(team), {
			type: "email",
			name,
			recipients: [team.email],
			verified: false,
		});
		await gotoAlerts(team.page, team.orgSlug!, `?open=${ch.id}`);
		const detail = team.page.getByRole("dialog", { name, exact: true });
		await detail.getByRole("button", { name: "Send test" }).click();
		await expect(detail.getByText("Test delivered", { exact: true })).toBeVisible({ timeout: 20_000 });
	});

	// registry: alerts.channel.disable — menuitem "Pause…", confirm-dialog "Pause <name>?", confirm_action
	// "Pause". Opened and CANCELLED: nothing mutates on the menu item alone.
	test("pausing asks first, and Cancel leaves the destination sending", async ({ team }) => {
		const name = `e2e-pause-${Date.now()}`;
		const ch = await seedChannel(ownerOf(team), {
			type: "email",
			name,
			recipients: ["x@e2e.test"],
			verified: true,
		});
		await gotoAlerts(team.page, team.orgSlug!, `?open=${ch.id}`);
		const detail = team.page.getByRole("dialog", { name, exact: true });
		await detail.getByRole("button", { name: "More actions" }).click();
		await team.page.getByRole("menuitem", { name: "Pause…" }).click();

		const confirm = team.page.getByRole("dialog", { name: `Pause ${name}?`, exact: true });
		await expect(confirm).toBeVisible();
		await expect(team.page).toHaveURL(new RegExp(`[?&]confirm=dest-pause(%3A|:)${ch.id}`));
		await expect(confirm.getByRole("button", { name: "Pause", exact: true })).toBeVisible();

		await confirm.getByRole("button", { name: "Cancel" }).click();
		await expect(confirm).toBeHidden();
		await expect(team.page).not.toHaveURL(/[?&]confirm=/);
		// Still sending: the detail carries no Paused notice, and its menu still offers Pause.
		await expect(detail.getByText("Nothing is queued while it is paused", { exact: false })).toHaveCount(0);
		await detail.getByRole("button", { name: "More actions" }).click();
		await expect(team.page.getByRole("menuitem", { name: "Pause…" })).toBeVisible();
	});

	// The other half of the asymmetry the registry entry states: resuming is the same mutation with
	// `enabled: true`, and it starts sending again, so it asks nothing.
	test("resuming a paused destination fires with no confirmation", async ({ team }) => {
		const name = `e2e-paused-${Date.now()}`;
		const ch = await seedChannel(ownerOf(team), {
			type: "email",
			name,
			recipients: ["x@e2e.test"],
			enabled: false,
		});
		await gotoAlerts(team.page, team.orgSlug!, `?open=${ch.id}`);
		const detail = team.page.getByRole("dialog", { name, exact: true });
		const pausedNote = detail.getByText("Nothing is queued while it is paused, so resuming does not send a backlog.");
		await expect(pausedNote).toBeVisible();

		await detail.getByRole("button", { name: "More actions" }).click();
		await team.page.getByRole("menuitem", { name: "Resume" }).click();
		await expect(team.page.getByRole("dialog", { name: `Pause ${name}?`, exact: true })).toHaveCount(0);
		await expect(pausedNote).toHaveCount(0, { timeout: 15_000 });
	});

	// registry: alerts.channel.delete — menuitem "Delete…", confirm-dialog "Delete <name>?", confirm_action
	// "Delete destination". The confirm names what stops arriving and what then reaches nobody.
	test("the delete confirm names what stops and what reaches nobody, and confirming removes it", async ({
		team,
	}) => {
		const owner = ownerOf(team);
		const name = `e2e-doomed-${Date.now()}`;
		const lone = `e2e-lone-${Date.now()}`;
		const ch = await seedChannel(owner, {
			type: "email",
			name,
			recipients: ["x@e2e.test"],
			verified: true,
		});
		await seedRule(owner, { name: lone, eventPatterns: ["system.deploy.failed"], channelIds: [ch.id] });
		await gotoAlerts(team.page, team.orgSlug!, `?open=${ch.id}`);
		const detail = team.page.getByRole("dialog", { name, exact: true });
		await detail.getByRole("button", { name: "More actions" }).click();
		await team.page.getByRole("menuitem", { name: "Delete…" }).click();

		const confirm = team.page.getByRole("dialog", { name: `Delete ${name}?`, exact: true });
		await expect(confirm).toBeVisible();
		await expect(confirm.getByText(`These stop arriving at ${name}:`, { exact: true })).toBeVisible();
		await expect(confirm.getByRole("listitem").filter({ hasText: lone })).toHaveCount(1);
		await expect(confirm.getByText(`${lone} will reach nobody outside Alethia`, { exact: true })).toBeVisible();
		// The softer action sits beside the destructive one.
		await expect(confirm.getByRole("button", { name: "Pause instead" })).toBeVisible();

		await confirm.getByRole("button", { name: "Delete destination" }).click();
		await expect(toast(team.page, "Destination deleted")).toBeVisible({ timeout: 15_000 });
		await expect(confirm).toBeHidden();
		await expect(detail).toBeHidden();
		await expect(team.page).not.toHaveURL(/[?&]open=/);
		await expect(destinationNode(team.page, name)).toHaveCount(0, { timeout: 15_000 });
	});
});

test.describe("Alerts — a new rule", () => {
	let channelName: string;

	test.beforeAll(async ({ team }) => {
		await cleanAlerts(team.orgId!);
		channelName = `e2e-rule-ch-${Date.now()}`;
		await seedChannel(ownerOf(team), {
			type: "email",
			name: channelName,
			recipients: ["ops@e2e.test"],
			verified: true,
		});
	});

	test("the picker opens from the map, and a search with no match says what Alethia alerts on", async ({
		team,
	}) => {
		await gotoAlerts(team.page, team.orgSlug!);
		await routingMap(team.page).getByRole("button", { name: "Rule", exact: true }).click();
		const picker = team.page.getByRole("dialog", { name: "New rule", exact: true });
		await expect(picker).toBeVisible();
		await expect(team.page).toHaveURL(/[?&]new=1/);
		await picker.getByRole("textbox", { name: "Search signals" }).fill("pod oom");
		await expect(picker.getByText(/Pod and node alerts come from the cluster/)).toBeVisible();
	});

	test("a blank name is refused, with the reason beside the disabled Create rule", async ({
		team,
	}) => {
		await gotoAlerts(team.page, team.orgSlug!, "?new=1&with=system.deploy.failed");
		const form = team.page.getByRole("dialog", { name: "New rule", exact: true });
		const name = form.getByLabel("Name", { exact: true });
		// A new rule starts named after its first signal, in production for a deploy failure.
		await expect(name).toHaveValue("Deploy failed in production");
		await name.fill("");
		await expect(form.getByRole("note")).toHaveText("Give the rule a name.");
		await expect(form.getByRole("button", { name: "Create rule" })).toBeDisabled();
	});

	// This org has no Owners-and-admins destination (cleanAlerts removed every channel), so a notice
	// rule starts with nowhere to go — and notices never appear in-app.
	test("a notice with nowhere to go is refused: notices never appear in-app", async ({ team }) => {
		await gotoAlerts(team.page, team.orgSlug!, "?new=1&with=system.job.succeeded");
		const form = team.page.getByRole("dialog", { name: "New rule", exact: true });
		await expect(form.getByRole("note")).toHaveText("Notices never appear in-app. Choose where to send them.");
		await expect(form.getByRole("button", { name: "Create rule" })).toBeDisabled();
	});

	test("the happy path picks a signal, routes it to a destination, and draws the rule on the map", async ({
		team,
	}) => {
		const ruleName = `e2e-rule-${Date.now()}`;
		await gotoAlerts(team.page, team.orgSlug!);
		await routingMap(team.page).getByRole("button", { name: "Rule", exact: true }).click();
		const dialog = team.page.getByRole("dialog", { name: "New rule", exact: true });
		await dialog.getByRole("button", { name: /^Deploy failed/ }).click();
		await expect(team.page).toHaveURL(/[?&]with=system\.deploy\.failed/);

		await dialog.getByLabel("Name", { exact: true }).fill(ruleName);
		const destination = dialog.getByRole("checkbox", { name: channelName });
		await destination.click();
		await expect(destination).toBeChecked();
		await dialog.getByRole("button", { name: "Create rule" }).click();

		// The dialog closes onto the map, which now draws the rule: no toast repeats it.
		await expect(dialog).toBeHidden({ timeout: 20_000 });
		await expect(team.page).not.toHaveURL(/[?&]new=/);
		await expect(
			routingMap(team.page).getByRole("button", {
				name: `${ruleName}: Deploy failed, to ${channelName}`,
				exact: true,
			}),
		).toBeVisible({ timeout: 15_000 });
	});
});

test.describe("Alerts — a rule's dialog", () => {
	let channelName: string;
	let channelId: string;

	test.beforeAll(async ({ team }) => {
		await cleanAlerts(team.orgId!);
		channelName = `e2e-rd-ch-${Date.now()}`;
		const ch = await seedChannel(ownerOf(team), {
			type: "email",
			name: channelName,
			recipients: ["ops@e2e.test"],
			verified: true,
		});
		channelId = ch.id;
	});

	test("opening a rule from the map shows its name and its week", async ({ team }) => {
		const name = `e2e-open-rule-${Date.now()}`;
		await seedRule(ownerOf(team), { name, eventPatterns: ["system.deploy.failed"], channelIds: [channelId] });
		await gotoAlerts(team.page, team.orgSlug!);
		await ruleNode(team.page, name).click();
		const dialog = team.page.getByRole("dialog", { name, exact: true });
		await expect(dialog).toBeVisible();
		await expect(team.page).toHaveURL(/[?&]rule=/);
		await expect(dialog.getByLabel("Name", { exact: true })).toHaveValue(name);
		// A seeded rule has sent nothing: "Quiet for 7 days · 0 messages sent".
		await expect(dialog.getByText(/Quiet for 7 days/)).toBeVisible();
		await expect(dialog.getByRole("checkbox", { name: channelName })).toBeChecked();
	});

	// registry: alerts.policy.disable — menuitem "Turn off", confirm: undo. It fires at once, and the
	// toast's Undo turns the rule back on at the server.
	test("Turn off fires at once, and the toast's Undo turns the rule back on", async ({ team }) => {
		const name = `e2e-off-${Date.now()}`;
		const rule = await seedRule(ownerOf(team), {
			name,
			eventPatterns: ["system.deploy.failed"],
			enabled: true,
			channelIds: [channelId],
		});
		await gotoAlerts(team.page, team.orgSlug!, `?rule=${rule.id}`);
		const dialog = team.page.getByRole("dialog", { name, exact: true });
		await dialog.getByRole("button", { name: "More actions" }).click();
		await team.page.getByRole("menuitem", { name: "Turn off" }).click();

		const off = toast(team.page, `${name} is off`);
		await expect(off).toBeVisible({ timeout: 15_000 });
		// No confirm was asked.
		await expect(team.page.getByRole("dialog", { name: `Delete ${name}?`, exact: true })).toHaveCount(0);

		// Turning off closes the rule dialog, which is modal: open, it would hold the toast's Undo and
		// ⌘Z out of reach. Hovering the toast holds its countdown while the map is read.
		await expect(dialog).toBeHidden();
		await off.hover();
		await expect(
			routingMap(team.page).getByRole("button", { name: `${name}: Deploy failed, to ${channelName}. Off`, exact: true }),
		).toBeVisible({ timeout: 15_000 });

		await off.getByRole("button", { name: "Undo" }).click();
		await expect(
			routingMap(team.page).getByRole("button", { name: `${name}: Deploy failed, to ${channelName}`, exact: true }),
		).toBeVisible({ timeout: 15_000 });
	});

	// registry: alerts.policy.delete — menuitem "Delete rule…", confirm-dialog "Delete <name>?". Its
	// softer action, "Turn it off instead", is the same path as the menu's Turn off. A signal no other
	// rule in the org sends, so the "reaches nobody" line has something to name.
	test("the delete confirm names what stops, and Turn it off instead turns it off", async ({ team }) => {
		const name = `e2e-del-off-${Date.now()}`;
		const rule = await seedRule(ownerOf(team), {
			name,
			eventPatterns: ["system.project.drift"],
			enabled: true,
			channelIds: [channelId],
		});
		await gotoAlerts(team.page, team.orgSlug!, `?rule=${rule.id}`);
		const dialog = team.page.getByRole("dialog", { name, exact: true });
		await dialog.getByRole("button", { name: "More actions" }).click();
		await team.page.getByRole("menuitem", { name: "Delete rule…" }).click();

		const confirm = team.page.getByRole("dialog", { name: `Delete ${name}?`, exact: true });
		await expect(confirm).toBeVisible();
		await expect(team.page).toHaveURL(/[?&]confirm=rule-delete/);
		await expect(confirm.getByText("These stop arriving:", { exact: true })).toBeVisible();
		await expect(confirm.getByText("After this, Drift detected reaches nobody.", { exact: true })).toBeVisible();

		await confirm.getByRole("button", { name: "Turn it off instead" }).click();
		await expect(toast(team.page, `${name} is off`)).toBeVisible({ timeout: 15_000 });
		// Turning it off closes the confirm and the rule under it.
		await expect(confirm).toBeHidden();
		await expect(dialog).toBeHidden();
		await expect(team.page).not.toHaveURL(/[?&](confirm|rule)=/);
		await expect(
			routingMap(team.page).getByRole("button", { name: `${name}: Drift detected, to ${channelName}. Off`, exact: true }),
		).toBeVisible({ timeout: 15_000 });
	});

	test("confirming the delete removes the rule from the map", async ({ team }) => {
		const name = `e2e-del-${Date.now()}`;
		const rule = await seedRule(ownerOf(team), {
			name,
			eventPatterns: ["system.deploy.failed"],
			channelIds: [channelId],
		});
		await gotoAlerts(team.page, team.orgSlug!, `?confirm=rule-delete:${rule.id}`);
		const confirm = team.page.getByRole("dialog", { name: `Delete ${name}?`, exact: true });
		await expect(confirm).toBeVisible();
		await confirm.getByRole("button", { name: "Delete rule", exact: true }).click();
		await expect(toast(team.page, "Rule deleted")).toBeVisible({ timeout: 15_000 });
		await expect(confirm).toBeHidden();
		await expect(ruleNode(team.page, name)).toHaveCount(0, { timeout: 15_000 });
	});
});

test.describe("Alerts — Open now, one alert and one delivery", () => {
	const summary = `e2e summary ${Date.now()}`;
	let title: string;
	let alertId: string;
	let deliveryId: string;
	let channelName: string;
	let ruleName: string;

	test.beforeAll(async ({ team }) => {
		await cleanAlerts(team.orgId!);
		const owner = ownerOf(team);
		channelName = `e2e-told-${Date.now()}`;
		const ch = await seedChannel(owner, {
			type: "email",
			name: channelName,
			recipients: ["ops@e2e.test"],
			verified: true,
		});
		ruleName = `e2e-raised-by-${Date.now()}`;
		const rule = await seedRule(owner, { name: ruleName, eventPatterns: ["system.deploy.failed"], channelIds: [ch.id] });
		title = `e2e-open-${Date.now()}`;
		const alert = await seedAlert(owner, { title, summary, ruleId: rule.id });
		alertId = alert.id;
		const delivery = await seedDelivery(owner, {
			status: "dead",
			title,
			eventKey: "system.deploy.failed",
			attempts: 5,
			lastError: "endpoint returned 500",
			ruleId: rule.id,
			channelId: ch.id,
			alertId: alert.id,
		});
		deliveryId = delivery.id;
	});

	test("a seeded alert is listed, and its preview's Details opens the alert", async ({ team }) => {
		await gotoAlerts(team.page, team.orgSlug!);
		const row = openNow(team.page)
			.getByRole("listbox", { name: "Open alerts" })
			.getByRole("option")
			.filter({ hasText: title });
		await expect(row).toBeVisible({ timeout: 15_000 });
		// Who was told, and that it missed them: the delivery gave up.
		await expect(row).toContainText(channelName);
		await expect(row).toContainText("missed");

		await row.getByText(title, { exact: true }).click();
		const preview = openNow(team.page).getByRole("region", { name: "Preview" });
		await expect(preview.getByText(summary, { exact: true })).toBeVisible();
		await preview.getByRole("button", { name: "Details" }).click();

		await expect(team.page).toHaveURL(new RegExp(`[?&]alert=${alertId}`));
		const dialog = team.page.getByRole("dialog", { name: "Deploy failed", exact: true });
		await expect(dialog).toBeVisible();
		await expect(dialog.getByText(summary, { exact: true })).toBeVisible();
		await expect(dialog.getByRole("button", { name: ruleName, exact: true })).toBeVisible();
	});

	test("the alert's timeline opens its delivery, which offers Retry now once given up", async ({
		team,
	}) => {
		await gotoAlerts(team.page, team.orgSlug!, `?alert=${alertId}`);
		const alert = team.page.getByRole("dialog", { name: "Deploy failed", exact: true });
		await alert.getByRole("button", { name: new RegExp(re(channelName)) }).click();

		await expect(team.page).toHaveURL(new RegExp(`[?&]delivery=${deliveryId}`));
		const delivery = team.page.getByRole("dialog", { name: `Delivery to ${channelName}`, exact: true });
		await expect(delivery).toBeVisible();
		await expect(delivery.getByText("Given up after 5 attempts", { exact: true })).toBeVisible();
		// Shown, not pressed: a retry would send to the seeded address.
		await expect(delivery.getByRole("button", { name: "Retry now" })).toBeVisible();
	});

	test("acknowledging from the preview offers Undo, which reopens the alert", async ({ team }) => {
		const own = `e2e-ack-${Date.now()}`;
		await seedAlert(ownerOf(team), { title: own });
		await gotoAlerts(team.page, team.orgSlug!);
		const row = openNow(team.page)
			.getByRole("listbox", { name: "Open alerts" })
			.getByRole("option")
			.filter({ hasText: own });
		await row.getByText(own, { exact: true }).click();
		const preview = openNow(team.page).getByRole("region", { name: "Preview" });
		// The preview's button carries its key (`a`) inside it, so its name starts with the word.
		await preview.getByRole("button", { name: /^Acknowledge/ }).click();

		const acked = toast(team.page, "Alert acknowledged");
		await expect(acked).toBeVisible({ timeout: 15_000 });
		await acked.hover();
		await expect(row).toContainText("Acknowledged by", { timeout: 15_000 });
		await acked.getByRole("button", { name: "Undo" }).click();
		await expect(row).not.toContainText("Acknowledged by", { timeout: 15_000 });
	});
});

test.describe("Alerts — every dialog is a link", () => {
	const ids = {
		ruleId: "",
		ruleName: "",
		channelId: "",
		channelName: "",
		webhookId: "",
		alertId: "",
		deliveryId: "",
	};

	test.beforeAll(async ({ team }) => {
		await cleanAlerts(team.orgId!);
		const owner = ownerOf(team);
		const stamp = Date.now();
		ids.channelName = `e2e-link-ch-${stamp}`;
		ids.channelId = (
			await seedChannel(owner, { type: "email", name: ids.channelName, recipients: ["ops@e2e.test"], verified: true })
		).id;
		ids.webhookId = (await seedChannel(owner, { type: "webhook", name: `e2e-link-hook-${stamp}`, verified: true })).id;
		ids.ruleName = `e2e-link-rule-${stamp}`;
		ids.ruleId = (
			await seedRule(owner, { name: ids.ruleName, eventPatterns: ["system.deploy.failed"], channelIds: [ids.channelId] })
		).id;
		ids.alertId = (await seedAlert(owner, { title: `e2e-link-alert-${stamp}`, ruleId: ids.ruleId })).id;
		ids.deliveryId = (
			await seedDelivery(owner, {
				status: "dead",
				attempts: 5,
				channelId: ids.channelId,
				ruleId: ids.ruleId,
				alertId: ids.alertId,
			})
		).id;
	});

	/**
	 * Each overlay URL (SPEC §4): the query that opens it, the dialog's accessible name, and the key
	 * Escape must remove. Values that depend on seeded ids are read when the test runs.
	 */
	const LINKS: { what: string; query: () => string; dialog: () => string; key: string }[] = [
		{ what: "the new-rule picker", query: () => "?new=1", dialog: () => "New rule", key: "new" },
		{ what: "the new-rule form", query: () => "?new=1&with=system.deploy.failed", dialog: () => "New rule", key: "new" },
		{ what: "a rule", query: () => `?rule=${ids.ruleId}`, dialog: () => ids.ruleName, key: "rule" },
		{ what: "the built-in rule", query: () => "?rule=builtin:builtin", dialog: () => "Problems with alerting", key: "rule" },
		{ what: "a rule that is gone", query: () => `?rule=${crypto.randomUUID()}`, dialog: () => "Rule not found", key: "rule" },
		{ what: "a rule's delete confirm", query: () => `?confirm=rule-delete:${ids.ruleId}`, dialog: () => `Delete ${ids.ruleName}?`, key: "confirm" },
		{ what: "the destination picker", query: () => "?add=1", dialog: () => "Add destination", key: "add" },
		{ what: "a destination form", query: () => "?add=1&type=email", dialog: () => "Add Email", key: "add" },
		{ what: "a destination", query: () => `?open=${ids.channelId}`, dialog: () => ids.channelName, key: "open" },
		{ what: "a destination's pause confirm", query: () => `?confirm=dest-pause:${ids.channelId}`, dialog: () => `Pause ${ids.channelName}?`, key: "confirm" },
		{ what: "a destination's delete confirm", query: () => `?confirm=dest-delete:${ids.channelId}`, dialog: () => `Delete ${ids.channelName}?`, key: "confirm" },
		{ what: "an alert", query: () => `?alert=${ids.alertId}`, dialog: () => "Deploy failed", key: "alert" },
		{ what: "an alert that is gone", query: () => `?alert=${crypto.randomUUID()}`, dialog: () => "Alert not found", key: "alert" },
		{ what: "a delivery", query: () => `?delivery=${ids.deliveryId}`, dialog: () => `Delivery to ${ids.channelName}`, key: "delivery" },
	];

	for (const link of LINKS) {
		test(`${link.what} opens from its URL, and Escape removes its key`, async ({ team }) => {
			await gotoAlerts(team.page, team.orgSlug!, link.query());
			const dialog = team.page.getByRole("dialog", { name: link.dialog(), exact: true });
			await expect(dialog).toBeVisible({ timeout: 15_000 });
			await team.page.keyboard.press("Escape");
			await expect(dialog).toBeHidden();
			await expect(team.page).not.toHaveURL(new RegExp(`[?&]${link.key}=`));
		});
	}

	// Rotation is a layer over the destination (it takes the destination's place while open, as editing
	// does): Escape removes `rotate` and leaves the destination open.
	test("a webhook's rotate dialog is a layer over the destination, and Escape closes only it", async ({
		team,
	}) => {
		await gotoAlerts(team.page, team.orgSlug!, `?open=${ids.webhookId}&rotate=1`);
		const rotate = team.page.getByRole("dialog", { name: "Rotate signing secret", exact: true });
		await expect(rotate).toBeVisible({ timeout: 15_000 });
		await team.page.keyboard.press("Escape");
		await expect(rotate).toBeHidden();
		await expect(team.page).not.toHaveURL(/[?&]rotate=/);
		await expect(team.page).toHaveURL(new RegExp(`[?&]open=${ids.webhookId}`));
	});

	test("the close button clears the key as Escape does", async ({ team }) => {
		await gotoAlerts(team.page, team.orgSlug!, `?open=${ids.channelId}`);
		const dialog = team.page.getByRole("dialog", { name: ids.channelName, exact: true });
		await expect(dialog).toBeVisible({ timeout: 15_000 });
		await dialog.locator("[data-slot='dialog-close']").click();
		await expect(dialog).toBeHidden();
		await expect(team.page).not.toHaveURL(/[?&]open=/);
	});

	test("a reload restores the dialog the URL names", async ({ team }) => {
		await gotoAlerts(team.page, team.orgSlug!, `?rule=${ids.ruleId}`);
		await expect(team.page.getByRole("dialog", { name: ids.ruleName, exact: true })).toBeVisible({ timeout: 15_000 });
		await team.page.reload();
		await expect(team.page.getByRole("dialog", { name: ids.ruleName, exact: true })).toBeVisible({ timeout: 15_000 });
	});

	test.afterAll(async ({ team }) => {
		await cleanAlerts(team.orgId!);
	});
});
