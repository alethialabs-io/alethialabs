// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// scripts/stripe-setup.ts as a plan/apply tool (EA-6, #7322), against an in-memory Stripe account
// (tests/scripts/stripe-fake.ts). Pinned: `--plan` writes nothing; `--apply` converges and a second
// apply writes nothing; prices are the catalog's amounts, exclusive of tax in every currency; every
// product carries the SaaS tax code; Stripe Tax is active with one BG small-seller registration and the
// account tax ID BG208913663, whose invoice-default flag is a by-hand step; a drifted price is
// replaced, never edited; the portal allows no tax-ID or address edit and carries the headline and legal links; the default payment method
// configuration offers exactly card, Apple Pay, Google Pay and Link; the webhook has exactly the
// handler's events; its signing secret reaches a 0600 file and never the output; a live key needs
// `--live`; every customer the console creates carries the "not a tax invoice" footer.

import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { aiPlanUnitAmountCents, planUnitAmountCents } from "@repo/plan-catalog";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	ALL_PAYMENT_METHODS,
	computePlan,
	DEFAULT_TAX_BEHAVIOR,
	DESIRED_PAYMENT_METHODS,
	DESIRED_PORTAL,
	DESIRED_PRICES,
	DESIRED_PRODUCTS,
	DESIRED_TAX_REGISTRATION,
	HEAD_OFFICE,
	modeRefusal,
	parseHeadOffice,
	paymentMethodUpdateParams,
	readState,
	resolveKey,
	RETIRED_AT_METADATA_KEY,
	RETIREMENT_GRACE_SECONDS,
	runSetup,
	SAAS_TAX_CODE,
	SELLER_VAT_ID,
	sellerVatId,
	type StripeKeyEnv,
	WEBHOOK_EVENTS,
} from "../../scripts/stripe-setup";
import { SELL_NOW_LOOKUP_KEYS } from "../../lib/billing/price-keys";
import { PRICE_CATALOG_VERSION_METADATA_KEY } from "../../lib/billing/price-line";
import { STRIPE_INVOICE_FOOTER } from "../../lib/billing/receipt-footer";
import {
	emptyAccount,
	FAKE_WEBHOOK_SECRET,
	type FakeAccount,
	fakeClient,
	pmSetting,
	setInvoiceDefaultTaxIds,
} from "./stripe-fake";

const TEST_KEY = "sk_test_unit_000";
const LIVE_KEY = "sk_live_unit_000";
const URL = "https://alethialabs.io/api/webhooks/stripe";

let dir: string;
let lines: string[];

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "stripe-setup-"));
	lines = [];
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** Runs the CLI against `acct` with a test key, collecting output. */
function run(acct: FakeAccount, argv: string[], env: StripeKeyEnv = { STRIPE_API_KEY: TEST_KEY }) {
	return runSetup(argv, env, () => fakeClient(acct), (l) => lines.push(l), join(dir, "secrets"));
}

/** The console's configured fallback ids, as the operator gives them to an archiving run. */
const FALLBACK_ENV = {
	STRIPE_PRICE_PRO: "price_env_pro",
	STRIPE_PRICE_METER_PRO: "price_env_meter",
	STRIPE_PRICE_AI_PLUS: "price_env_ai_plus",
	STRIPE_PRICE_AI_MAX: "price_env_ai_max",
};

/** Runs the CLI against a LIVE-mode `acct`, with the fallback ids given: the only run that may archive. */
function runLive(acct: FakeAccount, argv: string[], env: StripeKeyEnv = { STRIPE_API_KEY: LIVE_KEY, ...FALLBACK_ENV }) {
	acct.livemode = true;
	return run(acct, [...argv, "--live"], env);
}

/** Moves `price`'s retirement stamp back past the grace period, as if it had been retired long ago. */
function retiredLongAgo(price: { metadata: Record<string, string> }): void {
	price.metadata[RETIRED_AT_METADATA_KEY] = String(Math.floor(Date.now() / 1000) - RETIREMENT_GRACE_SECONDS - 60);
}

describe("keys and modes", () => {
	it("prefers STRIPE_API_KEY (the creds profile) and falls back to STRIPE_SECRET_KEY", () => {
		expect(resolveKey({ STRIPE_API_KEY: TEST_KEY })).toEqual({ ok: true, key: TEST_KEY, mode: "test" });
		expect(resolveKey({ STRIPE_SECRET_KEY: LIVE_KEY })).toEqual({ ok: true, key: LIVE_KEY, mode: "live" });
		expect(resolveKey({ STRIPE_API_KEY: "rk_test_x" })).toMatchObject({ ok: true, mode: "test" });
	});

	it("refuses two different keys, no key, and a publishable key, without echoing the key", () => {
		const both = resolveKey({ STRIPE_API_KEY: TEST_KEY, STRIPE_SECRET_KEY: LIVE_KEY });
		expect(both.ok).toBe(false);
		expect(JSON.stringify(both)).not.toContain("unit_000");
		expect(resolveKey({}).ok).toBe(false);
		const pk = resolveKey({ STRIPE_API_KEY: "pk_live_abc" });
		expect(pk.ok).toBe(false);
		expect(JSON.stringify(pk)).not.toContain("pk_live_abc");
	});

	it("refuses a live key without --live, and --live with a test key", () => {
		expect(modeRefusal("live", false)).toMatch(/--live/);
		expect(modeRefusal("test", true)).toMatch(/TEST key/);
		expect(modeRefusal("live", true)).toBeNull();
		expect(modeRefusal("test", false)).toBeNull();
	});

	it("a live key without --live exits 2 before any Stripe call", async () => {
		const make = vi.fn(() => fakeClient(emptyAccount()));
		const code = await runSetup(["--plan"], { STRIPE_API_KEY: LIVE_KEY }, make, (l) => lines.push(l), dir);
		expect(code).toBe(2);
		expect(make).not.toHaveBeenCalled();
		expect(lines.join("\n")).not.toContain(LIVE_KEY);
	});

	it("with --live, prints the target account first", async () => {
		const acct = emptyAccount();
		const code = await run(acct, ["--live", "--plan"], { STRIPE_API_KEY: LIVE_KEY });
		expect(code).toBe(0);
		expect(lines[0]).toBe("→ Stripe LIVE mode · account acct_test123 · Alethia Labs sandbox · country BG");
	});

	it("needs exactly one of --plan or --apply and refuses unknown flags", async () => {
		expect(await run(emptyAccount(), [])).toBe(2);
		expect(await run(emptyAccount(), ["--plan", "--apply"])).toBe(2);
		expect(await run(emptyAccount(), ["--plan", "--write-env"])).toBe(2);
		expect(await run(emptyAccount(), ["--plan", "--webhook-url=http://insecure"])).toBe(2);
	});
});

describe("head office", () => {
	it("splits LEGAL_ENTITY's address into Stripe fields", () => {
		expect(HEAD_OFFICE).toEqual({
			line1: "9 Sirak Skitnik Street",
			line2: "entrance A, floor 4, apartment 7, Slatina District",
			city: "Sofia",
			postal_code: "1111",
			country: "BG",
		});
	});

	it("throws on an address it cannot read rather than guessing", () => {
		expect(() => parseHeadOffice("Somewhere, Atlantis")).toThrow(/unexpected shape/);
	});
});

describe("--plan", () => {
	it("on an empty account lists every object to create and writes nothing", async () => {
		const acct = emptyAccount();
		const code = await run(acct, ["--plan", `--webhook-url=${URL}`]);
		expect(code).toBe(0);
		expect(acct.writes).toEqual([]);
		const out = lines.join("\n");
		expect(out).toContain("Plan: 12 to create, 3 to update, 0 to replace");
		expect(out).toContain("+ tax registration BG standard, small_seller, active from now");
		expect(out).toContain(`+ account tax ID eu_vat ${SELLER_VAT_ID}`);
		expect(out).toContain(`+ product pro "Alethia Pro" (tax_code ${SAAS_TAX_CODE})`);
		expect(out).toContain("+ price alethia_pro_monthly");
		expect(out).toContain("+ meter alethia_runner_minutes");
		expect(out).toContain(`+ webhook ${URL} (${WEBHOOK_EVENTS.length} events)`);
		expect(out).toMatch(/~ portal bpc_default: customer_update \["address","email","tax_id"\] → \["email"\]/);
		expect(out).toContain('~ tax settings: defaults.tax_code (none) → txcd_10103001');
		expect(out).toContain(`headline (none) → "${DESIRED_PORTAL.headline}"`);
		expect(out).toContain("~ payment methods pmc_default: on apple_pay; off bancontact ideal sepa_debit");
	});

	it("blocks (exit 1) when the account has no default payment method configuration", async () => {
		const acct = emptyAccount();
		acct.pmcs = acct.pmcs.filter((c) => !c.is_default);
		expect(await run(acct, ["--apply"])).toBe(1);
		expect(acct.writes).toEqual([]);
		expect(lines.join("\n")).toContain("No default payment method configuration");
	});

	it("blocks (exit 1) when the account does not offer a desired method, rather than half-applying", async () => {
		const acct = emptyAccount();
		const pmc = acct.pmcs.find((c) => c.is_default);
		if (!pmc) throw new Error("no default pmc");
		delete pmc.link;
		expect(await run(acct, ["--apply"])).toBe(1);
		expect(acct.writes).toEqual([]);
		expect(lines.join("\n")).toContain("the account does not offer link");
	});

	it("blocks (exit 1) when the account has no default portal configuration", async () => {
		const acct = emptyAccount();
		acct.portals = [];
		expect(await run(acct, ["--plan"])).toBe(1);
		expect(lines.join("\n")).toContain("No default Customer Portal configuration");
	});
});

describe("--apply", () => {
	it("creates the catalog at the plan-catalog amounts, exclusive of tax in USD and EUR, with the SaaS tax code", async () => {
		const acct = emptyAccount();
		expect(await run(acct, ["--apply"])).toBe(0);

		expect(acct.products.map((p) => [p.metadata.alethia, p.tax_code])).toEqual([
			["pro", SAAS_TAX_CODE],
			["runner_minutes", SAAS_TAX_CODE],
			["ai_plus", SAAS_TAX_CODE],
			["ai_max", SAAS_TAX_CODE],
		]);
		const byKey = new Map(acct.prices.map((p) => [p.lookup_key, p]));
		const expectFlat = (key: string, usd: number, eur: number) => {
			const p = byKey.get(key);
			expect(p).toMatchObject({
				unit_amount: usd,
				tax_behavior: "exclusive",
				currency_options: { eur: { unit_amount: eur, tax_behavior: "exclusive" } },
				recurring: { interval: "month", usage_type: "licensed" },
			});
		};
		expectFlat("alethia_pro_monthly", planUnitAmountCents("pro"), planUnitAmountCents("pro", "eur"));
		expectFlat("alethia_ai_plus_monthly", aiPlanUnitAmountCents("ai_plus"), aiPlanUnitAmountCents("ai_plus", "eur"));
		expectFlat("alethia_ai_max_monthly", aiPlanUnitAmountCents("ai_max"), aiPlanUnitAmountCents("ai_max", "eur"));
		expect(byKey.get("alethia_runner_minutes_pro")).toMatchObject({
			tax_behavior: "exclusive",
			currency_options: { eur: { tax_behavior: "exclusive" } },
			billing_scheme: "tiered",
			recurring: { usage_type: "metered", meter: acct.meters[0]?.id },
			tiers: [
				{ up_to: 500, unit_amount: 0 },
				{ up_to: null, unit_amount_decimal: "1.2" },
			],
		});

		expect(acct.tax.defaults).toEqual({ tax_code: SAAS_TAX_CODE, tax_behavior: "exclusive" });
		expect(acct.tax.head_office?.address).toEqual(HEAD_OFFICE);
		const portal = acct.portals[0]?.features;
		expect(portal?.customer_update.allowed_updates).toEqual(["email"]);
		expect(portal?.invoice_history.enabled).toBe(false);
		expect(portal?.subscription_update.enabled).toBe(false);
		expect(acct.portals[0]?.business_profile).toEqual({
			headline: DESIRED_PORTAL.headline,
			privacy_policy_url: "https://alethialabs.io/privacy",
			terms_of_service_url: "https://alethialabs.io/terms",
		});
		expect(lines).toContain("✓ Converged: a second plan is empty.");
		expect(lines.some((l) => /^STRIPE_PRICE_PRO=price_\d+$/.test(l))).toBe(true);
	});

	it("is idempotent: a second apply writes nothing and a plan after it is empty", async () => {
		const acct = emptyAccount();
		expect(await run(acct, ["--apply", `--webhook-url=${URL}`])).toBe(0);
		const writes = acct.writes.length;
		lines = [];
		expect(await run(acct, ["--apply", `--webhook-url=${URL}`])).toBe(0);
		expect(acct.writes.length).toBe(writes);
		expect(lines).toContain("No changes.");
		const plan = computePlan(await readState(fakeClient(acct), URL));
		expect(plan.actions).toEqual([]);
		expect(plan.errors).toEqual([]);
	});

	it("replaces a price whose tax behaviour is unspecified: new price takes the lookup key, old one retired, NOT archived", async () => {
		const acct = emptyAccount();
		await run(acct, ["--apply"]);
		const old = acct.prices.find((p) => p.lookup_key === "alethia_pro_monthly");
		if (!old) throw new Error("no pro price");
		old.tax_behavior = "unspecified";
		lines = [];
		expect(await run(acct, ["--plan"])).toBe(0);
		expect(lines.join("\n")).toContain(`± price alethia_pro_monthly: replace ${old.id} (tax_behavior "unspecified" → exclusive)`);

		expect(await run(acct, ["--apply"])).toBe(0);
		const current = acct.prices.find((p) => p.lookup_key === "alethia_pro_monthly");
		expect(current?.id).not.toBe(old.id);
		expect(current?.tax_behavior).toBe("exclusive");
		// Never archived in the run that moves the key: stamped, keyed by version, still active.
		expect(old).toMatchObject({ active: true, lookup_key: "alethia_pro_monthly__v1" });
		expect(Number(old.metadata[RETIRED_AT_METADATA_KEY])).toBeGreaterThan(0);
	});

	it("replaces a holder tagged with another catalog version even when its amounts match, and converges", async () => {
		// A new version that changed only the seat price leaves the meter's amounts as they were; the
		// console sells the pair only when both carry the version on sale now, so the meter is re-issued too.
		const acct = emptyAccount();
		await run(acct, ["--apply"]);
		const meter = acct.prices.find((p) => p.lookup_key === "alethia_runner_minutes_pro");
		const seat = acct.prices.find((p) => p.lookup_key === "alethia_pro_monthly");
		if (!meter || !seat) throw new Error("no pro prices");
		const current = meter.metadata[PRICE_CATALOG_VERSION_METADATA_KEY];
		meter.metadata[PRICE_CATALOG_VERSION_METADATA_KEY] = "0";
		lines = [];
		expect(await run(acct, ["--plan"])).toBe(0);
		expect(lines.join("\n")).toContain(`± price alethia_runner_minutes_pro: replace ${meter.id} (catalog version "0" → "${current}")`);
		expect(lines.join("\n")).not.toContain("± price alethia_pro_monthly");

		expect(await run(acct, ["--apply"])).toBe(0);
		const reissued = acct.prices.find((p) => p.lookup_key === "alethia_runner_minutes_pro");
		expect(reissued?.id).not.toBe(meter.id);
		expect(reissued?.metadata[PRICE_CATALOG_VERSION_METADATA_KEY]).toBe(current);
		expect(acct.prices.find((p) => p.lookup_key === "alethia_pro_monthly")?.id).toBe(seat.id);
		// A re-run finds nothing more to do: the pair is one version.
		const plan = computePlan(await readState(fakeClient(acct), undefined));
		expect(plan.actions.filter((a) => a.kind === "price.create")).toEqual([]);
	});

	it("replaces a price that drifted from the catalog amount (no discounts survive)", async () => {
		const acct = emptyAccount();
		await run(acct, ["--apply"]);
		const old = acct.prices.find((p) => p.lookup_key === "alethia_ai_plus_monthly");
		if (!old) throw new Error("no ai plus price");
		old.unit_amount = 1;
		lines = [];
		await run(acct, ["--apply"]);
		expect(acct.prices.find((p) => p.lookup_key === "alethia_ai_plus_monthly")?.unit_amount).toBe(
			aiPlanUnitAmountCents("ai_plus"),
		);
	});

	it("keeps a replaced price that a live subscription bills on ACTIVE, under its versioned key, and archives it in a later live run once unused", async () => {
		const acct = emptyAccount();
		await runLive(acct, ["--apply"]);
		const old = acct.prices.find((p) => p.lookup_key === "alethia_pro_monthly");
		if (!old) throw new Error("no pro price");
		acct.subscriptions.push({ id: "sub_live", status: "active", prices: [old.id] });
		old.unit_amount = 1;
		lines = [];
		expect(await runLive(acct, ["--plan"])).toBe(0);
		expect(lines.join("\n")).toContain("the old one takes alethia_pro_monthly__v1, is stamped retired and stays active");

		lines = [];
		expect(await runLive(acct, ["--apply"])).toBe(0);
		const current = acct.prices.find((p) => p.lookup_key === "alethia_pro_monthly");
		expect(current?.id).not.toBe(old.id);
		expect(old).toMatchObject({ active: true, lookup_key: "alethia_pro_monthly__v1" });
		expect(lines).toContain("✓ Converged: a second plan is empty.");

		// Past the grace, still in use: it stays active.
		retiredLongAgo(old);
		const kept = computePlan(await readState(fakeClient(acct), undefined, new Set(Object.values(FALLBACK_ENV))));
		expect(kept.actions).toEqual([]);
		expect(kept.ok).toContain(`price ${old.id} (retired pro) stays active: 1+ live subscription(s) bill on it`);

		// The subscription ends: the next live run archives the price and keeps its key.
		const sub = acct.subscriptions[0];
		if (!sub) throw new Error("no subscription");
		sub.status = "canceled";
		lines = [];
		expect(await runLive(acct, ["--plan"])).toBe(0);
		expect(lines.join("\n")).toContain(
			`- price ${old.id}: archive (retired past the grace period, no live subscription bills on it)`,
		);
		expect(lines.join("\n")).toContain("1 to archive");
		expect(await runLive(acct, ["--apply"])).toBe(0);
		expect(old).toMatchObject({ active: false, lookup_key: "alethia_pro_monthly__v1" });
	});

	describe("a retired, unused price is archived only when every condition holds", () => {
		/** A live account whose Pro price was replaced, the old one unused. */
		async function retiredUnused(): Promise<{ acct: FakeAccount; old: FakeAccount["prices"][number] }> {
			const acct = emptyAccount();
			await runLive(acct, ["--apply"]);
			const old = acct.prices.find((p) => p.lookup_key === "alethia_pro_monthly");
			if (!old) throw new Error("no pro price");
			old.unit_amount = 1;
			await runLive(acct, ["--apply"]);
			return { acct, old };
		}

		it("not within the grace period after the key moved", async () => {
			const { acct, old } = await retiredUnused();
			lines = [];
			await runLive(acct, ["--apply"]);
			expect(old.active).toBe(true);
			expect(lines.join("\n")).toContain("No changes.");
		});

		it("past the grace period: archived", async () => {
			const { acct, old } = await retiredUnused();
			retiredLongAgo(old);
			await runLive(acct, ["--apply"]);
			expect(old.active).toBe(false);
		});

		it("never in test mode: a subscription on a test clock is not listed, so its use is unknown", async () => {
			const acct = emptyAccount();
			await run(acct, ["--apply"]);
			const old = acct.prices.find((p) => p.lookup_key === "alethia_pro_monthly");
			if (!old) throw new Error("no pro price");
			old.unit_amount = 1;
			await run(acct, ["--apply"], { STRIPE_API_KEY: TEST_KEY, ...FALLBACK_ENV });
			retiredLongAgo(old);
			await run(acct, ["--apply"], { STRIPE_API_KEY: TEST_KEY, ...FALLBACK_ENV });
			expect(old.active).toBe(true);
			const plan = computePlan(await readState(fakeClient(acct), undefined, new Set(Object.values(FALLBACK_ENV))));
			expect(plan.ok.join("\n")).toContain("a test-mode price");
		});

		it("never without the fallback ids", async () => {
			const { acct, old } = await retiredUnused();
			retiredLongAgo(old);
			lines = [];
			await runLive(acct, ["--apply"], { STRIPE_API_KEY: LIVE_KEY });
			expect(old.active).toBe(true);
			expect(lines.join("\n")).toContain("STRIPE_PRICE_* not all set");
		});

		it("never the configured fallback price itself", async () => {
			const { acct, old } = await retiredUnused();
			retiredLongAgo(old);
			await runLive(acct, ["--apply"], { STRIPE_API_KEY: LIVE_KEY, ...FALLBACK_ENV, STRIPE_PRICE_PRO: old.id });
			expect(old.active).toBe(true);
		});

		it("an unstamped retired price is stamped first, and its grace runs from then", async () => {
			const { acct, old } = await retiredUnused();
			delete old.metadata[RETIRED_AT_METADATA_KEY];
			await runLive(acct, ["--apply"]);
			expect(old.active).toBe(true);
			expect(Number(old.metadata[RETIRED_AT_METADATA_KEY])).toBeGreaterThan(0);
		});
	});

	it("counts an incomplete_expired subscription as ended, and any other status as live", async () => {
		const acct = emptyAccount();
		await runLive(acct, ["--apply"]);
		const old = acct.prices.find((p) => p.lookup_key === "alethia_ai_max_monthly");
		if (!old) throw new Error("no ai max price");
		acct.subscriptions.push({ id: "sub_expired", status: "incomplete_expired", prices: [old.id] });
		old.unit_amount = 1;
		await runLive(acct, ["--apply"]);
		retiredLongAgo(old);
		await runLive(acct, ["--apply"]);
		expect(old).toMatchObject({ active: false, lookup_key: "alethia_ai_max_monthly__v1" });

		const acct2 = emptyAccount();
		await runLive(acct2, ["--apply"]);
		const old2 = acct2.prices.find((p) => p.lookup_key === "alethia_ai_max_monthly");
		if (!old2) throw new Error("no ai max price");
		acct2.subscriptions.push({ id: "sub_past_due", status: "past_due", prices: [old2.id] });
		old2.unit_amount = 1;
		await runLive(acct2, ["--apply"]);
		retiredLongAgo(old2);
		await runLive(acct2, ["--apply"]);
		expect(old2.active).toBe(true);
	});

	it("gives a versioned key to one price per catalog version: a second replacement in one version keeps no key", async () => {
		const acct = emptyAccount();
		await run(acct, ["--apply"]);
		const first = acct.prices.find((p) => p.lookup_key === "alethia_ai_plus_monthly");
		if (!first) throw new Error("no ai plus price");
		first.unit_amount = 1;
		await run(acct, ["--apply"]);
		const second = acct.prices.find((p) => p.lookup_key === "alethia_ai_plus_monthly");
		if (!second) throw new Error("no replacement");
		second.unit_amount = 2;
		lines = [];
		expect(await run(acct, ["--apply"])).toBe(0);
		expect(first.lookup_key).toBe("alethia_ai_plus_monthly__v1");
		expect(second).toMatchObject({ active: true, lookup_key: null });
		expect(acct.prices.find((p) => p.lookup_key === "alethia_ai_plus_monthly")?.unit_amount).toBe(
			aiPlanUnitAmountCents("ai_plus"),
		);
		expect(computePlan(await readState(fakeClient(acct), undefined)).actions).toEqual([]);
	});

	it("never re-keys a price whose key a person set, and never archives a hand-made price", async () => {
		const acct = emptyAccount();
		await run(acct, ["--apply"]);
		const current = acct.prices.find((p) => p.lookup_key === "alethia_pro_monthly");
		if (!current) throw new Error("no pro price");
		acct.prices.push({ ...current, id: "price_keyed_by_hand", lookup_key: "pro_special" });
		acct.prices.push({ ...current, id: "price_hand_tagged", lookup_key: null, nickname: "Acme custom" });
		lines = [];
		await run(acct, ["--apply"]);
		// Retired (stamped), never re-keyed, and not archived by this test-mode run.
		expect(acct.prices.find((p) => p.id === "price_keyed_by_hand")).toMatchObject({
			active: true,
			lookup_key: "pro_special",
		});
		expect(acct.prices.find((p) => p.id === "price_hand_tagged")).toMatchObject({ active: true, lookup_key: null });
	});

	it("writes the console's sell-now lookup keys", () => {
		expect(DESIRED_PRICES.map((d) => [d.productTag, d.lookupKey])).toEqual(
			Object.entries(SELL_NOW_LOOKUP_KEYS).map(([line, key]) => [line, key]),
		);
	});

	it("tags every price it creates with its line and catalog version", async () => {
		const acct = emptyAccount();
		expect(await run(acct, ["--apply"])).toBe(0);
		const byKey = new Map(acct.prices.map((p) => [p.lookup_key, p]));
		const tags: [string, string][] = [
			["alethia_pro_monthly", "pro"],
			["alethia_runner_minutes_pro", "runner_minutes"],
			["alethia_ai_plus_monthly", "ai_plus"],
			["alethia_ai_max_monthly", "ai_max"],
		];
		for (const [key, line] of tags) {
			expect(byKey.get(key)?.metadata).toMatchObject({ alethia_line: line, alethia_catalog_version: "1" });
		}
		// The meter's EUR fingerprint is still there beside the tag.
		expect(byKey.get("alethia_runner_minutes_pro")?.metadata.alethia_eur_tiers).toBe("500:0|inf:1.1");
	});

	it("backfills the tag onto untagged prices it created, current and archived, in place: no price is created or archived", async () => {
		const acct = emptyAccount();
		await run(acct, ["--apply"]);
		const current = acct.prices.find((p) => p.lookup_key === "alethia_pro_monthly");
		const ai = acct.prices.find((p) => p.lookup_key === "alethia_ai_plus_monthly");
		if (!current || !ai) throw new Error("no prices");
		// A price created before the tag existed, an earlier Pro price since replaced (ARCHIVED: Stripe lists it
		// only when asked for `active: false`, which the fake enforces), and a price missing only its version.
		current.metadata = {};
		ai.metadata = { alethia_line: "ai_plus" };
		acct.prices.push({ ...current, id: "price_old_pro", active: false, lookup_key: null, unit_amount: 1, metadata: {} });
		const priceCount = acct.prices.length;

		lines = [];
		expect(await run(acct, ["--plan"])).toBe(0);
		const out = lines.join("\n");
		expect(out).toContain(`~ price ${current.id}: metadata alethia_line (none) → pro, alethia_catalog_version (none) → 1`);
		expect(out).toContain("~ price price_old_pro (archived): metadata alethia_line (none) → pro");
		// It is retired, so it is also given the versioned key, which no price holds.
		expect(out).toContain("~ price price_old_pro (archived): lookup key (none) → alethia_pro_monthly__v1");
		expect(out).toContain(`~ price ${ai.id}: metadata alethia_catalog_version (none) → 1`);
		expect(out).toContain("0 to replace");

		lines = [];
		expect(await run(acct, ["--apply"])).toBe(0);
		expect(acct.prices.length).toBe(priceCount);
		expect(acct.writes.filter((w) => w.startsWith("prices.create"))).toHaveLength(4);
		expect(acct.prices.find((p) => p.id === "price_old_pro")).toMatchObject({
			active: false,
			lookup_key: "alethia_pro_monthly__v1",
			metadata: { alethia_line: "pro", alethia_catalog_version: "1" },
		});
		expect(ai.metadata).toEqual({ alethia_line: "ai_plus", alethia_catalog_version: "1" });
		expect(current.metadata).toMatchObject({ alethia_line: "pro", alethia_catalog_version: "1" });
		const plan = computePlan(await readState(fakeClient(acct), undefined));
		expect(plan.actions).toEqual([]);
	});

	it("tags a price held by an ARCHIVED catalog product too", async () => {
		const acct = emptyAccount();
		await run(acct, ["--apply"]);
		const pro = acct.products.find((p) => p.metadata.alethia === "pro");
		const current = acct.prices.find((p) => p.lookup_key === "alethia_pro_monthly");
		if (!pro || !current) throw new Error("no pro");
		acct.products.push({ ...pro, id: "prod_old_pro", active: false, metadata: { alethia: "pro" } });
		acct.prices.push({ ...current, id: "price_on_old_product", product: "prod_old_pro", active: false, lookup_key: null, metadata: {} });
		lines = [];
		expect(await run(acct, ["--apply"])).toBe(0);
		expect(acct.prices.find((p) => p.id === "price_on_old_product")?.metadata).toMatchObject({ alethia_line: "pro" });
	});

	it("never overwrites a different tag: it is a blocking error, and nothing is written", async () => {
		const acct = emptyAccount();
		await run(acct, ["--apply"]);
		const ai = acct.prices.find((p) => p.lookup_key === "alethia_ai_plus_monthly");
		if (!ai) throw new Error("no ai plus price");
		ai.metadata = { alethia_line: "pro", alethia_catalog_version: "7" };
		const writes = acct.writes.length;
		lines = [];
		expect(await run(acct, ["--apply"])).toBe(1);
		expect(acct.writes.length).toBe(writes);
		expect(ai.metadata).toEqual({ alethia_line: "pro", alethia_catalog_version: "7" });
		expect(lines.join("\n")).toContain(`price ${ai.id} on product ai_plus carries alethia_line="pro", not "ai_plus"`);
	});

	it("never tags a hand-made price on a catalog product (a custom Enterprise price): a person decides", async () => {
		const acct = emptyAccount();
		await run(acct, ["--apply"]);
		const current = acct.prices.find((p) => p.lookup_key === "alethia_pro_monthly");
		if (!current) throw new Error("no pro price");
		acct.prices.push({ ...current, id: "price_enterprise_custom", lookup_key: null, nickname: "Acme Enterprise", metadata: {} });
		lines = [];
		expect(await run(acct, ["--plan"])).toBe(1);
		expect(lines.join("\n")).toContain("price price_enterprise_custom on product pro has no alethia_line and was not created by this tool");
		const enterprise = acct.prices.find((p) => p.id === "price_enterprise_custom");
		if (!enterprise) throw new Error("no custom price");
		// Marked as not a catalog line, it is left alone and no longer blocks.
		enterprise.metadata = { alethia_line: "unmanaged" };
		lines = [];
		expect(await run(acct, ["--apply"])).toBe(0);
		expect(enterprise.metadata).toEqual({ alethia_line: "unmanaged" });
		expect(lines.join("\n")).toContain("price_enterprise_custom on product pro marked alethia_line=unmanaged; left alone");
	});

	it("names every price it creates after its product, which is how a later run knows it made it", () => {
		for (const d of DESIRED_PRICES) {
			const product = DESIRED_PRODUCTS.find((p) => p.tag === d.productTag);
			expect(d.nickname.startsWith(`${product?.name} — `)).toBe(true);
		}
	});

	it("updates a product's tax code in place", async () => {
		const acct = emptyAccount();
		await run(acct, ["--apply"]);
		const pro = acct.products[0];
		if (!pro) throw new Error("no product");
		pro.tax_code = "txcd_10000000";
		lines = [];
		await run(acct, ["--apply"]);
		expect(acct.writes.filter((w) => w === `products.update ${pro.id}`)).toHaveLength(1);
		expect(pro.tax_code).toBe(SAAS_TAX_CODE);
	});

	it("writes a new webhook signing secret to a 0600 file and never prints it", async () => {
		const acct = emptyAccount();
		expect(await run(acct, ["--apply", `--webhook-url=${URL}`])).toBe(0);
		const out = lines.join("\n");
		expect(out).not.toContain(FAKE_WEBHOOK_SECRET);
		expect(out).not.toContain("whsec_");
		const path = join(dir, "secrets", "webhook-secret.test.acct_test123");
		expect(out).toContain(`Webhook signing secret written to ${path} (0600)`);
		expect(readFileSync(path, "utf8")).toBe(`${FAKE_WEBHOOK_SECRET}\n`);
		expect(statSync(path).mode & 0o777).toBe(0o600);
		expect(acct.webhooks[0]?.enabled_events).toEqual(WEBHOOK_EVENTS);
	});

	it("sets an existing endpoint's events to exactly the handler's, dropping strays", async () => {
		const acct = emptyAccount();
		acct.webhooks.push({
			id: "we_old",
			url: URL,
			status: "disabled",
			enabled_events: ["payment_intent.succeeded", "invoice.payment_failed"],
			secret: "whsec_existing",
		});
		await run(acct, ["--plan", `--webhook-url=${URL}`]);
		expect(lines.join("\n")).toMatch(/~ webhook we_old: .*-payment_intent\.succeeded; status disabled → enabled/);
		lines = [];
		expect(await run(acct, ["--apply", `--webhook-url=${URL}`])).toBe(0);
		expect([...(acct.webhooks[0]?.enabled_events ?? [])].sort()).toEqual([...WEBHOOK_EVENTS].sort());
		expect(acct.webhooks[0]?.status).toBe("enabled");
		expect(lines.join("\n")).not.toContain("whsec_");
	});

	it("sets the portal headline back when it was edited in the dashboard", async () => {
		const acct = emptyAccount();
		await run(acct, ["--apply"]);
		const portal = acct.portals[0];
		if (!portal) throw new Error("no portal");
		portal.business_profile.headline = "Manage billing";
		lines = [];
		expect(await run(acct, ["--apply"])).toBe(0);
		expect(portal.business_profile.headline).toBe(DESIRED_PORTAL.headline);
		expect(lines.join("\n")).toContain(`~ portal bpc_default: headline "Manage billing" → "${DESIRED_PORTAL.headline}"`);
	});

	it("leaves exactly card, Apple Pay, Google Pay and Link on, in the default configuration only", async () => {
		const acct = emptyAccount();
		expect(await run(acct, ["--apply"])).toBe(0);
		const pmc = acct.pmcs.find((c) => c.is_default);
		if (!pmc) throw new Error("no default pmc");
		const on = ALL_PAYMENT_METHODS.filter((m) => pmc[m]?.display_preference.preference === "on");
		expect(on).toEqual([...DESIRED_PAYMENT_METHODS].sort());
		// Every method the account offers has an explicit preference: none is left at Stripe's default.
		const offered = ALL_PAYMENT_METHODS.filter((m) => pmc[m] !== undefined);
		expect(offered.filter((m) => pmc[m]?.display_preference.preference === "none")).toEqual([]);
		expect(pmc.klarna?.display_preference.preference).toBe("off");
		// The non-default configuration is not touched.
		expect(acct.pmcs.find((c) => !c.is_default)?.sepa_debit?.display_preference.preference).toBe("on");
		expect(acct.writes.filter((w) => w.startsWith("payment_methods.update"))).toEqual([
			"payment_methods.update pmc_default",
		]);
	});

	it("turns a method switched on in the dashboard back off, and sends only what drifted", async () => {
		const acct = emptyAccount();
		await run(acct, ["--apply"]);
		const pmc = acct.pmcs.find((c) => c.is_default);
		if (!pmc) throw new Error("no default pmc");
		pmc.ideal = pmSetting("on");
		pmc.card = pmSetting("none", true);
		lines = [];
		expect(await run(acct, ["--plan"])).toBe(0);
		expect(lines.join("\n")).toContain("~ payment methods pmc_default: on card; off ideal");
		expect(await run(acct, ["--apply"])).toBe(0);
		expect(pmc.ideal?.display_preference.preference).toBe("off");
		expect(pmc.card?.display_preference.preference).toBe("on");
		expect(lines).toContain("✓ Converged: a second plan is empty.");
	});

	it("refuses to apply when two endpoints share the URL", async () => {
		const acct = emptyAccount();
		for (const id of ["we_a", "we_b"]) {
			acct.webhooks.push({ id, url: URL, status: "enabled", enabled_events: [...WEBHOOK_EVENTS], secret: "x" });
		}
		expect(await run(acct, ["--apply", `--webhook-url=${URL}`])).toBe(1);
		expect(acct.writes).toEqual([]);
	});
});

describe("Stripe Tax: registration, account tax ID, status", () => {
	it("derives the seller VAT ID from the ЕИК, and refuses a LEGAL_ENTITY VAT number that disagrees", () => {
		expect(SELLER_VAT_ID).toBe("BG208913663");
		expect(sellerVatId({ registrationNumber: "208913663", vatNumber: "BG208913663" })).toBe("BG208913663");
		expect(() => sellerVatId({ registrationNumber: "208913663", vatNumber: "BG999999999" })).toThrow(/ЕИК/);
	});

	it("--apply turns Stripe Tax on: head office, a BG small-seller registration, the account tax ID", async () => {
		const acct = emptyAccount();
		expect(await run(acct, ["--apply"])).toBe(0);
		expect(acct.tax.status).toBe("active");
		expect(acct.tax.defaults.tax_behavior).toBe(DEFAULT_TAX_BEHAVIOR);
		expect(acct.registrations).toEqual([
			{
				id: expect.stringMatching(/^taxreg_/),
				country: "BG",
				status: "active",
				country_options: { bg: { type: "standard", standard: { place_of_supply_scheme: "small_seller" } } },
			},
		]);
		expect(acct.taxIds.map((t) => [t.type, t.value])).toEqual([["eu_vat", "BG208913663"]]);
		// Making it the invoice default is the dashboard's: reported, not blocking, and nothing wrote it.
		expect(lines).toContain("✓ Converged: a second plan is empty.");
		expect(lines.join("\n")).toContain("✋ Still to do by hand: BG208913663 is not a default tax ID on invoices");
		expect(acct.account.settings?.invoices?.default_account_tax_ids).toBeNull();
	});

	it("is idempotent across the tax objects, and the by-hand step clears once done", async () => {
		const acct = emptyAccount();
		await run(acct, ["--apply"]);
		const taxId = acct.taxIds[0];
		if (!taxId) throw new Error("no tax id");
		setInvoiceDefaultTaxIds(acct, [taxId.id]);
		const writes = acct.writes.length;
		lines = [];
		expect(await run(acct, ["--apply"])).toBe(0);
		expect(acct.writes.length).toBe(writes);
		const plan = computePlan(await readState(fakeClient(acct), undefined));
		expect(plan.actions).toEqual([]);
		expect(plan.errors).toEqual([]);
		expect(plan.manual).toEqual([]);
		expect(plan.ok).toContain(`invoices carry BG208913663 by default (${taxId.id})`);
	});

	it("keeps an existing small-seller registration and an existing tax ID rather than creating more", async () => {
		const acct = emptyAccount();
		acct.registrations.push({
			id: "taxreg_kept",
			country: "BG",
			status: "active",
			country_options: { bg: { type: "standard", standard: { place_of_supply_scheme: "small_seller" } } },
		});
		acct.taxIds.push({ id: "txi_kept", type: "eu_vat", value: "BG208913663" });
		expect(await run(acct, ["--apply"])).toBe(0);
		expect(acct.registrations.map((r) => r.id)).toEqual(["taxreg_kept"]);
		expect(acct.taxIds.map((t) => t.id)).toEqual(["txi_kept"]);
		expect(acct.writes.some((w) => w.startsWith("tax.registrations.create") || w.startsWith("taxIds.create"))).toBe(
			false,
		);
	});

	it("blocks on a BG registration of another scheme: a tax decision, never replaced by the tool", async () => {
		const acct = emptyAccount();
		acct.registrations.push({
			id: "taxreg_std",
			country: "BG",
			status: "active",
			country_options: { bg: { type: "standard", standard: { place_of_supply_scheme: "standard" } } },
		});
		expect(await run(acct, ["--apply"])).toBe(1);
		expect(acct.writes).toEqual([]);
		const out = lines.join("\n");
		expect(out).toContain("taxreg_std (BG standard, standard, active)");
		expect(out).toContain(`want exactly one BG standard, ${DESIRED_TAX_REGISTRATION.placeOfSupplyScheme}`);
	});

	it("blocks on two live BG registrations even when one matches", async () => {
		const acct = emptyAccount();
		for (const id of ["taxreg_a", "taxreg_b"]) {
			acct.registrations.push({
				id,
				country: "BG",
				status: id === "taxreg_a" ? "active" : "scheduled",
				country_options: { bg: { type: "standard", standard: { place_of_supply_scheme: "small_seller" } } },
			});
		}
		expect(await run(acct, ["--plan"])).toBe(1);
		expect(lines.join("\n")).toMatch(/tax registrations in BG are taxreg_a .*, taxreg_b /);
	});

	it("ignores an expired registration, and plans a new one", async () => {
		const acct = emptyAccount();
		acct.registrations.push({
			id: "taxreg_old",
			country: "BG",
			status: "expired",
			country_options: { bg: { type: "standard", standard: { place_of_supply_scheme: "standard" } } },
		});
		expect(await run(acct, ["--plan"])).toBe(0);
		expect(lines.join("\n")).toContain("+ tax registration BG standard, small_seller");
	});

	it("blocks when the settings match but Stripe Tax is still not active, naming what Stripe misses", async () => {
		const acct = emptyAccount();
		await run(acct, ["--apply"]);
		acct.tax.status = "pending";
		acct.tax.status_details = { pending: { missing_fields: ["head_office.address.postal_code"] } };
		lines = [];
		expect(await run(acct, ["--plan"])).toBe(1);
		expect(lines.join("\n")).toContain("Stripe Tax is pending, not active (missing: head_office.address.postal_code)");
	});

	it("reports an unreadable invoice-defaults setting as a by-hand check, not as done", async () => {
		const acct = emptyAccount();
		await run(acct, ["--apply"]);
		if (acct.account.settings) delete acct.account.settings.invoices;
		const plan = computePlan(await readState(fakeClient(acct), undefined));
		expect(plan.manual).toEqual([expect.stringContaining("could not be read from the account")]);
	});

	it("replaces a price whose EUR option is still inclusive (the catalog before the 2026-12-01 ruling)", async () => {
		const acct = emptyAccount();
		await run(acct, ["--apply"]);
		const old = acct.prices.find((p) => p.lookup_key === "alethia_ai_max_monthly");
		const eur = old?.currency_options?.eur;
		if (!old || !eur) throw new Error("no ai max EUR option");
		eur.tax_behavior = "inclusive";
		lines = [];
		expect(await run(acct, ["--plan"])).toBe(0);
		expect(lines.join("\n")).toContain(
			`± price alethia_ai_max_monthly: replace ${old.id} (EUR tax_behavior "inclusive" → exclusive)`,
		);
	});
});

describe("payment method keys", () => {
	it("are the pinned SDK's method fields, and include every desired method", () => {
		expect(ALL_PAYMENT_METHODS.length).toBeGreaterThan(50);
		for (const m of DESIRED_PAYMENT_METHODS) expect(ALL_PAYMENT_METHODS).toContain(m);
		expect(ALL_PAYMENT_METHODS).not.toContain("id");
		expect(ALL_PAYMENT_METHODS).not.toContain("is_default");
	});

	it("update params carry only the methods that drifted, as display preferences", () => {
		expect(
			paymentMethodUpdateParams([
				{ method: "card", preference: "on" },
				{ method: "sepa_debit", preference: "off" },
			]),
		).toEqual({
			card: { display_preference: { preference: "on" } },
			sepa_debit: { display_preference: { preference: "off" } },
		});
	});
});

describe("customer invoice footer", () => {
	it("reads as a payment receipt, not a tax invoice", () => {
		expect(STRIPE_INVOICE_FOOTER).toBe(
			"This is a payment receipt, not a tax invoice. Your фактура is issued by Alethia Labs and is available in your billing settings.",
		);
	});

	it("is set on every Stripe customer the console creates", () => {
		// Every .ts/.tsx under app/ and lib/, not a hand-picked file list: a new creation site is caught.
		const root = join(__dirname, "../..");
		const files = ["app", "lib"].flatMap((dir) =>
			readdirSync(join(root, dir), { recursive: true, encoding: "utf8" })
				.filter((f) => /\.tsx?$/.test(f))
				.map((f) => join(root, dir, f)),
		);
		let calls = 0;
		for (const file of files) {
			const src = readFileSync(file, "utf8");
			for (const m of src.matchAll(/customers\.create\(\{/g)) {
				calls++;
				const body = src.slice(m.index, src.indexOf("});", m.index));
				expect(body).toContain("invoice_settings: { footer: STRIPE_INVOICE_FOOTER }");
			}
		}
		expect(calls).toBe(2);
	});
});

describe("WEBHOOK_EVENTS", () => {
	it("is exactly the set of events lib/billing/webhook-handler.ts handles", () => {
		const src = readFileSync(join(__dirname, "../../lib/billing/webhook-handler.ts"), "utf8");
		const handled = [...src.matchAll(/case "([a-z_.]+)":/g)].map((m) => m[1]);
		expect(handled.length).toBeGreaterThan(0);
		expect([...new Set(handled)].sort()).toEqual([...WEBHOOK_EVENTS].sort());
	});
});
