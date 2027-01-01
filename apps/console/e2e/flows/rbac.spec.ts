// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// RBAC / access-control domain — org settings surfaces: Members (list / invite / suspend /
// remove), Teams, Roles (built-in + custom-role gating), Access (grants), SSO, and General.
//
// Two personas exercise the entitlement ladder (lib/billing/plan.ts):
//   • owner  — Hobby (community): organizations=false, teams/customRoles/sso=false, canInvite=false.
//              → members are read-only (no manage controls), Invite opens the Pro upsell.
//   • team   — Pro (card-less trial): organizations=true, canInvite=true (trialing) → real invite +
//              manage controls; teams/roles/access/sso are Enterprise so still show the upsell.
//
// Negative *permission* paths (a reduced-perm member being denied) live in rbac.negative.spec.ts.
// They run unconditionally as of #3633 — the `member` persona is built by e2e/global-setup.ts
// through the real invite → accept flow, so a missing one is a failure, not a skip.
//
// ── THE MEMBERS SURFACE THIS FILE USED TO DESCRIBE IS GONE (#4271) ──────────────────────────────
//
// Every members test opened on `getByText("Seats")`, the stat-card strip's first figure. That strip
// was deleted under CLAUDE.md §6 ("no stat-card strips") and its four figures — seats, active,
// pending, suspended — became the STATUS FACET'S option counts, computed over the same unfiltered
// rows. The tabs went the same way: "Pending" and "Suspended" are facet options now, not buttons.
// So did the role <select>, which the console filter standard bans from a filter bar; it is a facet
// too. And the table's filtered empty state is `FilterEmpty` ("No members match these filters."),
// not DataTable's bare "No results." — the assertions below name what the page renders today, and
// `membersReady` is the one precondition every members test shares so a fifth rename cannot
// half-land again.

import { test, expect } from "../fixtures/qa";
import { scanA11y } from "../helpers/a11y";
import { facetTrigger } from "../helpers/facet";

/** `CUSTOM_ROLES_PLAN_REASON` (components/settings/roles/roles-manager.tsx), plan name left open. */
const CUSTOM_ROLES_PLAN_REASON_RE = /Custom roles are available on the .+ plan\./;

/**
 * A members row's actions trigger and its select checkbox, BY PREFIX.
 *
 * Both accessible names carry the row's subject now (`Manage member Ada Lovelace`,
 * `Manage invitation ada@…`, `Select Ada Lovelace`): one "Manage" repeated down a column named
 * nothing to a screen reader and gave any locator N matches to choose between, which is the
 * ambiguity `e2e/audit/destructive.spec.ts` refuses to guess past. A bare `{ name: "Manage" }` is
 * an EXACT match in Playwright, so these have to be regexes — and the anchor is what keeps
 * "Manage member …" from also being reached as "Manage billing".
 */
const ROW_MENU = /^Manage /;
const ROW_SELECT = /^Select /;

const teamsUrl = (slug: string) => `/${slug}/~/settings/teams`;
const rolesUrl = (slug: string) => `/${slug}/~/settings/roles`;
const accessUrl = (slug: string) => `/${slug}/~/settings/access`;
const ssoUrl = (slug: string) => `/${slug}/~/settings/sso`;
const generalUrl = (slug: string) => `/${slug}/~/settings/general`;

/**
 * The members surface has finished rendering, for any persona.
 *
 * Gated on the STATUS FACET, which is where the deleted stat strip's figures live now. A
 * precondition naming a control that no longer exists fails before the test reaches its subject,
 * and reads as "the members page is broken" rather than "this spec is stale".
 */
async function membersReady(session: {
	page: import("@playwright/test").Page;
	orgSlug: string;
}): Promise<void> {
	await session.page.goto(`/${session.orgSlug}/~/settings/members`);
	await expect(session.page).not.toHaveURL(/\/login/);
	await expect(facetTrigger(session.page, /^Status/)).toBeVisible({ timeout: 30_000 });
}

// Retry-open the invite dialog until its "Invite members" heading is up. The gate is prefetched
// with the page now (#6129), so the trigger no longer swaps after hydration; the retry stays for a
// click that lands while the table is still hydrating.
async function openInviteDialog(page: import("@playwright/test").Page) {
	const dialog = page.getByRole("dialog");
	const heading = dialog.getByRole("heading", { name: "Invite members" });
	await expect(async () => {
		if (await dialog.isVisible().catch(() => false)) {
			await page.keyboard.press("Escape");
			await expect(dialog).toBeHidden({ timeout: 2_000 });
		}
		await page.getByRole("button", { name: /invite member/i }).click();
		await expect(heading).toBeVisible({ timeout: 2_000 });
	}).toPass({ timeout: 30_000 });
	return dialog;
}

/**
 * Opens an invitation row's menu and chooses "Cancel invitation", retrying until the confirmation
 * dialog is up, and returns it.
 *
 * The members list refetches after a mutation or a reload and REMOUNTS its rows, so a menu opened
 * on the outgoing row detaches mid-click — "element is not stable … element was detached from the
 * DOM" failed the release-gate `qa` leg twice on 2026-09-23 (#4992, #5002), each time on a change
 * that did not touch this page. Same retry-open shape as {@link openInviteDialog}: a half-open menu
 * is closed with Escape before the next attempt, and the row is re-resolved on every attempt.
 */
async function askToCancelInvitation(page: import("@playwright/test").Page, email: string) {
	const confirm = page.getByRole("alertdialog");
	await expect(async () => {
		if (await page.getByRole("menu").isVisible().catch(() => false)) {
			await page.keyboard.press("Escape");
		}
		await page
			.getByRole("row")
			.filter({ hasText: email })
			.getByRole("button", { name: ROW_MENU })
			.click({ timeout: 5_000 });
		await page.getByRole("menuitem", { name: /cancel invitation/i }).click({ timeout: 2_000 });
		await expect(confirm).toBeVisible({ timeout: 2_000 });
	}).toPass({ timeout: 30_000 });
	return confirm;
}

// ---------------------------------------------------------------------------
// Members — Hobby owner (read-only, invite gated behind Pro)
// ---------------------------------------------------------------------------
test.describe("RBAC — Members (Hobby owner)", () => {
	test("members page loads authenticated (not bounced to /login)", async ({ owner }) => {
		await membersReady(owner);
	});

	test("the toolbar and filter bar render — and NO stat strip does", async ({ owner }) => {
		await membersReady(owner);
		// What the strip used to say is the Status facet's option counts now. The page opens on ONE
		// toolbar row (polish-wave spec §3, #7739): no description line above it.
		await expect(owner.page.getByText("Organization members and pending invitations.")).toHaveCount(0);
		// Filter inputs by role, never placeholder — a placeholder query also matches the hidden
		// streamed copy of the bar (#5777, #5800). FilterSearch names the input by its placeholder.
		await expect(owner.page.getByRole("textbox", { name: "Search name or email…", exact: true })).toBeVisible();
		await expect(facetTrigger(owner.page, /^Role/)).toBeVisible();
		// The deleted strip, asserted as deleted. Its headings were the only "Seats" / "Pending
		// invites" text on the page, so their absence is what says the strip did not come back.
		await expect(owner.page.getByText("Seats")).toHaveCount(0);
		await expect(owner.page.getByText("Pending invites")).toHaveCount(0);
	});

	test("the owner appears as an Owner member row tagged 'You'", async ({ owner }) => {
		await membersReady(owner);
		const ownerRow = owner.page.getByRole("row").filter({ hasText: "You" }).first();
		await expect(ownerRow).toBeVisible({ timeout: 30_000 });
		await expect(ownerRow).toContainText("Owner");
	});

	test("Hobby has NO manage controls (no per-row select checkbox)", async ({ owner }) => {
		// canManage = entitlement("organizations") is false on Hobby → the select column is absent.
		await membersReady(owner);
		await expect(owner.page.getByRole("checkbox", { name: ROW_SELECT })).toHaveCount(0);
		await expect(owner.page.getByRole("button", { name: ROW_MENU })).toHaveCount(0);
	});

	test("Invite member is gated → disabled, and says it needs the Pro plan", async ({ owner }) => {
		// F017 (#6129): a gated primary action is the SAME button, disabled, with its reason on it
		// (`DisabledReason`: tooltip on hover and focus, `aria-describedby` for a screen reader) —
		// not an enabled control that opens an upgrade modal.
		await membersReady(owner);
		const invite = owner.page.getByRole("button", { name: /invite member/i });
		await expect(invite).toBeDisabled();
		await expect(invite).toHaveAccessibleDescription(/available on the Pro plan/i);
	});

	test("the Status facet carries the figures the stat strip used to (Pending = 0)", async ({
		owner,
	}) => {
		await membersReady(owner);
		// The strip's "Pending invites" figure is this option's hint. A fresh Hobby org has none,
		// and selecting the option clears the table — which is the same statement the old
		// "Pending tab is empty" test made, against the control that exists.
		await facetTrigger(owner.page, /^Status/).click();
		await expect(owner.page.getByRole("option", { name: /Pending/ })).toBeVisible();
		await owner.page.getByRole("option", { name: /Pending/ }).click();
		await owner.page.keyboard.press("Escape");
		await expect(owner.page.getByText("No members match these filters.")).toBeVisible();
	});

	test("search that matches nothing shows the empty state", async ({ owner }) => {
		await membersReady(owner);
		await owner.page.getByRole("textbox", { name: "Search name or email…", exact: true }).fill(`zzz-none-${Date.now()}`);
		await expect(owner.page.getByText("No members match these filters.")).toBeVisible();
	});

	test("filtering by a role nobody holds (Viewer) shows the empty state", async ({ owner }) => {
		await membersReady(owner);
		// The lone member is the Owner — filtering to Viewer clears the table. The role filter is a
		// FACET now, not the Radix Select the console filter standard bans from a filter bar.
		await facetTrigger(owner.page, /^Role/).click();
		await owner.page.getByRole("option", { name: /Viewer/ }).click();
		await owner.page.keyboard.press("Escape");
		await expect(owner.page.getByText("No members match these filters.")).toBeVisible();
	});

	test("the Suspended facet option is empty on a fresh org", async ({ owner }) => {
		await membersReady(owner);
		await facetTrigger(owner.page, /^Status/).click();
		await owner.page.getByRole("option", { name: /Suspended/ }).click();
		await owner.page.keyboard.press("Escape");
		await expect(owner.page.getByText("No members match these filters.")).toBeVisible();
	});

	test("a11y: members page has no critical axe violations", async ({ owner }) => {
		await membersReady(owner);
		const violations = await scanA11y(owner.page);
		expect(violations.filter((v) => v.impact === "critical")).toEqual([]);
	});
});

// ---------------------------------------------------------------------------
// Members — Pro trial owner (manage controls + real invite lifecycle)
// ---------------------------------------------------------------------------
test.describe("RBAC — Members (Pro owner)", () => {
	test("Pro org exposes manage controls (per-row select checkbox)", async ({ team }) => {
		await membersReady(team);
		// canManage true on Pro → the select column renders a checkbox for every row.
		await expect(team.page.getByRole("checkbox", { name: ROW_SELECT }).first()).toBeVisible();
	});

	test("Invite member opens the real invite dialog (not the upsell)", async ({ team }) => {
		await membersReady(team);
		const dialog = await openInviteDialog(team.page);
		await expect(dialog.getByRole("heading", { name: "Invite members" })).toBeVisible();
		await expect(dialog.getByPlaceholder("teammate@company.com")).toBeVisible();
	});

	test("invite dialog — the role picker defaults to Viewer", async ({ team }) => {
		await membersReady(team);
		const dialog = await openInviteDialog(team.page);
		// Every new invite row starts at the least-privileged role. Reached BY ITS LABEL — a picker
		// found by position among the dialog's comboboxes keeps passing when the row it meant to
		// read has moved.
		await expect(dialog.getByRole("combobox", { name: "Role for invite 1" })).toContainText("Viewer");
	});

	test("invite dialog — Add another appends a second row; Send label pluralizes", async ({
		team,
	}) => {
		await membersReady(team);
		const dialog = await openInviteDialog(team.page);
		await expect(dialog.getByPlaceholder("teammate@company.com")).toHaveCount(1);
		await dialog.getByRole("button", { name: /add another/i }).click();
		await expect(dialog.getByPlaceholder("teammate@company.com")).toHaveCount(2);
		await expect(dialog.getByRole("button", { name: /^Send 2 invites$/ })).toBeVisible();
	});

	test("invite validation — a malformed email is rejected inline", async ({ team }) => {
		await membersReady(team);
		const dialog = await openInviteDialog(team.page);
		await dialog.getByPlaceholder("teammate@company.com").fill("not-an-email");
		await expect(dialog.getByText("Enter a valid email")).toBeVisible();
	});

	test("invite validation — the same email twice is a duplicate", async ({ team }) => {
		await membersReady(team);
		const dialog = await openInviteDialog(team.page);
		const dup = `dup-${Date.now()}@alethia.test`;
		await dialog.getByPlaceholder("teammate@company.com").first().fill(dup);
		await dialog.getByRole("button", { name: /add another/i }).click();
		await dialog.getByPlaceholder("teammate@company.com").nth(1).fill(dup);
		await expect(dialog.getByText("Duplicate email")).toBeVisible();
	});

	test("invite validation — inviting an existing member is rejected", async ({ team }) => {
		await membersReady(team);
		const dialog = await openInviteDialog(team.page);
		const input = dialog.getByPlaceholder("teammate@company.com").first();
		await input.fill(team.email);
		// Re-inviting an existing member must be rejected. The client-side guard ("Already a member")
		// only fires once the async invite-context has loaded its existing-emails set; if that hasn't
		// arrived the form submits and the server rejects it (error toast naming the address). Accept
		// EITHER path — both prevent a duplicate invite for the owner's own email.
		await dialog.getByRole("button", { name: /^Send invite$/ }).click();
		const inlineErr = dialog.getByText("Already a member");
		const toastErr = team.page
			.getByRole("region", { name: /messages/i })
			.getByText(team.email, { exact: false });
		await expect(inlineErr.or(toastErr)).toBeVisible({ timeout: 30_000 });
		// The owner is never added as a pending invitation row.
		await expect(
			team.page.getByRole("row").filter({ hasText: "Pending" }).filter({ hasText: team.email }),
		).toHaveCount(0);
	});

	test("invite dialog — client-side 'Already a member' guard fires inline (no submit)", async ({
		team,
	}) => {
		// BUG: getInviteContext (app/server/actions/members.ts:258) selects `inviteEmail:
		// invitation.email` from a query that only joins member+user (invitation is NOT joined),
		// so it throws a Drizzle error and 500s on every non-personal org. That means the invite
		// dialog's context (existing/pending emails + seat banner) never loads, silently disabling
		// the client-side duplicate guards. The server still rejects (400) — no security impact —
		// but the inline UX is dead. When fixed, typing the owner's own email should flag it inline.
		// FIXED: getInviteContext no longer projects the unjoined invitation.email (members.ts).
		await membersReady(team);
		const dialog = await openInviteDialog(team.page);
		const emailField = dialog.getByPlaceholder("teammate@company.com").first();
		// getInviteContext loads async after the dialog opens; re-enter the email until the
		// (now-working) client guard has the context to flag it — deterministic, no fixed sleep.
		await expect(async () => {
			await emailField.fill("");
			await emailField.fill(team.email);
			await expect(dialog.getByText("Already a member")).toBeVisible({ timeout: 2_000 });
		}).toPass({ timeout: 20_000 });
	});

	test("invite lifecycle — send a real invitation, see it pending, then cancel it", async ({
		team,
	}) => {
		await membersReady(team);
		const email = `e2e-invite-${Date.now()}@alethia.test`;

		const dialog = await openInviteDialog(team.page);
		await dialog.getByPlaceholder("teammate@company.com").fill(email);
		await dialog.getByRole("button", { name: /^Send invite$/ }).click();

		// The pending invitation surfaces as a row in the table.
		const inviteRow = team.page.getByRole("row").filter({ hasText: email });
		await expect(inviteRow).toBeVisible({ timeout: 30_000 });
		await expect(inviteRow.getByText("Pending")).toBeVisible();

		// Clean up: cancel the invitation so seeded rows don't accumulate. Cancelling ASKS FIRST as
		// of #4271, and the confirm button is "Revoke invitation" — a third spelling, because the
		// menu item that opened it says "Cancel invitation" and the way out says "Cancel".
		const confirm = await askToCancelInvitation(team.page, email);
		await expect(confirm.getByText("Cancel this invitation?")).toBeVisible();
		await confirm.getByRole("button", { name: "Revoke invitation" }).click();
		await expect(team.page.getByRole("row").filter({ hasText: email })).toHaveCount(0, {
			timeout: 30_000,
		});
	});

	test("cancelling an invitation asks first — and Cancel leaves it pending", async ({ team }) => {
		// The other half of a confirmation: that the WAY OUT works. A dialog whose Cancel still
		// mutates is worse than no dialog, and only this direction can tell the two apart.
		await membersReady(team);
		const email = `e2e-keep-${Date.now()}@alethia.test`;

		const dialog = await openInviteDialog(team.page);
		await dialog.getByPlaceholder("teammate@company.com").fill(email);
		await dialog.getByRole("button", { name: /^Send invite$/ }).click();
		const inviteRow = team.page.getByRole("row").filter({ hasText: email });
		await expect(inviteRow).toBeVisible({ timeout: 30_000 });

		const confirm = await askToCancelInvitation(team.page, email);
		await expect(confirm.getByText("Cancel this invitation?")).toBeVisible();
		await confirm.getByRole("button", { name: /^Cancel$/ }).click();
		await expect(confirm).toBeHidden();
		// Still pending — Cancel aborted the removal.
		await team.page.reload();
		await expect(team.page.getByRole("row").filter({ hasText: email })).toBeVisible({
			timeout: 30_000,
		});

		// Now really revoke it, so the org does not accumulate a pending row per run.
		const revoke = await askToCancelInvitation(team.page, email);
		await revoke.getByRole("button", { name: "Revoke invitation" }).click();
		await expect(team.page.getByRole("row").filter({ hasText: email })).toHaveCount(0, {
			timeout: 30_000,
		});
	});
});

// ---------------------------------------------------------------------------
// Teams — Enterprise gated on both Hobby and Pro
// ---------------------------------------------------------------------------
test.describe("RBAC — Teams (Enterprise gate)", () => {
	test("Hobby: empty teams surface shows the Enterprise upsell", async ({ owner }) => {
		await owner.page.goto(teamsUrl(owner.orgSlug));
		await expect(owner.page).not.toHaveURL(/\/login/);
		await expect(
			owner.page.getByRole("heading", { name: "Create and manage teams" }),
		).toBeVisible({ timeout: 30_000 });
		// EXACT: the disabled Create team button carries its own (hidden) reason, "Teams are available
		// on the Enterprise plan." (#6129, `DisabledReason`), which a substring match also finds.
		await expect(owner.page.getByText("Available on the Enterprise plan.", { exact: true })).toBeVisible();
	});

	test("Hobby: Create team is disabled and says it needs the Enterprise plan", async ({
		owner,
	}) => {
		// F017 (#6129): disabled with its reason, the upsell panel (Talk to sales) is the page body.
		// Talk to sales opens the in-app request sheet (#8255), so it is a button, not a link out.
		await owner.page.goto(teamsUrl(owner.orgSlug));
		const create = owner.page.getByRole("button", { name: /create team/i });
		await expect(create).toBeDisabled({ timeout: 30_000 });
		await expect(create).toHaveAccessibleDescription(/available on the Enterprise plan/i);
		await expect(owner.page.getByRole("button", { name: /talk to sales/i })).toBeVisible();
	});

	test("Pro: teams is still Enterprise-gated (upsell present)", async ({ team }) => {
		await team.page.goto(teamsUrl(team.orgSlug));
		await expect(team.page).not.toHaveURL(/\/login/);
		await expect(
			team.page.getByRole("heading", { name: "Create and manage teams" }),
		).toBeVisible({ timeout: 30_000 });
	});

	test("Pro: Create team is also disabled with the Enterprise reason", async ({ team }) => {
		await team.page.goto(teamsUrl(team.orgSlug));
		const create = team.page.getByRole("button", { name: /create team/i });
		await expect(create).toBeDisabled({ timeout: 30_000 });
		await expect(create).toHaveAccessibleDescription(/available on the Enterprise plan/i);
	});
});

// ---------------------------------------------------------------------------
// Roles — built-in roles always visible; custom roles Enterprise gated
// ---------------------------------------------------------------------------
test.describe("RBAC — Roles", () => {
	// Rail rows expose an accessible name of "<Role> <permission-count>" (name span + count span),
	// so match by prefix, not an exact string. A built-in is named by its LABEL ("Owner"), not
	// its registry key under CSS `capitalize` — which left the accessible name lowercase and
	// re-cased custom role names (#5413) — so the case-sensitive prefix is the claim.
	const rail = (page: import("@playwright/test").Page, role: string) =>
		page.getByRole("button", { name: new RegExp(`^${role}\\b`) });

	test("built-in roles rail renders all four roles, as four list items and no count", async ({ owner }) => {
		await owner.page.goto(rolesUrl(owner.orgSlug));
		await expect(owner.page).not.toHaveURL(/\/login/);
		for (const r of ["Owner", "Admin", "Operator", "Viewer"]) {
			await expect(rail(owner.page, r).first()).toBeVisible({ timeout: 30_000 });
		}
		// The toolbar count pill went in LST-8 (#7542: no count pills anywhere). The rail IS the roles
		// list and marks each role with `data-list-item` (#7673); with no custom role there are exactly
		// the four built-ins. The presence checks above run first, so the absence below cannot pass on
		// a page that never rendered.
		await expect(owner.page.locator("main [data-list-item]")).toHaveCount(4);
		// The page opens on ONE toolbar row now, not a `page-toolbar` (#7739): the pill is absent from
		// the whole page, so the check is not vacuous on a page that no longer has that toolbar.
		await expect(owner.page.locator('main [data-slot="count-pill"]')).toHaveCount(0);
		await expect(owner.page.locator('main [data-slot="page-toolbar"]')).toHaveCount(0);
	});

	test("default detail panel shows the Owner built-in role (read-only)", async ({ owner }) => {
		await owner.page.goto(rolesUrl(owner.orgSlug));
		await expect(owner.page.getByText("Built-in").first()).toBeVisible({ timeout: 30_000 });
		// The copy is `BUILT_IN_ROLE_DESCRIPTIONS` in lib/authz/registry.ts, made the single source
		// by #428. A literal, not an import: the spec pins what the user reads.
		await expect(
			owner.page.getByText("Full control, including billing and member management."),
		).toBeVisible();
	});

	test("selecting Viewer swaps the detail panel to the Viewer description", async ({ owner }) => {
		await owner.page.goto(rolesUrl(owner.orgSlug));
		await expect(rail(owner.page, "Viewer")).toBeVisible({ timeout: 30_000 });
		await rail(owner.page, "Viewer").click();
		// registry.ts `BUILT_IN_ROLE_DESCRIPTIONS.viewer` (#428). Exact, so the short string cannot
		// substring-match some longer copy elsewhere on the page.
		await expect(owner.page.getByText("Read-only access.", { exact: true })).toBeVisible();
	});

	test("no custom roles yet — the rail shows the empty custom section", async ({ owner }) => {
		await owner.page.goto(rolesUrl(owner.orgSlug));
		await expect(owner.page.getByText("No custom roles yet.")).toBeVisible({ timeout: 30_000 });
	});

	// Since #7399 (R6 E-09) Create role is DISABLED with the plan's reason on it, not an enabled
	// button that opened an upgrade dialog: one answer, on the control, readable without a click.
	test("Create role is gated → disabled, and says which plan has custom roles", async ({ owner }) => {
		await owner.page.goto(rolesUrl(owner.orgSlug));
		const create = owner.page.getByRole("button", { name: /create role/i });
		await expect(create).toBeVisible({ timeout: 30_000 });
		await expect(create).toBeDisabled();
		await expect(create).toHaveAccessibleDescription(CUSTOM_ROLES_PLAN_REASON_RE);
	});

	test("the built-in detail renders the per-service permission matrix", async ({ owner }) => {
		await owner.page.goto(rolesUrl(owner.orgSlug));
		await expect(owner.page.getByText("Built-in").first()).toBeVisible({ timeout: 30_000 });
		// The matrix groups permissions per resource — "Cloud accounts" only appears there.
		await expect(owner.page.getByText("Cloud accounts", { exact: true })).toBeVisible();
	});

	test("searching the rail filters the built-in roles", async ({ owner }) => {
		await owner.page.goto(rolesUrl(owner.orgSlug));
		await expect(rail(owner.page, "Owner")).toBeVisible({ timeout: 30_000 });
		await owner.page.getByRole("textbox", { name: "Search roles…", exact: true }).fill("admin");
		await expect(rail(owner.page, "Admin")).toBeVisible();
		await expect(rail(owner.page, "Owner")).toHaveCount(0);
	});

	test("Pro: roles remain custom-role gated (built-ins still visible)", async ({ team }) => {
		await team.page.goto(rolesUrl(team.orgSlug));
		await expect(rail(team.page, "Owner")).toBeVisible({ timeout: 30_000 });
		const create = team.page.getByRole("button", { name: /create role/i });
		await expect(create).toBeDisabled();
		await expect(create).toHaveAccessibleDescription(CUSTOM_ROLES_PLAN_REASON_RE);
	});
});

// ---------------------------------------------------------------------------
// Access — grants surface, Enterprise gated
// ---------------------------------------------------------------------------
test.describe("RBAC — Access (grants)", () => {
	test("Hobby: inheritance note + Enterprise upsell render", async ({ owner }) => {
		await owner.page.goto(accessUrl(owner.orgSlug));
		await expect(owner.page).not.toHaveURL(/\/login/);
		await expect(owner.page.getByText("Org → Project inheritance.")).toBeVisible({
			timeout: 30_000,
		});
		await expect(owner.page.getByRole("heading", { name: "Fine-grained access" })).toBeVisible();
		await expect(owner.page.getByText("Available on the Enterprise plan.")).toBeVisible();
		// The "Add grant" toolbar action only exists once entitled.
		await expect(owner.page.getByRole("button", { name: /add grant/i })).toHaveCount(0);
	});

	test("Pro: access is still Enterprise-gated (no grants table, upsell shown)", async ({ team }) => {
		await team.page.goto(accessUrl(team.orgSlug));
		await expect(team.page.getByRole("heading", { name: "Fine-grained access" })).toBeVisible({
			timeout: 30_000,
		});
		// The "Add grant" toolbar action only exists once entitled.
		await expect(team.page.getByRole("button", { name: /add grant/i })).toHaveCount(0);
	});
});

// ---------------------------------------------------------------------------
// SSO — read-only surface, Enterprise gated
// ---------------------------------------------------------------------------
test.describe("RBAC — Single Sign-On", () => {
	test("Hobby: SSO surface shows the Enterprise upsell", async ({ owner }) => {
		await owner.page.goto(ssoUrl(owner.orgSlug));
		await expect(owner.page).not.toHaveURL(/\/login/);
		// `exact`: the upsell's own title. Where Sign-in requirements is drawn above it (#8656), the
		// upsell sits under a "Single sign-on" section heading, which a substring match also resolves.
		await expect(owner.page.getByRole("heading", { name: "Single Sign-On", exact: true })).toBeVisible({
			timeout: 30_000,
		});
		await expect(owner.page.getByText("Available on the Enterprise plan.")).toBeVisible();
		// Provider registration only exists once entitled — Hobby cannot register an IdP.
		await expect(owner.page.getByRole("button", { name: /register provider/i })).toHaveCount(0);
	});

	test("Pro: SSO stays Enterprise-gated (no provider registration)", async ({ team }) => {
		await team.page.goto(ssoUrl(team.orgSlug));
		await expect(team.page.getByRole("heading", { name: "Single Sign-On", exact: true })).toBeVisible({
			timeout: 30_000,
		});
	});
});

// ---------------------------------------------------------------------------
// General — org profile (read) + danger zone (no destructive confirm)
// ---------------------------------------------------------------------------
test.describe("RBAC — General settings", () => {
	test("general page loads with the org profile prefilled", async ({ owner }) => {
		await owner.page.goto(generalUrl(owner.orgSlug));
		await expect(owner.page).not.toHaveURL(/\/login/);
		await expect(owner.page.getByRole("heading", { name: "Organization profile" })).toBeVisible({
			timeout: 30_000,
		});
		// The org-URL slug field is prefilled with the persona's slug.
		await expect(owner.page.locator(`input[value="${owner.orgSlug}"]`)).toBeVisible();
	});

	test("profile fields render (name prefilled, description, URL)", async ({ owner }) => {
		await owner.page.goto(generalUrl(owner.orgSlug));
		await expect(owner.page.getByRole("heading", { name: "Organization profile" })).toBeVisible({
			timeout: 30_000,
		});
		await expect(owner.page.getByText("Organization name")).toBeVisible();
		await expect(
			owner.page.getByPlaceholder("What does this organization manage?"),
		).toBeVisible();
	});

	test("Save changes and Danger zone controls are present", async ({ owner }) => {
		await owner.page.goto(generalUrl(owner.orgSlug));
		await expect(owner.page.getByRole("heading", { name: "Danger zone" })).toBeVisible({
			timeout: 30_000,
		});
		await expect(owner.page.getByRole("button", { name: /save changes/i }).first()).toBeVisible();
		await expect(owner.page.getByRole("button", { name: /delete/i }).first()).toBeVisible();
	});

	test("Delete organization opens a confirm dialog — Cancel aborts (no delete)", async ({
		owner,
	}) => {
		await owner.page.goto(generalUrl(owner.orgSlug));
		await expect(owner.page.getByRole("heading", { name: "Danger zone" })).toBeVisible({
			timeout: 30_000,
		});
		await owner.page.getByRole("button", { name: /^Delete organization$/ }).click();
		const dialog = owner.page.getByRole("alertdialog");
		// Titled with the organization's name (settings General freeze, Δ10).
		await expect(dialog.getByText(/^Delete .+\?$/).first()).toBeVisible();
		// Abort — never confirm; deleting the persona org would break every sibling spec.
		await dialog.getByRole("button", { name: /cancel/i }).click();
		await expect(dialog).toBeHidden();
		await expect(owner.page).toHaveURL(new RegExp(`/${owner.orgSlug}`));
	});

	// #4996 (R8): Transfer was a live button whose only effect was a "coming soon" toast. It is now
	// disabled, and DisabledReason gives the reason to pointer, keyboard and screen reader alike.
	test("Transfer ownership is a stub → disabled, and its row says in visible text that it is not available yet", async ({
		owner,
	}) => {
		await owner.page.goto(generalUrl(owner.orgSlug));
		await expect(owner.page.getByRole("heading", { name: "Danger zone" })).toBeVisible({
			timeout: 30_000,
		});
		const why = "Making another member the owner is not available yet.";
		const transfer = owner.page.getByRole("button", { name: /^Transfer$/ });
		await expect(transfer).toBeDisabled();
		// The reason is the row's own sentence (page look 2026-12-31), which the button points at.
		await expect(transfer).toHaveAccessibleDescription(why);
		await expect(owner.page.getByRole("group", { name: "Transfer ownership" }).getByText(why)).toBeVisible();
	});
});
