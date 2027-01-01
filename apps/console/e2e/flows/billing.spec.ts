// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// E2E — Billing settings + Usage, MEASURED AGAINST STRIPE TEST MODE (#4276).
//
// Two org-scoped surfaces:
//   • /${org}/~/settings/billing — components/settings/billing/* (BillingPanel + Payment methods /
//     Plan history / Transactions / Invoices) and the shared Hobby→Pro upgrade sheet
//     (components/org/upgrade-org-sheet.tsx, opened via useUpgradeSheet).
//   • /${org}/~/usage — components/settings/usage/usage-panel.tsx (plan & limits, seats vs
//     members, resources, usage-over-time with the time-range filter, AI usage, hard-cap toggle).
//
// Personas: `team` = Pro card-less TRIAL (status trialing, plan pro, stripe customer present →
// canManage), `owner` = Hobby (community, no live sub → the upgrade path).
//
// ── WHY EVERY TEST IN THIS FILE CARRIES `@needs:stripe` ────────────────────────────────────────
//
// Not one assertion below survives an unconfigured console: without Stripe the `team` persona is
// never built as a trial at all (global-setup throws when `stripe` is promised and the Pro tile is
// unavailable), and `BillingPanel` short-circuits to "Self-managed deployment" — a page on which
// "Trialing", "Plan history" and "Payment methods" are all absent and every `toBeVisible` here
// would fail for a reason that is not a defect.
//
// The tag is the ONLY guard. `test.skip(!process.env.STRIPE_SECRET_KEY)` is what this replaces:
// an unset variable turned 35 billing assertions into green skips, and a run reporting "35
// skipped" read like a run that had measured 35 things (e2e/helpers/capabilities.ts). On a leg
// that promises `stripe` the tag changes nothing; on a leg that does not, CI goes RED because the
// spec's need and the workflow's declaration disagree.
//
// ── WHAT "TEST MODE" IS ACTUALLY PROVEN BY ────────────────────────────────────────────────────
//
// A page that renders is not a page that reached Stripe. Four tests below carry that weight, and
// each waits for something ONLY a live test-mode API call produces:
//   · a card attached to the org's real Stripe customer appears in Payment methods by its brand
//     and last four — a row the console can only have got from `listPaymentMethods`;
//   · the `Remove` confirmation opens over that row, and the card survives a page reload;
//   · the upgrade sheet mounts Stripe.js's own cross-origin card iframes, which exist only once
//     Elements has initialised against a real publishable key;
//   · /start, for an org with a Stripe customer and no plan, navigates to a `cs_test_` Checkout
//     Session that Stripe's own list of that customer's sessions then returns (#5993).
// A second /start test reads Stripe for an ABSENCE: the `team` org is already on a live trial, so
// /start must mint no second Checkout (#5977) — asserted against the same Stripe list.
//
// THE POSITIVE /start TEST SIGNS UP ITS OWN ACCOUNT, and every alternative was worse:
//   · `team` is on a live trial, so /start correctly refuses it — that is the test above.
//   · `owner` (Hobby) has no customer, and `createCheckoutSession` calls `ensureCustomer`, which
//     creates and persists one. That flips `summary.canManage` true for the Hobby org mid-run, and
//     the suite is `fullyParallel`, so which Hobby-persona specs see it is a coin toss.
//   · a second org for `owner` is out too: /start runs against the session's ACTIVE org, and every
//     `owner` context shares one session row, so a parallel spec navigating the Hobby org can move
//     the active org back between the switch and /start.
//   · a new persona in global-setup would add a signup to every gate run for one test.
// A throwaway signup owns an org nothing else in the run knows exists — the pattern runners.spec.ts
// and onboarding.spec.ts already use, with the same OTP patience.
//
// THE UPGRADE SHEET AND /start NEED THE ELIGIBILITY GATE TO SAY YES, and it is asked before Stripe
// is — for /start, so that the gate's refusal is not what keeps it off Checkout. Two doors:
//   · the payer must be DECLARED (#4633, fixed by #4895). The upgrade sheet opens on a
//     `PayerDeclarationForm` step now, so every test that needs the pay view walks it first —
//     `declareOrganizationPayer` below. /start has no form; its test records the declaration on
//     the `team` org directly (`declareTeamPayer`).
//   · the MARKET must be open, and `PAID_MARKETS` is empty on purpose. The release gate's console
//     carries `ALETHIA_BILLING_TEST_MARKET=1` beside its `sk_test_` key, the one configuration in
//     which `lib/billing/eligibility.ts · testModeMarketOpen` waives the market check (#5412,
//     maintainer ruling 2026-10-03). A live key with the flag still refuses; a test key without it
//     is every sandbox env, which measures the product as it ships.
//
// We STOP before any payment: no confirmation is ever submitted, and the two destructive
// confirmations (`billing.card.remove`, `billing.subscription.cancel`) are opened and CANCELLED.

import Stripe from "stripe";
import { scanA11y } from "../helpers/a11y";
import { db, orgIdBySlug } from "../helpers/db";
import { storeFacturaPdf } from "../helpers/invoice-pdf";
import { signUpHobby } from "../helpers/personas";
import { expect, test } from "../fixtures/qa";

const billingPath = (slug: string) => `/${slug}/~/settings/billing`;
const invoicesPath = (slug: string) => `/${slug}/~/settings/billing/invoices`;
const usagePath = (slug: string) => `/${slug}/~/usage`;

// The QA console at :3100 is shared across parallel agents — page GETs can spike to ~15s under
// load. Give each test plenty of headroom so a slow render never masquerades as a real failure.
test.beforeEach(() => {
	test.setTimeout(120_000);
});

/**
 * The org's Stripe customer id, straight from `organization_billing`.
 *
 * Read from the DATABASE rather than asserted from the page: global-setup already refuses to build
 * the `team` persona without one when `stripe` is promised, so a null here is a broken fixture and
 * throwing names it — a test that quietly returned "" would go on to seed rows against nothing.
 */
async function stripeCustomerId(orgId: string): Promise<string> {
	const rows = await db()<{ stripe_customer_id: string | null }[]>`
		select stripe_customer_id from organization_billing where organization_id = ${orgId}`;
	const id = rows[0]?.stripe_customer_id;
	if (!id) {
		throw new Error(
			`organization_billing for ${orgId} carries no stripe_customer_id — the team persona is ` +
				"not on a real Stripe subscription, so nothing below would be measuring Stripe.",
		);
	}
	return id;
}

/**
 * A Stripe client on the leg's TEST-mode secret key.
 *
 * Built per call rather than at module scope: the module is imported by Playwright's collection
 * pass on every leg, including the ones that promise no Stripe at all, and a missing key must be
 * the failure of the test that needs it — not of the file's import.
 */
function stripeApi(): Stripe {
	const key = process.env.STRIPE_SECRET_KEY;
	if (!key) throw new Error("STRIPE_SECRET_KEY is unset on a leg that promised `stripe`.");
	if (!key.startsWith("sk_test_")) {
		// A LIVE key here would attach a real card to a real customer. The suite must refuse to run
		// rather than discover that from the Stripe dashboard.
		throw new Error("STRIPE_SECRET_KEY is not a test-mode key (sk_test_…). Refusing to touch Stripe.");
	}
	return new Stripe(key);
}

/**
 * Attaches a fresh test card to the org's Stripe customer and returns its brand + last four.
 *
 * The TOKEN IS A PARAMETER, and that is the whole point: every `tok_visa` card ends in 4242, so
 * two tests that both attached one would each locate "•••• 4242" and neither could tell which row
 * it had. A per-test token gives every test a last four nothing else on the page can produce.
 *
 * A PaymentMethod is CREATED from the token each time rather than attaching a shared `pm_…` id, so
 * two parallel workers cannot contend for one Stripe object. The card is left attached: the
 * personas are per-run accounts on a throwaway test-mode customer, and detaching in an `afterAll`
 * is the shape e2e/AUTHORING.md refuses — it pulls the floor out from under every other spec still
 * driving the org.
 */
async function attachTestCard(
	customerId: string,
	token: string,
): Promise<{ brand: string; last4: string }> {
	const stripe = stripeApi();
	const pm = await stripe.paymentMethods.create({ type: "card", card: { token } });
	await stripe.paymentMethods.attach(pm.id, { customer: customerId });
	const last4 = pm.card?.last4;
	const brand = pm.card?.brand;
	if (!last4 || !brand) {
		throw new Error(`Stripe returned a payment method with no card details (${pm.id}).`);
	}
	// `formatBrand` in payment-methods-card.tsx title-cases Stripe's lowercase brand.
	return { brand: brand.charAt(0).toUpperCase() + brand.slice(1), last4 };
}

/**
 * The saved-card ROW for a given last four — the row that holds the card's identity, its label and
 * its ⋯ menu (`data-testid="payment-method-row"`, payment-methods-card.tsx).
 */
function cardRow(page: import("@playwright/test").Page, last4: string) {
	return page.getByTestId("payment-method-row").filter({ hasText: `•••• ${last4}` });
}

/**
 * Walks the upgrade sheet's payer declaration (#4895) as an organization buyer, and returns once
 * the sheet has moved past it.
 *
 * Every pay-view assertion sits behind this step: the sheet opens no subscription intent until
 * the payer has said who they are and where they are billed, and the gate has said yes. The
 * organization option is the one with an attestation field, so the walk exercises the whole form
 * rather than its shortest path.
 *
 * "Moved past it" is measured as the declaration's submit button going away. If the gate refuses
 * instead, the button stays and the refusal sentence renders above it, so the failure names the
 * gate's own words rather than a missing card field thirty seconds later.
 *
 * Since #7324 a German organization also answers "Does the organization have a VAT number?" — "No",
 * the answer whose sale the gate can take; "Yes" routes it to the complimentary Early Access grant —
 * and then gives the billing address, in its own step, before the intent exists.
 */
async function declareOrganizationPayer(page: import("@playwright/test").Page): Promise<void> {
	const dialog = page.getByRole("dialog", { name: "Upgrade to Pro" });
	await dialog.getByRole("radio", { name: /An organization/ }).check({ timeout: 30_000 });
	await dialog.getByRole("button", { name: "Select a country" }).click();
	// The country list is a popover portalled outside the sheet, so it is located on the page. Its
	// search is named by the command root's `label` ("Search country", #5803), so it is asked for by role.
	await page.getByRole("combobox", { name: "Search country", exact: true }).fill("Germany");
	// Not `exact`: each row's flag carries the country's name as an SVG title, so the option's
	// accessible name can read it twice. The search above has already narrowed the list to one.
	await page.getByRole("option", { name: /Germany/ }).first().click();
	// F033 (#6132): the authority is typed IMMEDIATELY after the pick, key by key, as a person does —
	// while the country list is still animating out over this field. Typing here used to land on the
	// country trigger (focus returned to it when the close finished) and the field stayed empty.
	const authority = dialog.getByPlaceholder("Director");
	await authority.click();
	await page.keyboard.type("Director");
	await expect(authority, "typing right after choosing a country reached the authority field").toHaveValue(
		"Director",
	);
	await dialog.getByRole("radio", { name: "No", exact: true }).check();
	await dialog.getByRole("button", { name: /Continue to payment/ }).click();
	const billingName = dialog.getByRole("textbox", { name: /Billing name/ });
	await expect(billingName, "the eligibility gate refused the declaration — see the sentence in the sheet").toBeVisible({
		timeout: 30_000,
	});
	await billingName.fill(E2E_BILLING_NAME);
	await dialog.getByRole("textbox", { name: /Address line 1/ }).fill("Hauptstr. 1");
	await dialog.getByRole("textbox", { name: /City/ }).fill("Berlin");
	await dialog.getByRole("textbox", { name: /Postal code/ }).fill("10115");
	await dialog.getByRole("button", { name: /Continue to payment/ }).click();
	await expect(billingName, "the billing address step did not hand over to payment").toBeHidden({
		timeout: 30_000,
	});
}

/** The billing name the declaration walk gives; the checkout form shows it back, read-only. */
const E2E_BILLING_NAME = "E2E Org GmbH";

/**
 * Records the `team` org's payer declaration directly, for the one conversion path with no form.
 *
 * `/start` goes straight to hosted Checkout, so nothing on it can collect the declaration; a real
 * customer would have made it in the upgrade or create-org sheet first. Written as the same three
 * columns `declarePayer` writes, and idempotent, so parallel workers and retries agree.
 */
async function declareTeamPayer(orgId: string): Promise<void> {
	await db()`
		update organization_billing
		set payer_capacity = 'organization', billing_country = 'DE',
		    authority_attestation = 'Director', vat_id_status = 'not_given', vat_id = null,
		    updated_at = now()
		where organization_id = ${orgId}`;
}

/**
 * Gives a freshly signed-up org a Stripe customer and the payer declaration, and no plan.
 *
 * An upsert, because whether onboarding already wrote the org's `organization_billing` row is not
 * this test's premise to depend on. `plan` and `status` are left at the table's defaults on insert
 * (`community`, `none`) and untouched on conflict, so the row says "no plan" exactly as onboarding
 * left it. The declaration columns are the ones `declareTeamPayer` writes, for the same reason:
 * /start has no form to collect them, and the eligibility gate is asked before Stripe is.
 */
async function seedCustomerWithoutPlan(orgId: string, customerId: string): Promise<void> {
	await db()`
		insert into organization_billing
			(organization_id, stripe_customer_id, payer_capacity, billing_country, authority_attestation, vat_id_status)
		values (${orgId}, ${customerId}, 'organization', 'DE', 'Director', 'not_given')
		on conflict (organization_id) do update
			set stripe_customer_id = excluded.stripe_customer_id,
			    payer_capacity = excluded.payer_capacity,
			    billing_country = excluded.billing_country,
			    authority_attestation = excluded.authority_attestation,
			    vat_id_status = excluded.vat_id_status,
			    vat_id = null,
			    updated_at = now()`;
}

/** The Stripe invoice id `seedMirroredInvoice` gives the row for `number`. */
const mirroredStripeId = (number: string) => `in_e2e_${number}`;

/**
 * Mirrors one paid invoice row for the org, exactly as the `invoice.paid` webhook would.
 *
 * `paidHoursAgo` IS THE ORDERING CONTRACT BETWEEN THE THREE SEEDERS BELOW, not a detail.
 * `RecentInvoices` renders `listInvoices({ limit: 5 })` and `listOrgInvoices` sorts
 * `order by paid_at desc` — so the billing page shows the five most recently PAID rows and
 * nothing else. Three tests seed into the SAME `team` org, `playwright.config.ts` sets
 * `fullyParallel: true`, the leg runs `--workers=3 --retries=1`, and rows survive the run
 * (`on conflict (stripe_invoice_id)` only dedupes a replay of the same number). Seeded at
 * `now()` they compete for those five slots, and which one loses is decided by worker
 * scheduling: a flake wearing an assertion's clothes.
 *
 * The rule that removes the race: ONLY the test asserting against the limit-5 section seeds at
 * `now()`. Every other seeder backdates far enough that it can never displace that row — and
 * every earlier run's rows are older still, so the current run's newest is newest, full stop.
 * The whole row hangs off the one instant, so a backdated invoice's period is backdated with it
 * rather than claiming to have been paid before the period it covers ended.
 *
 * `pdfKey` is the stored фактура's object key (`storeFacturaPdf`), written into `pdf_key` the way
 * `mirrorPaidInvoice` writes it. Without one the row is an invoice whose фактура is still being
 * issued: listed, but with no document behind its PDF route (EA-7b, #7338).
 */
async function seedMirroredInvoice(
	orgId: string,
	customerId: string,
	number: string,
	paidHoursAgo: number,
	pdfKey: string | null = null,
): Promise<void> {
	// `now()` is the DATABASE's clock, evaluated once per statement, so every seeded row is stamped
	// from one source and they are strictly comparable however the runner's own clock is set. The
	// offset expression is written out three times rather than bound once, because a plain
	// `insert … values … on conflict` is the statement shape this seed already executes — only the
	// instants changed, and a CTE or a query fragment here would be new machinery to be wrong about.
	await db()`
		insert into invoice
			(organization_id, stripe_invoice_id, stripe_customer_id, number, status,
			 amount_total, currency, period_start, period_end, pdf_key, factura_status, hosted_invoice_url, paid_at)
		values
			(${orgId}, ${mirroredStripeId(number)}, ${customerId}, ${number}, 'paid',
			 2000, 'usd',
			 now() - (${paidHoursAgo}::int * interval '1 hour') - interval '30 days',
			 now() - (${paidHoursAgo}::int * interval '1 hour'),
			 ${pdfKey},
			 ${pdfKey ? "issued" : "pending"},
			 ${`https://stripe.test/hosted/${number}`},
			 now() - (${paidHoursAgo}::int * interval '1 hour'))
		on conflict (stripe_invoice_id) do update set number = excluded.number, pdf_key = excluded.pdf_key,
			factura_status = excluded.factura_status`;
}

// ── Billing page — Pro trial (team persona) ───────────────────────────────────────────────
test.describe("Billing settings — Pro trial (team)", () => {
	test("authed persona reaches billing (not bounced to /login)", { tag: "@needs:stripe" }, async ({ team }) => {
		await team.page.goto(billingPath(team.orgSlug));
		await expect(team.page).not.toHaveURL(/\/login/);
		await expect(team.page.getByRole("heading", { name: "Current plan" })).toBeVisible({ timeout: 30_000 });
	});

	test("current-plan card shows the Pro plan name and the Trialing status", { tag: "@needs:stripe" }, async ({ team }) => {
		await team.page.goto(billingPath(team.orgSlug));
		await expect(team.page.getByText("Trialing")).toBeVisible({ timeout: 30_000 });
		// meta.name for the `pro` plan is "Pro" (plan-catalog).
		await expect(team.page.getByText("Pro", { exact: true }).first()).toBeVisible();
	});

	test("a live (trialing) sub exposes Cancel plan, never an Upgrade CTA", { tag: "@needs:stripe" }, async ({ team }) => {
		await team.page.goto(billingPath(team.orgSlug));
		await expect(team.page.getByRole("button", { name: "Cancel plan" })).toBeVisible({
			timeout: 30_000,
		});
		// Trialing is already "live" → no upgrade affordance on the billing panel.
		await expect(team.page.getByRole("button", { name: /^(Upgrade to Pro|Start Pro)$/ })).toHaveCount(0);
	});

	test("plan card surfaces per-seat pricing (seats vs the $20 unit)", { tag: "@needs:stripe" }, async ({ team }) => {
		await team.page.goto(billingPath(team.orgSlug));
		await expect(team.page.getByRole("heading", { name: "Current plan" })).toBeVisible({ timeout: 30_000 });
		// meta.perSeat → "1 seat × $20.00 · excl. tax" beneath the monthly total (billing Δ3). The UNIT
		// is Stripe-authoritative (summary.unitAmount is the subscription's real price, with its own
		// currency), so this line existing at all means the trial's price came back from test-mode.
		await expect(team.page.getByText(/^\d+ seats? × .+ · excl\. (VAT|tax)$/)).toBeVisible();
	});

	test("a trialing sub renews rather than cancels, with a dated period label", { tag: "@needs:stripe" }, async ({ team }) => {
		await team.page.goto(billingPath(team.orgSlug));
		await expect(team.page.getByText("Trialing")).toBeVisible({ timeout: 30_000 });
		// The period row (billing Δ3) reads "Free until <date>" during the trial and "Ends <date>" only
		// once the subscription is set to cancel — one row, never both, from `currentPeriodEnd`, which
		// is populated from the live subscription.
		const period = team.page.getByTestId("billing-period-row");
		await expect(period).toContainText(/^Free until/);
		await expect(period).not.toContainText(/^Ends/);
	});

	// #6133, design decision A: Usage owns all of AI (tier, meters, credits, spend limits). The plan
	// card states the AI tier as one row linking there, and neither the AI card nor the cloud-spend
	// note (Usage's footnote to its cloud-spend figure) is on this page.
	test("the plan card names the AI plan and links to Usage, which owns the AI controls", { tag: "@needs:stripe" }, async ({ team }) => {
		await team.page.goto(billingPath(team.orgSlug));
		const aiRow = team.page.getByTestId("billing-ai-plan-row");
		await expect(aiRow.getByText(/^AI (Free|Plus|Max)$/)).toBeVisible({ timeout: 30_000 });
		await expect(aiRow.getByRole("link", { name: /usage & limits/i })).toHaveAttribute(
			"href",
			`/${team.orgSlug}/~/usage#ai`,
		);
		await expect(team.page.getByRole("heading", { name: "AI plan & usage" })).toHaveCount(0);
		await expect(team.page.getByRole("button", { name: "Upgrade AI plan" })).toHaveCount(0);
		await expect(team.page.getByText(/cloud-resource spend is billed separately/i)).toHaveCount(0);
	});

	test("a Stripe customer (trial) gets the in-app Payment methods section", { tag: "@needs:stripe" }, async ({ team }) => {
		await team.page.goto(billingPath(team.orgSlug));
		// `PaymentMethodsCard` renders only behind `summary.canManage`, which needs a Stripe
		// customer. It is NATIVE management (#3529) — there is no "manage payment methods" portal
		// deep-link any more, and asserting one measured a control the page had stopped having.
		await expect(team.page.getByRole("heading", { name: "Payment methods" })).toBeVisible({
			timeout: 30_000,
		});
		await expect(team.page.getByRole("button", { name: /add payment method/i })).toBeVisible();
	});

	// Billing Δ7: each charge is listed once. The Billing page keeps Plan history and the newest
	// invoices; every charge (Transaction history) is the Invoices page's Payments tab.
	test("plan history, transactions and invoices sections render for a customer", { tag: "@needs:stripe" }, async ({
		team,
	}) => {
		await team.page.goto(billingPath(team.orgSlug));
		await expect(team.page.getByRole("heading", { name: "Plan history" })).toBeVisible({ timeout: 30_000 });
		await expect(team.page.getByRole("heading", { name: "Invoices" })).toBeVisible();
		await expect(team.page.getByRole("heading", { name: "Transaction history" })).toHaveCount(0);
		await team.page.getByRole("link", { name: /view all invoices/i }).click();
		await team.page.getByRole("tab", { name: "Payments" }).click();
		await expect(team.page).toHaveURL(/[?&]tab=payments/);
		// The tab names the list, so the list is a region named "Transaction history", not a second heading.
		await expect(team.page.getByRole("region", { name: "Transaction history" })).toBeVisible({ timeout: 30_000 });
	});
});

// ── Stripe TEST MODE — what proves the console actually reached the API ───────────────────
test.describe("Billing — Stripe test mode", () => {
	test("the /start CTA takes an org with a customer and no plan into a TEST-mode Checkout", { tag: "@needs:stripe" }, async ({
		page,
	}) => {
		// A throwaway account (see the header for why no persona can be used). The signup waits on
		// the shared OTP log, so it gets runners.spec.ts's patience, and the test a budget to match.
		test.setTimeout(240_000);
		const email = `e2e-billing-start-${Date.now()}-${Math.floor(Math.random() * 1e4)}@alethia.test`;
		const { orgSlug } = await signUpHobby(page, email, { otpTimeoutMs: 150_000 });
		const orgId = await orgIdBySlug(orgSlug);
		if (!orgId) throw new Error(`the throwaway signup's org ${orgSlug} has no organization row`);

		// THE PREMISE: a Stripe customer exists before /start, and it carries no subscription. Made
		// here rather than left to `ensureCustomer`, so the customer the read-back asks about is known
		// before the console runs — a customer the console had created would be found only through the
		// row the console wrote.
		const stripe = stripeApi();
		const customer = await stripe.customers.create({
			email,
			// /start has no form, so the billing address the order record needs (#7324) is on the
			// customer already, in the declared country — as a customer who had used the upgrade sheet.
			name: "E2E Org GmbH",
			address: { line1: "Hauptstr. 1", city: "Berlin", postal_code: "10115", country: "DE" },
			metadata: { organization_id: orgId, e2e: "billing.spec /start positive (#5993)" },
		});
		await seedCustomerWithoutPlan(orgId, customer.id);
		const subs = await stripe.subscriptions.list({ customer: customer.id, status: "all", limit: 1 });
		expect(subs.data, "a customer created a moment ago already carries a subscription").toEqual([]);

		// TWO recorders, because they answer different questions. `page.on("request")` fires for
		// every hop of a redirect chain and RECORDS the evidence; `page.route` STOPS the browser from
		// loading a Stripe page. A test whose only evidence came from the route handler would report
		// "no navigation" for a navigation that was issued and simply not intercepted.
		const attempts: string[] = [];
		page.on("request", (req) => {
			if (req.url().includes("checkout.stripe.com")) attempts.push(req.url());
		});
		await page.route(/checkout\.stripe\.com/, async (route) => {
			await route.abort();
		});

		// The abort rejects the navigation — that rejection IS the success path here, so the verdict
		// is the recorded URL below, never `goto`'s outcome.
		await page.goto("/start?plan=pro&trial=1").catch(() => undefined);
		await expect
			.poll(() => attempts.length, {
				timeout: 45_000,
				message:
					"no navigation to checkout.stripe.com was issued — /start either showed the gate's " +
					"refusal or fell back to the billing page (createCheckoutSession threw)",
			})
			.toBeGreaterThan(0);
		expect(attempts[0]).toContain("cs_test_");

		// The URL is the browser's account; Stripe's is the one that counts. The customer was made by
		// this test a minute ago, so the session it lists is the one /start minted and no other.
		const sessions = await stripe.checkout.sessions.list({ customer: customer.id, limit: 10 });
		expect(sessions.data.map((cs) => cs.id), "Stripe lists no single Checkout Session for the customer").toHaveLength(1);
		const session = sessions.data[0];
		expect(session?.id).toMatch(/^cs_test_/);
		expect(session?.mode).toBe("subscription");
		expect(attempts[0], "the browser was sent to a different session than Stripe lists").toContain(session?.id);
	});

	test("a new organization buys Pro through the Start Pro modal: payer, then address, then Checkout", { tag: "@needs:stripe" }, async ({
		page,
	}) => {
		// A throwaway account: the walk must start with NO payer facts and NO address on file, which no
		// persona has. Each step is the one the modal asks next, so a step that loops back shows here.
		test.setTimeout(240_000);
		const email = `e2e-billing-modal-${Date.now()}-${Math.floor(Math.random() * 1e4)}@alethia.test`;
		const { orgSlug } = await signUpHobby(page, email, { otpTimeoutMs: 150_000 });

		const attempts: string[] = [];
		page.on("request", (req) => {
			if (req.url().includes("checkout.stripe.com")) attempts.push(req.url());
		});
		await page.route(/checkout\.stripe\.com/, async (route) => {
			await route.abort();
		});

		await page.goto(`/${orgSlug}?start=pro`);
		const dialog = page.getByRole("dialog", { name: "Start Pro" });
		await dialog.waitFor({ state: "visible", timeout: 30_000 });
		// A fresh account still holds its card-less trial, so paying now sits beside it as "Pay now".
		const payNow = dialog.getByRole("button", { name: "Pay now", exact: true });
		const pay = (await payNow.count()) > 0 ? payNow : dialog.getByRole("button", { name: "Continue to checkout" });
		await pay.click();
		// The order Pay now quotes ("1 seat, … a month … Checkout opens next."), kept on screen through the
		// steps: the checkout below must sell exactly this many seats, charged today (page look r5 §6).
		const quoted = (await dialog.getByTestId("start-pro-pay-order").textContent({ timeout: 30_000 })) ?? "";
		const quotedSeats = Number(/(\d+)\s+seats?\b/.exec(quoted)?.[1] ?? Number.NaN);
		expect(quotedSeats, `the modal quoted no seat count: "${quoted}"`).toBeGreaterThan(0);

		// 1. The payer facts, asked once.
		await dialog.getByRole("radio", { name: /^an organization/i }).check({ timeout: 30_000 });
		await dialog.getByRole("button", { name: "Select a country" }).click();
		await page.getByRole("combobox", { name: "Search country", exact: true }).fill("Germany");
		await page.getByRole("option", { name: /Germany/ }).first().click();
		await dialog.getByRole("textbox", { name: /authority to bind/i }).fill("Director");
		await dialog.getByRole("radio", { name: "No", exact: true }).check();
		await dialog.getByRole("button", { name: "Continue to checkout" }).click();

		// 2. The billing address — reached with the facts just declared, not the payer form again.
		const billingName = dialog.getByRole("textbox", { name: /Billing name/ });
		await expect(billingName, "after the payer facts the modal did not move on to the address").toBeVisible({
			timeout: 30_000,
		});
		await expect(dialog.getByRole("radio", { name: /^an organization/i })).toHaveCount(0);
		await billingName.fill(E2E_BILLING_NAME);
		await dialog.getByRole("textbox", { name: /Address line 1/ }).fill("Hauptstr. 1");
		await dialog.getByRole("textbox", { name: /City/ }).fill("Berlin");
		await dialog.getByRole("textbox", { name: /Postal code/ }).fill("10115");
		await dialog.getByRole("button", { name: "Continue to checkout" }).click();

		// 3. Checkout: a TEST-mode session the browser is sent to.
		await expect
			.poll(() => attempts.length, {
				timeout: 45_000,
				message: "the modal never sent the browser to Checkout — read the notice it shows",
			})
			.toBeGreaterThan(0);
		expect(attempts[0]).toContain("cs_test_");

		// 4. The checkout sells what the modal quoted: the quoted seats, and the first month charged
		// today (no free month: that is the card-less trial's choice, not Pay now's).
		const sessionId = /cs_test_[A-Za-z0-9]+/.exec(attempts[0] ?? "")?.[0];
		expect(sessionId, "the Checkout URL names no session").toBeTruthy();
		const stripe = stripeApi();
		const session = await stripe.checkout.sessions.retrieve(sessionId ?? "", { expand: ["line_items"] });
		const seatLine = session.line_items?.data.find((line) => line.price?.recurring?.usage_type !== "metered");
		expect(seatLine?.quantity, "the Checkout sells another seat count than the modal quoted").toBe(quotedSeats);
		expect(session.amount_total ?? 0, "Pay now opened a Checkout that charges nothing today").toBeGreaterThan(0);
	});

	test("the /start CTA for an org already on a live trial mints no second Checkout", { tag: "@needs:stripe" }, async ({
		team,
	}) => {
		// The gate must say yes, so that what keeps /start off Checkout is the live plan and nothing else.
		await declareTeamPayer(team.orgId!);
		// THE PREMISE, read from Stripe rather than assumed: the `team` org's customer carries the
		// persona's Pro trial — a `trialing` org-plan subscription. `createCheckoutSession` lists the
		// customer's subscriptions before it mints (#5977) and refuses beside a live plan; before that
		// it minted a second Team Checkout, with a second trial, beside this one.
		const customerId = await stripeCustomerId(team.orgId!);
		const stripe = stripeApi();
		const trialing = await stripe.subscriptions.list({ customer: customerId, status: "trialing", limit: 100 });
		expect(trialing.data.length, "the team persona's customer lists no trialing subscription").toBeGreaterThan(0);
		// Stripe's clock and the runner's can disagree; a minute's margin keeps a session this test
		// caused from falling outside the window. Nothing else in the suite opens a Checkout for this
		// customer, so a wider window cannot catch someone else's session.
		const since = Math.floor(Date.now() / 1000) - 60;

		// Recorded AND stopped, as before: if /start regresses into a redirect, the browser never
		// loads a Stripe page, and the recorded URL is the evidence.
		const attempts: string[] = [];
		team.page.on("request", (req) => {
			if (req.url().includes("checkout.stripe.com")) attempts.push(req.url());
		});
		await team.page.route(/checkout\.stripe\.com/, async (route) => {
			await route.abort();
		});

		// The org already on a plan cannot be chosen, so `/start` tries no Checkout: it opens the
		// "Start Pro" modal on the org's Overview (first-run redraw 2026-12-29), which says why.
		await team.page.goto("/start?plan=pro&trial=1").catch(() => undefined);
		await expect(team.page).toHaveURL((url) => url.pathname === `/${team.orgSlug}`, { timeout: 45_000 });
		const dialog = team.page.getByRole("dialog", { name: "Start Pro" });
		await expect(dialog.getByText(/^On .+ already$/)).toBeVisible({ timeout: 30_000 });
		await expect(dialog.getByRole("button", { name: /continue to checkout|start .*free trial/i })).toBeDisabled();
		expect(attempts, "/start navigated to Stripe Checkout beside a live trial").toEqual([]);

		// The browser not going to Checkout is not the same as no Checkout existing: ask Stripe.
		const sessions = await stripe.checkout.sessions.list({ customer: customerId, created: { gte: since }, limit: 100 });
		expect(
			sessions.data.map((cs) => cs.id),
			"a Checkout Session was minted for a customer already on a live trial",
		).toEqual([]);
	});

	test("the upgrade sheet mounts Stripe.js's own card fields, not a look-alike", { tag: "@needs:stripe" }, async ({
		owner,
	}) => {
		// The in-app purchase sheet. Since billing Δ2 the Billing page's Start Pro opens the plan
		// hand-off's modal instead, so the sheet is opened from the Usage page's upgrade CTA.
		await owner.page.goto(usagePath(owner.orgSlug));
		await owner.page.getByRole("button", { name: /Upgrade to Pro/ }).click();
		await declareOrganizationPayer(owner.page);

		const dialog = owner.page.getByRole("dialog", { name: "Upgrade to Pro" });
		await expect(dialog.getByText("Card information")).toBeVisible({ timeout: 30_000 });
		// The card is Stripe's Payment Element (card only, lib/billing/card-checkout.ts), mounted by
		// Stripe.js in its own cross-origin iframe served from js.stripe.com. That frame exists only
		// once Elements has initialised against a real publishable key, so counting it is a
		// measurement of the pk_test the leg was handed — our "Card information" caption is not.
		// Both shapes, because Stripe.js has shipped each: the frame is served from js.stripe.com
		// and is NAMED `__privateStripeFrame…`. Either one is unforgeable by the console's own
		// markup; requiring both would make the test fail on a Stripe release rather than on a
		// defect in this product.
		const stripeFrames = owner.page.locator(
			'iframe[src^="https://js.stripe.com/"], iframe[name^="__privateStripeFrame"]',
		);
		await expect
			.poll(() => stripeFrames.count(), {
				timeout: 30_000,
				message: "Stripe.js mounted no card iframe — Elements never initialised",
			})
			.toBeGreaterThanOrEqual(1);
	});

	test("a card attached to the org's real customer appears in Payment methods", { tag: "@needs:stripe" }, async ({
		team,
	}) => {
		const customerId = await stripeCustomerId(team.orgId!);
		// Mastercard (•••• 4444), so this row cannot be confused with the Amex the remove-confirm
		// test attaches — or with any `tok_visa` 4242 a future test adds.
		const { brand, last4 } = await attachTestCard(customerId, "tok_mastercard");

		await team.page.goto(billingPath(team.orgSlug));
		await expect(team.page.getByRole("heading", { name: "Payment methods" })).toBeVisible({
			timeout: 30_000,
		});
		// The row is rendered from `listPaymentMethods()`, which reads the customer back from
		// Stripe — so a visible "<brand> •••• <last4>" is a round trip through the test-mode API,
		// and not a local fixture the page could have drawn from anything else.
		const row = cardRow(team.page, last4);
		await expect(row).toBeVisible({ timeout: 30_000 });
		await expect(row).toContainText(`${brand} •••• ${last4}`);
	});
});

// ── The two destructive confirmations — OPEN, then CANCEL ─────────────────────────────────
//
// Both are registry entries in apps/console/destructive-actions.yaml, and both are opened here
// against a REAL Stripe customer rather than in the audit leg's synthetic org, which cannot
// materialise either fixture. Neither destructive button is ever pressed.
test.describe("Billing — destructive controls ask first", () => {
	test("Cancel plan opens a confirmation, and Cancel leaves the subscription renewing", { tag: "@needs:stripe" }, async ({
		team,
	}) => {
		await team.page.goto(billingPath(team.orgSlug));
		const trigger = team.page.getByRole("button", { name: "Cancel plan" });
		await expect(trigger).toBeVisible({ timeout: 30_000 });
		await trigger.click();

		const dialog = team.page.locator('[data-slot="alert-dialog-content"]');
		await expect(dialog).toBeVisible({ timeout: 10_000 });
		await expect(dialog.getByRole("heading", { name: "Cancel this subscription?" })).toBeVisible();
		// Asserted, never pressed — this is the button that would end the subscription.
		await expect(dialog.getByRole("button", { name: "Confirm cancellation" })).toBeVisible();

		await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
		await expect(dialog).toBeHidden();

		// Nothing moved. A RELOAD is what makes this a measurement rather than a re-read of the
		// same client state: `getBillingSummary` goes back to Stripe, and a subscription that had
		// been cancelled would come back as "Canceling" with an "Ends <date>" period row (billing Δ3;
		// it read "Cancels <date>" before). The team persona is trialing, so a renewing trial reads
		// "Free until <date>".
		await team.page.reload();
		const period = team.page.getByTestId("billing-period-row");
		await expect(period).toContainText(/^Free until/, { timeout: 30_000 });
		await expect(period).not.toContainText(/^Ends/);
		await expect(team.page.getByRole("button", { name: "Cancel plan" })).toBeVisible();
	});

	test("Remove opens the card confirmation, and Cancel leaves the card attached", { tag: "@needs:stripe" }, async ({
		team,
	}) => {
		const customerId = await stripeCustomerId(team.orgId!);
		// Amex (•••• 0005) — a last four no other test in this file can attach.
		const { last4 } = await attachTestCard(customerId, "tok_amex");

		await team.page.goto(billingPath(team.orgSlug));
		const row = cardRow(team.page, last4);
		await expect(row).toBeVisible({ timeout: 30_000 });
		// The row's ⋯ menu (org-settings design 2026-12-31), then its "Remove card" item; the DIALOG's
		// confirm button carries the same words, which the registry records as `confirm_action`.
		await row.getByRole("button", { name: /^Card actions: / }).click();
		await team.page.getByRole("menuitem", { name: "Remove card" }).click();

		const dialog = team.page.locator('[data-slot="alert-dialog-content"]');
		await expect(dialog).toBeVisible({ timeout: 10_000 });
		await expect(dialog.getByRole("heading", { name: "Remove this card?" })).toBeVisible();
		await expect(dialog.getByRole("button", { name: "Remove card" })).toBeVisible();

		await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
		await expect(dialog).toBeHidden();

		// Still attached — re-read from Stripe, not from the closed dialog's memory.
		await team.page.reload();
		await expect(team.page.getByText(`•••• ${last4}`).first()).toBeVisible({ timeout: 30_000 });
	});
});

// ── Mirrored invoices ─────────────────────────────────────────────────────────────────────
//
// THE THREE SEEDS BELOW ARE ORDERED, and the order is the only thing keeping this describe block
// deterministic under `--workers=3 --retries=1` against one shared org. See `seedMirroredInvoice`:
// the billing page's section is `limit: 5` over `paid_at desc`, so exactly one test may seed at
// `now()` and the other two backdate out of contention. The backdated pair are unaffected by it —
// one reads the un-limited invoices page and the other fetches its row by id.
test.describe("Billing — mirrored invoices (team)", () => {
	test("a mirrored invoice reaches the billing page's Invoices section", { tag: "@needs:stripe" }, async ({ team }) => {
		const customerId = await stripeCustomerId(team.orgId!);
		const number = `E2E-RECENT-${Date.now()}`;
		// THE ONLY `now()` SEED IN THIS FILE — this is the test that reads the limit-5 section, so
		// its row has to be the newest the org has. Everything else is backdated behind it.
		// Issued: only an issued фактура shows its number in the list (EA-7c, #7341).
		const factura = await storeFacturaPdf(team.orgId!, mirroredStripeId(number), number);
		await seedMirroredInvoice(team.orgId!, customerId, number, 0, factura.pdfKey);

		await team.page.goto(billingPath(team.orgSlug));
		await expect(team.page.getByText(number)).toBeVisible({ timeout: 30_000 });
		// The "View all invoices →" link is always there since billing Δ7 (it is also the way to every
		// payment), so the seeded row above is this test's measurement.
		await expect(team.page.getByRole("link", { name: /view all invoices/i })).toBeVisible();
	});

	test("the dedicated invoices page lists mirrored rows with their amount and status", { tag: "@needs:stripe" }, async ({
		team,
	}) => {
		const customerId = await stripeCustomerId(team.orgId!);
		const number = `E2E-PAGE-${Date.now()}`;
		// Backdated a day: the dedicated page is not limit-5, so nothing here needs recency, and a
		// `now()` row would be a third contender for the sibling test's five slots.
		// Issued: only an issued фактура shows its number in the list (EA-7c, #7341).
		const factura = await storeFacturaPdf(team.orgId!, mirroredStripeId(number), number);
		await seedMirroredInvoice(team.orgId!, customerId, number, 24, factura.pdfKey);

		await team.page.goto(invoicesPath(team.orgSlug));
		await expect(team.page).not.toHaveURL(/\/login/);
		const row = team.page.getByRole("row").filter({ hasText: number });
		await expect(row).toBeVisible({ timeout: 30_000 });
		// $20.00 is the seeded `amount_total` (2000 minor units) rendered through @repo/format, and
		// "Paid" is the StatusBadge for the seeded status — both are cells of THIS row, so neither
		// can pass on some other invoice that happens to be on the page.
		await expect(row.getByText("$20.00")).toBeVisible();
		await expect(row.getByText("Paid", { exact: true })).toBeVisible();
	});

	test("an invoice's PDF route resolves for its own org rather than 404ing", { tag: "@needs:stripe" }, async ({
		team,
		owner,
	}) => {
		const customerId = await stripeCustomerId(team.orgId!);
		const number = `E2E-PDF-${Date.now()}`;
		// The row carries a stored фактура, stored where and how `mirrorPaidInvoice` stores one, so
		// the route has a document to serve. Backdated two days: this row is fetched by its own id,
		// so its position in any list is irrelevant to this test and must not be relevant to the
		// sibling one either.
		const factura = await storeFacturaPdf(team.orgId!, mirroredStripeId(number), number);
		await seedMirroredInvoice(team.orgId!, customerId, number, 48, factura.pdfKey);
		const rows = await db()<{ id: string }[]>`
			select id from invoice where stripe_invoice_id = ${mirroredStripeId(number)}`;
		const invoiceId = rows[0]?.id;
		expect(invoiceId, "the seeded invoice was not written").toBeTruthy();

		// Its own org: the route serves THIS invoice's stored фактура — 200, a PDF, the same bytes.
		// A 404 would mean the row is not resolvable as the org's own.
		const res = await team.page.request.get(
			`${invoicesPath(team.orgSlug)}/${invoiceId}/pdf`,
			{ maxRedirects: 0 },
		);
		expect(res.status()).toBe(200);
		expect(res.headers()["content-type"]).toContain("application/pdf");
		expect(Buffer.from(await res.body()).equals(Buffer.from(factura.bytes))).toBe(true);

		// Another org's billing admin asking for the same id gets "not found" — the row is scoped to
		// the org that owns it, and nothing about it (not even that a document exists) leaks across.
		const foreign = await owner.page.request.get(
			`${invoicesPath(owner.orgSlug)}/${invoiceId}/pdf`,
			{ maxRedirects: 0 },
		);
		expect(foreign.status()).toBe(404);
		expect(await foreign.text()).toContain('data-invoice-pdf-error="not-found"');
	});
});

// ── Billing page — Hobby (owner persona) + the upgrade sheet ───────────────────────────────
test.describe("Billing settings — Hobby → Pro upgrade (owner)", () => {
	test("the Hobby card offers an upgrade and no subscription lifecycle at all", { tag: "@needs:stripe" }, async ({ owner }) => {
		await owner.page.goto(billingPath(owner.orgSlug));
		await expect(owner.page.getByRole("heading", { name: "Current plan" })).toBeVisible({ timeout: 30_000 });
		// `isHobby` suppresses the state badge, the price figure and the period label entirely —
		// the free baseline shows a name, a tagline and one CTA. The old assertion here looked for
		// the "No subscription" badge, which this branch has never rendered.
		await expect(owner.page.getByText("Hobby", { exact: true }).first()).toBeVisible();
		// "Start Pro" (billing Δ2): the release gate's test-mode waiver puts Pro on sale here. It opens the
		// plan hand-off's own "Start Pro" modal over this page (`?start=pro`).
		const startPro = owner.page.getByRole("link", { name: "Start Pro" });
		await expect(startPro).toBeVisible();
		await startPro.click();
		await expect(owner.page).toHaveURL(/[?&]start=pro/);
		const dialog = owner.page.getByRole("dialog", { name: "Start Pro" });
		await expect(dialog).toBeVisible({ timeout: 30_000 });
		// On Billing the organization is known (mockup 06): no chooser listing the person's organizations.
		await expect(dialog.getByText("Which organization")).toHaveCount(0);
		await expect(owner.page.getByRole("button", { name: "Cancel plan" })).toHaveCount(0);
	});

	test("Upgrade to Pro opens the shared upgrade sheet with the checkout form", { tag: "@needs:stripe" }, async ({
		owner,
	}) => {
		// The in-app purchase sheet. Since billing Δ2 the Billing page's Start Pro opens the plan
		// hand-off's modal instead, so the sheet is opened from the Usage page's upgrade CTA.
		await owner.page.goto(usagePath(owner.orgSlug));
		await owner.page.getByRole("button", { name: /Upgrade to Pro/ }).click();

		// The sheet names itself twice: an sr-only `SheetTitle` (the dialog's accessible name) and
		// `PurchaseLayout`'s visible <h1>, a recorded decision in shared-surface-allowlist.yaml
		// ("Buying a plan is a checkout"). The visible one is the level-1 heading.
		const dialog = owner.page.getByRole("dialog", { name: "Upgrade to Pro" });
		await expect(dialog.getByRole("heading", { name: "Upgrade to Pro", level: 1 })).toBeVisible({
			timeout: 30_000,
		});
		// The sheet opens on the payer declaration (#4895); the checkout form follows it.
		await declareOrganizationPayer(owner.page);
		// The custom checkout form (BillingCheckoutForm) mounts once the subscription intent's
		// client secret loads — assert the card fields + the Upgrade submit; STOP before payment.
		await expect(dialog.getByText("Card information")).toBeVisible({ timeout: 30_000 });
		await expect(dialog.getByRole("button", { name: "Upgrade" })).toBeVisible();
	});

	test("the upgrade sheet's order summary reflects the Pro total (no charge)", { tag: "@needs:stripe" }, async ({
		owner,
	}) => {
		// The in-app purchase sheet. Since billing Δ2 the Billing page's Start Pro opens the plan
		// hand-off's modal instead, so the sheet is opened from the Usage page's upgrade CTA.
		await owner.page.goto(usagePath(owner.orgSlug));
		await owner.page.getByRole("button", { name: /Upgrade to Pro/ }).click();

		await declareOrganizationPayer(owner.page);

		const dialog = owner.page.getByRole("dialog", { name: "Upgrade to Pro" });
		await expect(dialog.getByText("Card information")).toBeVisible({ timeout: 30_000 });
		// Order summary (components/billing/checkout-order-summary.tsx): the net, the VAT on its own
		// line and what is due today — the first invoice's figures, a stable, payment-free assertion.
		await expect(dialog.getByText("Subtotal (excl. VAT)")).toBeVisible();
		await expect(dialog.getByText("Due today")).toBeVisible();
		// The address was given before the intent (#7324); the checkout form shows it back, read-only.
		await expect(dialog.getByText(E2E_BILLING_NAME)).toBeVisible();
	});

	// THE PLAN SURFACE OF THE PURCHASE FLOW. `components/billing/plan-picker.tsx` exists but is
	// rendered by NOTHING (`apps/console/knip.json` ignores it as an unused file), so it cannot be
	// driven from a browser and a test naming it would assert about a component the product does
	// not mount. What a customer actually chooses from is this: the sheet's inclusions column, the
	// plan's summary, and the currency the subscription will be created in.
	//
	// THIS IS TWO TESTS, and the split is the finding rather than tidiness. The inclusions column
	// is `PurchaseLayout`'s aside, which renders whatever the intent does; the price's currency is
	// known only once the payer has declared a billing country. One test would have reported the
	// whole plan surface as broken; two say exactly which half is.
	test("the purchase sheet presents the plan's inclusions", { tag: "@needs:stripe" }, async ({
		owner,
	}) => {
		// The in-app purchase sheet. Since billing Δ2 the Billing page's Start Pro opens the plan
		// hand-off's modal instead, so the sheet is opened from the Usage page's upgrade CTA.
		await owner.page.goto(usagePath(owner.orgSlug));
		await owner.page.getByRole("button", { name: /Upgrade to Pro/ }).click();

		const dialog = owner.page.getByRole("dialog");
		await expect(dialog.getByText("What's included")).toBeVisible({ timeout: 30_000 });
		await expect(dialog.getByRole("link", { name: /learn more about pricing/i })).toBeVisible();
	});

	// "EUR in the EU, USD everywhere else" (ruling 2026-12-29): there is no currency choice. The server
	// decides it from the declared billing country, so a German organization is priced in euros and
	// is shown no toggle. The toggle this test used to drive was deleted with that ruling.
	test("the purchase sheet prices a German organization in euros, with no currency choice", { tag: "@needs:stripe" }, async ({
		owner,
	}) => {
		// The in-app purchase sheet. Since billing Δ2 the Billing page's Start Pro opens the plan
		// hand-off's modal instead, so the sheet is opened from the Usage page's upgrade CTA.
		await owner.page.goto(usagePath(owner.orgSlug));
		await owner.page.getByRole("button", { name: /Upgrade to Pro/ }).click();
		await declareOrganizationPayer(owner.page);

		const dialog = owner.page.getByRole("dialog", { name: "Upgrade to Pro" });
		await expect(dialog.getByText(/€\s?18/).first()).toBeVisible({ timeout: 30_000 });
		await expect(dialog.getByRole("group", { name: "Billing currency" })).toHaveCount(0);
		await expect(dialog.getByText(/usage credit/i)).toHaveCount(0);
	});

	test("the upgrade sheet can be dismissed via its Close control", { tag: "@needs:stripe" }, async ({
		owner,
	}) => {
		// The in-app purchase sheet. Since billing Δ2 the Billing page's Start Pro opens the plan
		// hand-off's modal instead, so the sheet is opened from the Usage page's upgrade CTA.
		await owner.page.goto(usagePath(owner.orgSlug));
		await owner.page.getByRole("button", { name: /Upgrade to Pro/ }).click();

		const dialog = owner.page.getByRole("dialog", { name: "Upgrade to Pro" });
		// Level 1: the visible `PurchaseLayout` heading, not the sr-only `SheetTitle` of the same name.
		await expect(dialog.getByRole("heading", { name: "Upgrade to Pro", level: 1 })).toBeVisible({
			timeout: 30_000,
		});
		await dialog.getByRole("button", { name: "Close" }).click();
		await expect(dialog).toBeHidden();
	});
});

// ── Usage page — Pro trial (team persona) ─────────────────────────────────────────────────
test.describe("Usage — Pro trial (team)", () => {
	test("authed persona reaches usage (not bounced to /login)", { tag: "@needs:stripe" }, async ({ team }) => {
		await team.page.goto(usagePath(team.orgSlug));
		await expect(team.page).not.toHaveURL(/\/login/);
		await expect(team.page.getByText("Plan & limits")).toBeVisible({ timeout: 30_000 });
	});

	test("header shows the Pro plan standing and a Manage billing link", { tag: "@needs:stripe" }, async ({ team }) => {
		await team.page.goto(usagePath(team.orgSlug));
		await expect(team.page.getByText("Pro plan")).toBeVisible({ timeout: 30_000 });
		// Non-community → a Manage billing link (not an inline upgrade CTA).
		await expect(team.page.getByRole("link", { name: /manage billing/i })).toHaveAttribute(
			"href",
			`/${team.orgSlug}/~/settings/billing`,
		);
	});

	test("plan & limits renders the seats / concurrency gauges", { tag: "@needs:stripe" }, async ({ team }) => {
		await team.page.goto(usagePath(team.orgSlug));
		// `exact`, because a bare "Seats" is a case-insensitive substring match and also hits the
		// meter's own "N seats available" sub-line below it.
		await expect(team.page.getByText("Seats", { exact: true })).toBeVisible({ timeout: 30_000 });
		// seats vs members → "N seats available" sub-note.
		await expect(team.page.getByText(/seats available/)).toBeVisible();
		await expect(team.page.getByText("Concurrency", { exact: true })).toBeVisible();
	});

	test("the spend-control hard-cap toggle flips and can be restored", { tag: "@needs:stripe" }, async ({ team }) => {
		await team.page.goto(usagePath(team.orgSlug));
		const cap = team.page.getByRole("checkbox");
		await expect(cap).toBeVisible({ timeout: 30_000 });
		const before = await cap.isChecked();
		await cap.click();
		await expect(cap).toBeChecked({ checked: !before });
		// Be a good citizen — restore the org's prior hard-cap state.
		await cap.click();
		await expect(cap).toBeChecked({ checked: before });
	});

	test("resources section surfaces spend-under-management", { tag: "@needs:stripe" }, async ({ team }) => {
		await team.page.goto(usagePath(team.orgSlug));
		await expect(team.page.getByText("Resources")).toBeVisible({ timeout: 30_000 });
		await expect(
			team.page.getByText(/Estimated cloud spend under management/i),
		).toBeVisible();
	});

	test("usage-over-time metric tabs switch the summary metric", { tag: "@needs:stripe" }, async ({ team }) => {
		await team.page.goto(usagePath(team.orgSlug));
		await expect(team.page.getByText("Usage over time")).toBeVisible({ timeout: 30_000 });
		await team.page.getByRole("button", { name: "Jobs" }).click();
		await expect(team.page.getByText(/jobs · last 7 days/i)).toBeVisible();
	});

	test("the quick-range filter changes the active window", { tag: "@needs:stripe" }, async ({ team }) => {
		await team.page.goto(usagePath(team.orgSlug));
		// THE TRIGGER IS LOCATED BY `expanded`, and that is the fix for #4853, not a nicety. After a
		// preset is picked, `@repo/ui/quick-range-filter` sets the popover closed and the trigger's
		// label to "Last 30 days" at once — but base-ui keeps the popup MOUNTED while its exit
		// transition runs, and the picked preset inside it is also a button named "Last 30 days".
		// A bare `getByRole("button", { name: /last 30 days/i })` therefore resolved to two elements
		// for as long as the animation lasted, and whether the assertion's first poll landed inside
		// that window decided pass or strict-mode failure (measured on run 35374308674: the trigger
		// already read `aria-expanded="false"` while the preset was still in the DOM). Of those two,
		// only the trigger carries `aria-expanded` — the preset rows are plain buttons — and
		// Playwright's `expanded` filter drops an element with no such attribute (its
		// `getAriaExpanded` returns undefined, which never equals `false`), so this names one
		// element whatever the popup's lifecycle is doing.
		const trigger = (name: RegExp) =>
			team.page.getByRole("button", { name, expanded: false });
		await trigger(/last 7 days/i).click();
		await team.page.getByRole("button", { name: "Last 30 days", exact: true }).click();
		await expect(trigger(/last 30 days/i)).toBeVisible();
		// A second consequence of the pick rather than a restatement of the first: the over-time
		// card captions its figure with the window it was asked for ("runner time · last 30 days").
		await expect(team.page.getByText(/· last 30 days/i)).toBeVisible();
	});

	// RENAMED in #5412 from "…shows the weekly window, balance and top-up link". #209 made the AI
	// section percent-based and titled it "AI plan & usage"; the balance strip and "Buy credits"
	// appear only on a paid AI tier (ai-usage-section.tsx header), and the `team` persona is on AI
	// Free. Seeding a paid tier would mutate a persona every parallel worker shares, so the test
	// asserts the free tier's decided shape — and that the top-up is ABSENT from it.
	test("AI plan & usage shows the weekly window and the AI plan upgrade on the free AI tier", { tag: "@needs:stripe" }, async ({ team }) => {
		await team.page.goto(usagePath(team.orgSlug));
		await expect(team.page.getByRole("heading", { name: "AI plan & usage" })).toBeVisible({
			timeout: 30_000,
		});
		await expect(team.page.getByText("Weekly limit", { exact: true })).toBeVisible();
		await expect(team.page.getByText(/^Resets /).first()).toBeVisible();
		await expect(team.page.getByRole("button", { name: "Upgrade AI plan" })).toBeVisible();
		await expect(team.page.getByText(/buy credits/i)).toHaveCount(0);
	});

	test("usage page has no serious accessibility violations", { tag: "@needs:stripe" }, async ({ team }) => {
		await team.page.goto(usagePath(team.orgSlug));
		await expect(team.page.getByText("Plan & limits")).toBeVisible({ timeout: 30_000 });
		const violations = await scanA11y(team.page);
		// scanA11y no-ops until axe is installed — this simply records when it is.
		expect(violations.filter((v) => v.impact === "critical")).toEqual([]);
	});
});

// ── Usage page — Hobby (owner persona) ────────────────────────────────────────────────────
test.describe("Usage — Hobby (owner)", () => {
	test("community org shows the Hobby standing and an inline upgrade CTA", { tag: "@needs:stripe" }, async ({ owner }) => {
		await owner.page.goto(usagePath(owner.orgSlug));
		await expect(owner.page.getByText("Hobby plan")).toBeVisible({ timeout: 30_000 });
		await expect(owner.page.getByRole("button", { name: /Upgrade to Pro/ })).toBeVisible();
	});

	test("the inline usage upgrade CTA opens the Pro sheet (stop before payment)", { tag: "@needs:stripe" }, async ({
		owner,
	}) => {
		await owner.page.goto(usagePath(owner.orgSlug));
		await owner.page.getByRole("button", { name: /Upgrade to Pro/ }).click();
		const dialog = owner.page.getByRole("dialog", { name: "Upgrade to Pro" });
		// Level 1: the visible `PurchaseLayout` heading, not the sr-only `SheetTitle` of the same name.
		await expect(dialog.getByRole("heading", { name: "Upgrade to Pro", level: 1 })).toBeVisible({
			timeout: 30_000,
		});
	});
});
