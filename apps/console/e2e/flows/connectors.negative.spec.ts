// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Negative / edge / permission paths for the Connectors board: the honest "not enabled on this
// instance" state for a managed cloud whose platform credentials are absent, the coming-soon
// connector that offers no action at all, client-side validation in the connect sheets, the
// member's read-only board, and the unauthenticated bounce.
//
// Happy paths live in connectors.spec.ts; read its header for the selector rule (every connect /
// manage action is named for the connector it acts on — never `{ name: "Connect" }`).

import type { Page } from "@playwright/test";
import { test, expect } from "../fixtures/qa";

// The connectors route runs a heavy server-side setup on every load — allow generous headroom.
test.describe.configure({ timeout: 120_000 });

/**
 * Navigates to the connectors board and waits for the filter bar's search box — asked for BY ROLE:
 * `getByLabel` also matches the hidden streamed copy of the bar a full-page load can leave in the
 * DOM, and `fill()` on that copy applies no search (#5777, #5800). It waits until the box is
 * ENABLED: the bar's fieldset is disabled until React has hydrated, and a control clicked before
 * that is a click nothing hears.
 */
async function gotoConnectors(page: Page, orgSlug: string): Promise<void> {
	await page.goto(`/${orgSlug}/~/connectors`, { waitUntil: "commit" });
	const box = page.getByRole("textbox", { name: "Search connectors", exact: true });
	await expect(box).toBeVisible({ timeout: 60_000 });
	await expect(box).toBeEnabled({ timeout: 30_000 });
}

/**
 * Types a search term and waits for the board to actually be filtered by it.
 *
 * FILLING THE BOX IS NOT FILTERING THE BOARD. Free text goes through `useDebouncedValue` (250ms)
 * before it reaches the query key, so an assertion fired straight after `fill()` reads the
 * UNFILTERED board — which is how this file's first version failed: `getByText("Not enabled on
 * this instance")` resolved to seven elements, one per unavailable connector in the whole
 * catalog (aws · gcp · azure · alibaba · github · gitlab · bitbucket), and the Azure card was
 * only one of them.
 *
 * The settle point is the number of cards on the board, which IS the row count, so this states how
 * many connectors the term is expected to match. `toHaveCount` retries, so it waits out the
 * debounce — and a catalog change that moves the number reds here, naming it, instead of silently
 * making a sibling assertion true about the wrong card. That is the reason this is not a `.first()`.
 *
 * It used to read the toolbar's count pill. #7546 removed that pill (no count pills anywhere — the
 * catalog is a bounded list), so the cards are counted directly: `data-slot="connector-card"` is on
 * `ConnectorCard`'s root and nowhere else. Only VISIBLE cards count, for the same reason the search
 * box is asked for by role — a hidden streamed copy must not add to the tally.
 */
async function filterTo(page: Page, term: string, rows: number): Promise<void> {
	await page.getByRole("textbox", { name: "Search connectors", exact: true }).fill(term);
	await expect(
		page.locator('[data-slot="connector-card"]').filter({ visible: true }),
	).toHaveCount(rows);
}

test.describe("Connectors — a cloud this instance cannot connect", () => {
	// THE SUBJECT IS `connectorState()`'s `unavailable` BRANCH, whose condition is
	// `!platformConfigured && !connected`. `computePlatformConfigured()` gates aws/gcp/azure/alibaba
	// on the OIDC signing key, which the release-gate job does not set, so the FIRST half holds for
	// all four clouds in this run. Azure is the one picked because its catalog neighbours make the
	// row count below unambiguous.
	//
	// THE SECOND HALF IS A PROPERTY OF THIS ORG, NOT OF THE CATALOG, so this spec proves it instead
	// of assuming it — see `expectNoConnectedAccount`. The persona org is shared with every other QA
	// worker, they seed cloud identities into it, and nothing cleans up; "Azure is not connected
	// here" is therefore a precondition, and an unstated precondition is how a test starts passing
	// for a reason it never claimed.
	//
	// It USED to be justified by a defect (#4708): `helpers/seed.ts` wrote `{role_arn}` for every
	// provider, so a seeded Azure identity was filtered out by `identityWasConfigured` as a
	// never-configured placeholder, and the comment here reasoned from that. Two things were wrong
	// with it. It was never load-bearing — nothing in this suite seeds Azure at all, so the filter
	// it named had nothing to filter — and it recorded a BUG as the reason a test was sound, which
	// is the shape that makes fixing the bug look like breaking the test. The seeder now writes a
	// provider-shaped credential, and this describe depends on nothing it does.
	//
	// "Microsoft Azure" matches one card: the cloud itself. The ACR and Key Vault cross-account
	// connectors share the vendor, but they are `coming_soon` stubs, and the board lists no stub an
	// organization has not connected (lib/connectors/listing.ts).
	const AZURE_MATCHES = 1;
	const AZURE = "Microsoft Azure";

	/**
	 * Proves the half of the subject that is about THIS ORG rather than this instance: no account is
	 * connected for the connector.
	 *
	 * `Manage <name>` is the affordance `ConnectorCard` renders for a connected connector and for no
	 * other state — and the `unavailable` branch it would have to displace is checked BEFORE it in
	 * that card, so a connected Azure would show Manage and no Unavailable pill. Asserting its
	 * absence here means a future spec that seeds an Azure identity reds THIS line, which names what
	 * changed, rather than the status-wording count below, which would read as a catalog regression.
	 */
	async function expectNoConnectedAccount(page: Page, connector: string): Promise<void> {
		await expect(
			page.getByRole("button", { name: `Manage ${connector}`, exact: true }),
		).toHaveCount(0);
	}

	test("a managed cloud with no platform credentials says so in words", async ({ owner }) => {
		await gotoConnectors(owner.page, owner.orgSlug);
		await filterTo(owner.page, AZURE, AZURE_MATCHES);
		await expectNoConnectedAccount(owner.page, AZURE);
		// `exact` throughout this describe: `getByText` defaults to a CASE-INSENSITIVE SUBSTRING
		// match, which on this board reaches two things that are not a card's status — the health
		// filter chip, whose text is the label plus its facet count, and a connector's own
		// description. The claim is about the status wording, so match the status wording.
		await expect(
			owner.page.getByText("Not enabled on this instance", { exact: true }),
		).toHaveCount(1);
	});

	test("…and offers an Unavailable pill instead of a doomed connect", async ({ owner }) => {
		await gotoConnectors(owner.page, owner.orgSlug);
		await filterTo(owner.page, AZURE, AZURE_MATCHES);
		await expectNoConnectedAccount(owner.page, AZURE);
		await expect(owner.page.getByText("Unavailable", { exact: true })).toHaveCount(1);
		await expect(
			owner.page.getByRole("button", { name: `Connect ${AZURE}`, exact: true }),
		).toHaveCount(0);
	});

	test("a coming-soon connector offers no action at all", async ({ owner }) => {
		// The cross-account ECR registry is `status: coming_soon` in the catalog. The board used to
		// show its card with a "Coming soon" pill; it now lists no stub an organization has not
		// connected (lib/connectors/listing.ts), so the term — the connector's whole name, which no
		// other row contains — matches nothing, and the board says so in its one empty wording.
		await gotoConnectors(owner.page, owner.orgSlug);
		await filterTo(owner.page, "Amazon ECR (cross-account)", 0);
		await expect(owner.page.getByText("No connectors match these filters.", { exact: true })).toBeVisible();
	});

	test("a cloud this deployment does not offer has no card", async ({ owner }) => {
		// DigitalOcean is in the connector catalog and is not offered, so the board leaves its
		// cloud card out for an org with no account on it. The DigitalOcean container registry — a
		// registry connector, not the cloud — is not listed either (`listed: false`), so no row
		// matches the term at all.
		//
		// The row count is the precondition as well as the claim. An org that held a DigitalOcean
		// account would keep the card, so that account could be re-verified and removed, and this
		// would then read 1 and fail here rather than pass for a reason it never stated.
		await gotoConnectors(owner.page, owner.orgSlug);
		await filterTo(owner.page, "DigitalOcean", 0);
		await expect(
			owner.page.getByRole("button", { name: "Connect DigitalOcean", exact: true }),
		).toHaveCount(0);
		await expect(
			owner.page.getByRole("button", { name: "Manage DigitalOcean", exact: true }),
		).toHaveCount(0);
	});
});

test.describe("Connectors — connect-sheet validation", () => {
	test("the token-cloud sheet refuses a token that is too short", async ({ owner }) => {
		await gotoConnectors(owner.page, owner.orgSlug);
		await owner.page.getByRole("button", { name: "Connect Hetzner Cloud", exact: true }).click();
		const sheet = owner.page.getByRole("dialog");
		const token = sheet.getByLabel("API Token", { exact: true });
		await expect(token).toBeVisible({ timeout: 30_000 });
		await token.fill("too-short");
		// The form says what is wrong when Connect is pressed (#6842), and sends nothing.
		await sheet.getByRole("button", { name: "Connect", exact: true }).click();
		await expect(sheet.getByText("Enter a valid Hetzner API token.")).toBeVisible();
	});

	test("the api-key sheet reports the SECOND missing field once the first is filled", async ({
		owner,
	}) => {
		await gotoConnectors(owner.page, owner.orgSlug);
		await owner.page.getByRole("button", { name: "Connect Docker Hub", exact: true }).click();
		const sheet = owner.page.getByRole("dialog");
		// Fill only the Username; the registry marks the Access Token required too.
		await sheet.getByLabel(/^Username/).fill("e2e-fake-user");
		await sheet.getByRole("button", { name: "Connect", exact: true }).click();
		await expect(sheet.getByText("Access Token is required.")).toBeVisible();
	});
});

test.describe("Connectors — member permissions (read-only)", () => {
	// READ `flows/_persona-integrity.spec.ts` BEFORE TRUSTING A RESULT HERE. A member with no
	// access at all renders the org 404 on every route, and an absence assertion then passes while
	// measuring nothing. So the denial below is COMPARATIVE — the owner of the SAME org is asked
	// for the same thing in the same test — and it is preceded by a test proving the member's board
	// actually rendered.
	test("the member's board renders (it is a permission denial, not an org 404)", async ({
		member,
	}) => {
		await gotoConnectors(member.page, member.orgSlug);
		await expect(member.page).not.toHaveURL(/\/login/);
		await expect(member.page.getByRole("heading", { name: "Clouds", exact: true })).toBeVisible();
		await expect(member.page.getByText("Docker Hub").first()).toBeVisible();
	});

	test("a member without manage rights sees no connect action the owner does see", async ({
		member,
		team,
	}) => {
		// `member` is an invited member of `team`'s org, so both sessions read the same board.
		await gotoConnectors(team.page, team.orgSlug);
		await expect(
			team.page.getByRole("button", { name: "Connect Docker Hub", exact: true }),
		).toBeVisible();

		// The member's control is DRAWN and cannot be used (#6816): disabled, with the reason as its
		// description. It used to be absent, which told the member nothing about why. The comparison
		// with the owner above is what makes this a permission denial and not a broken button.
		await gotoConnectors(member.page, member.orgSlug);
		const denied = member.page.getByRole("button", { name: "Connect Docker Hub", exact: true });
		await expect(denied).toBeDisabled();
		await expect(denied).toHaveAccessibleDescription(/doesn't allow this/);
		await expect(member.page.locator('[data-slot="connectors-read-only"]')).toBeVisible();
	});
});

// NO unauthenticated-bounce test here on purpose: `flows/cross-cutting.negative.spec.ts` already
// drives an anonymous visitor at `/{org}/~/connectors` and asserts both the /login redirect and
// that the authed shell did not leak. A second copy would double the cost of the same measurement
// and give two places to update when the gate moves.
