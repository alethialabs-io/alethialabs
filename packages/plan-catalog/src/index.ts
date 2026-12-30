// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The single source of truth for plans — name, price (label + numeric unit), tagline,
// the short highlights for compact cards, and the grouped "What's included" breakdown
// for the rich plan chooser. Shared by the console billing UI and the marketing pricing
// page so the copy never drifts. `priceLabel` + `priceMonthly` drive display and
// in-app math (e.g. seats × unit); the authoritative CHARGE amount still lives in Stripe
// (STRIPE_PRICE_*). Keep the label and the number in step (they sit in the same entry).
//
// `PlanId` is declared here (not imported from the console DB enum) so the package has no
// app dependencies. It is kept structurally identical to the `billing_plan` pgEnum
// (lib/db/schema/enums.ts) — the console's `BillingPlan` type is assignable to it.
//
// The one package dependency is @repo/cloud-catalog, itself dependency-free: the Hobby plan
// names the clouds the product offers from it, so a cloud hidden in packages/core/catalog
// drops out of the plan copy without an edit here.

import { cloudListLabel } from "@repo/cloud-catalog";
import { AI_PLAN_TEXT_BG, PLAN_TEXT_BG } from "./bg";
import { currentAiCatalogVersion, currentPlanCatalogVersion } from "./versions";

export * from "./features";
export * from "./versions";

/** The billing plan tiers, matching the `billing_plan` pgEnum in the console schema. */
export type CatalogPlanId = "community" | "pro" | "enterprise";

/**
 * A plan id as a caller names one. The same as {@link CatalogPlanId}; the deprecated `team` alias it
 * admitted for one release after #7989 was removed by #8323.
 */
export type PlanId = CatalogPlanId;

/**
 * Every currency we present + charge in. USD is the default; EU customers are billed in EUR.
 *
 * THE ARRAY IS THE ONLY LITERAL and {@link SupportedCurrency} is derived from it, for the reason
 * `packages/format/src/minor-units.ts` gives about its own list: a union and an array that are
 * typed out separately are two transcriptions of one fact, and the one nobody iterates goes stale
 * silently. Consumers that need to walk the currencies — `liveAmounts` in the console's
 * `lib/billing/pricing.ts`, and the divisor test that guards `formatPriceLabel` below — read this,
 * so widening the product to a third currency is one edit and reds everything that must be
 * revisited.
 */
export const SUPPORTED_CURRENCIES = ["usd", "eur"] as const;

/** The currencies the product sells in. Derived — see {@link SUPPORTED_CURRENCIES}. */
export type SupportedCurrency = (typeof SUPPORTED_CURRENCIES)[number];

/** Narrows an external currency code to the currencies the product currently sells. */
export function asSupportedCurrency(code: string): SupportedCurrency | null {
	return SUPPORTED_CURRENCIES.find((c) => c === code) ?? null;
}

/**
 * An amount per currency, in MINOR units — `{ usd: 2000, eur: 1800 }` is $20 / €18.
 *
 * This replaces the `priceMonthlyUsd` / `priceMonthlyEur` field PAIR that #4176 catalogued
 * (part b). Two named fields are a currency written into a TYPE, which is how a field called
 * `unitAmountUsd` ended up holding euros one layer up; a key IS the currency, so a consumer that
 * reads `amounts[currency]` cannot read the wrong one, and adding a third currency adds a key
 * rather than a field, a branch and a fallback.
 *
 * MINOR UNITS, matching `Money.minor` in `@repo/format` and Stripe's `unit_amount`. The catalog
 * held MAJOR units (20, 18) until part (b), and every consumer multiplied them back up by a
 * hardcoded 100 — `planUnitAmountCents`, `useLivePlanPrice`, the checkout form and the marketing
 * fallback label all carried their own copy of that `* 100`. They are gone; the number the
 * catalog states is the number Stripe is given.
 *
 * `Partial`, because Enterprise has no numeric price at all ("Let's talk") and a missing key is
 * how it says so. An entry that quotes USD and not EUR is legal and means exactly that.
 */
export type PriceByCurrency = Partial<Record<SupportedCurrency, number>>;

/** A titled group of features for the "What's included" slice. */
export interface PlanFeatureGroup {
	label: string;
	items: string[];
}

/** A checkout "What's included" line — a bold title + a sub-label detail. */
export interface CheckoutFeature {
	title: string;
	/**
	 * The sub-label as written, in USD where it states an amount. A surface that knows the buyer's
	 * currency reads the line through {@link checkoutFeaturesIn} instead, which restates the amount.
	 */
	detail: string;
	/**
	 * Set on the extra-minutes line: the text that follows the per-minute overage rate
	 * ({@link RUNNER_MINUTE_OVERAGE_PER_1000}), e.g. " per minute beyond the included minutes".
	 * {@link checkoutFeaturesIn} writes the rate in the buyer's currency in front of it, so a EUR buyer
	 * reads "€0.011 per minute …", not the USD figure.
	 */
	overageRateSuffix?: string;
}

export interface PlanCatalogEntry {
	/** The plan's catalog id. */
	id: CatalogPlanId;
	name: string;
	/** Display price (the authoritative amount is the Stripe price). */
	priceLabel: string;
	/** Per-period unit for in-app math, in MINOR units per currency — per **seat** when
	 *  `perSeat`, flat otherwise. Absent = custom / "Let's talk" (Enterprise). Keep in step
	 *  with `priceLabel`; the EUR figure is tuned independently of the USD one. */
	priceMonthly?: PriceByCurrency;
	/** Whether `priceMonthly` is multiplied by the seat count (per-seat billing). */
	perSeat?: boolean;
	tagline: string;
	/** Paid tier (has a Stripe price) vs the free community baseline. */
	paid: boolean;
	/** Highlight as the recommended tier. */
	popular?: boolean;
	/** The tier this one builds on — drives the "Everything in {name}, plus:" rollup. */
	inheritsFrom?: CatalogPlanId;
	/** Short punchy list for compact cards (PlanPicker). */
	highlights: string[];
	/** Grouped feature breakdown for the rich chooser ("What's included"). */
	included: PlanFeatureGroup[];
	/** Title+detail list for the checkout "What's included" rail (purchase flow). */
	checkoutFeatures?: CheckoutFeature[];
}

/**
 * The list price of a catalog version. The amounts are written once, in the version (./versions.ts);
 * the display entries below read the version on sale now, so the advertised number and the version a
 * buyer is sold on cannot differ. Throws for a version with no list price, which no entry that calls
 * this has.
 */
function listPrice(version: { readonly line: string; readonly price: PriceByCurrency | null }): PriceByCurrency {
	if (version.price === null) throw new Error(`Catalog line "${version.line}" has no list price.`);
	return version.price;
}

export const PLAN_CATALOG: PlanCatalogEntry[] = [
	{
		id: "community",
		name: "Hobby",
		priceLabel: "Free",
		priceMonthly: listPrice(currentPlanCatalogVersion("community")),
		tagline: "Your own Projects — just you.",
		paid: false,
		highlights: [
			"Unlimited personal Projects",
			"Multi-cloud provisioning",
			"Community RBAC",
		],
		included: [
			{
				label: "Platform",
				items: [
					"Unlimited personal Projects",
					`Multi-cloud provisioning (${cloudListLabel()})`,
					"Pluggable integrations catalog",
					"GitOps app delivery",
				],
			},
			{
				label: "Access",
				items: ["Built-in roles", "Single-tenant — just you"],
			},
		],
	},
	{
		id: "pro",
		name: "Pro",
		priceLabel: "$20 / seat / mo",
		priceMonthly: listPrice(currentPlanCatalogVersion("pro")),
		perSeat: true,
		tagline: "Collaborate in a shared organization.",
		paid: true,
		popular: true,
		inheritsFrom: "community",
		highlights: [
			"Organizations & teams",
			"Invite teammates",
			"Shared Projects",
			"Role-based access",
		],
		checkoutFeatures: [
			{
				title: "Organizations & teams",
				detail: "Invite teammates with role-based access",
			},
			{
				title: "Shared Projects",
				detail: "Collaborate on infrastructure across the team",
			},
			{
				title: "Included runner-minutes",
				detail: "500 managed build-minutes / month",
			},
			{
				// No usage credit (founder ruling 2026-12-29): the plan includes minutes, and an extra
				// minute has a price. The rate is the meter price's (RUNNER_MINUTE_OVERAGE_PER_1000).
				title: "Extra runner-minutes",
				detail: "$0.012 per minute beyond the included minutes",
				overageRateSuffix: " per minute beyond the included minutes",
			},
			{
				title: "Priority provisioning",
				detail: "Higher concurrency and queue priority",
			},
		],
		included: [
			{
				label: "Collaboration",
				items: [
					"Organizations & teams",
					"Invite unlimited teammates",
					"Shared Projects",
					"Per-team resource grants",
				],
			},
			{
				label: "Access",
				items: [
					"Built-in roles (owner / admin / operator / viewer)",
					"Member management",
				],
			},
		],
	},
	{
		id: "enterprise",
		name: "Enterprise",
		priceLabel: "Let's talk",
		tagline: "Governance, security & scale for the whole org.",
		paid: true,
		inheritsFrom: "pro",
		highlights: [
			"Everything in Pro",
			"Custom roles (granular RBAC)",
			"SSO / SAML",
			"Audit log export",
			"SLA + dedicated support",
		],
		included: [
			{
				label: "Governance",
				items: ["Custom roles (granular RBAC)", "Fine-grained access policies"],
			},
			{
				label: "Identity",
				items: [
					"SSO / SAML",
					"IdP group → role mapping",
					"SCIM provisioning (coming soon)",
				],
			},
			{
				label: "Compliance",
				items: [
					"Audit log + export",
					"Activity history",
					"Compliance package (SOC2-aligned)",
				],
			},
			{
				label: "Security & compliance",
				items: ["Zero-key attestation"],
			},
			{
				label: "Support",
				items: [
					"Priority support",
					"SLA + dedicated support",
					"Self-managed license option",
				],
			},
		],
	},
];

/** The paid tiers, in upgrade order (the create-org chooser + upgrade UI). */
export const PAID_PLANS = PLAN_CATALOG.filter((p) => p.paid);

/** Catalog metadata for a plan (falls back to community — the first entry). */
export function planMeta(plan: PlanId): PlanCatalogEntry {
	const found = PLAN_CATALOG.find((p) => p.id === plan);
	if (found) return found;
	const [community] = PLAN_CATALOG;
	if (!community) throw new Error("PLAN_CATALOG is empty");
	return community;
}

/**
 * The plan's per-unit charge in the smallest currency unit (cents) — what Stripe's
 * `unit_amount` expects — for the given currency (default USD). Derived from the catalog
 * SSOT (`priceMonthly`) so the created Stripe price can never drift from the advertised one.
 * Throws for custom/free plans with no numeric price (Enterprise).
 *
 * A LOOKUP AND NO ARITHMETIC since #4176 part (b): `priceMonthly` holds minor units, so this
 * reads the number rather than deriving it. The `Math.round(amount * 100)` it used to carry was
 * the first of four copies of that conversion, and the one that fed Stripe.
 */
export function planUnitAmountCents(
	plan: PlanId,
	currency: SupportedCurrency = "usd",
): number {
	const amount = planMeta(plan).priceMonthly?.[currency];
	if (amount == null) {
		throw new Error(`Plan "${plan}" has no ${currency.toUpperCase()} price.`);
	}
	return amount;
}


// ── Runner-minute overage ──

/**
 * The managed-runner overage rate beyond a plan's included minutes, in MINOR units per 1000
 * minutes: $0.012 / €0.011 per minute. Per 1000 because a per-minute rate is a fraction of a cent
 * and `PriceByCurrency` holds whole minor units. The Stripe meter price (`scripts/stripe-setup.ts`)
 * quotes the same two numbers, and the Paddle overage charge (console `lib/billing/paddle/overage.ts`)
 * is priced from here. The rate is the Pro version on sale now (./versions.ts).
 */
export const RUNNER_MINUTE_OVERAGE_PER_1000: Readonly<Required<PriceByCurrency>> = proOverageRate();

/** The overage rate of the Pro version on sale now. Throws if that version sells no overage. */
function proOverageRate(): Readonly<Required<PriceByCurrency>> {
	const rate = currentPlanCatalogVersion("pro").overagePer1000;
	if (rate === null) throw new Error("The current Pro catalog version sells no runner-minute overage.");
	return rate;
}

/**
 * What `minutes` of overage cost in `currency`, in whole minor units. Rounded DOWN: a fraction of
 * a cent is never charged.
 */
export function runnerOverageAmountMinor(minutes: number, currency: SupportedCurrency): number {
	if (!(minutes > 0)) return 0;
	return Math.floor((minutes * RUNNER_MINUTE_OVERAGE_PER_1000[currency]) / 1000);
}

// ── Currency resolution (shared by the console billing flow + the marketing pricing page) ──

/**
 * The country codes billed in EUR (ISO 3166-1 alpha-2): the EU's 27 member states, the three other EEA
 * states, and the four microstates that use the euro under an agreement with the EU (founder rulings
 * 2026-12-29). This is a CURRENCY list only — whether a buyer is in the EU for VAT is
 * `EU_MEMBER_STATES` in @repo/legal/commerce, and that list is not this one.
 */
export const EUR_BILLING_COUNTRIES: ReadonlySet<string> = new Set([
	// EU
	"AT", "BE", "BG", "HR", "CY", "CZ", "DK", "EE", "FI", "FR", "DE", "GR", "HU",
	"IE", "IT", "LV", "LT", "LU", "MT", "NL", "PL", "PT", "RO", "SK", "SI", "ES", "SE",
	// The rest of the EEA
	"IS", "LI", "NO",
	// Andorra, Monaco, San Marino, Vatican City: outside the EU, on the euro
	"AD", "MC", "SM", "VA",
]);

/** The billing currency for a country code — EUR for `EUR_BILLING_COUNTRIES`, USD otherwise. */
export function resolveCurrency(country?: string | null): SupportedCurrency {
	const cc = country?.trim().toUpperCase();
	return cc && EUR_BILLING_COUNTRIES.has(cc) ? "eur" : "usd";
}

// ── Standalone AI product catalog ──────────────────────────────────────────────────
// AI is a SEPARATE metered product from the org plan (Hobby/Pro/Enterprise): everyone
// gets a usable free allowance (AI Free), and AI Plus / AI Max are their own subscription
// that raises the session/weekly limits + deepens what Elench can do. Display copy only —
// each tier's credits, switches and price are its catalog version (./versions.ts), which the
// console's `AI_TIERS` (lib/billing/ai-plan.ts) reads, and the charge amount is the Stripe price.
// Kept structurally identical to the console's `AiTier` union so it stays a zero-dependency package.
//
// Copy rule: NO model names (Sonnet/Opus/executor) — tiers are described by what Elench
// does for the user, never by which model serves it (guarded by the package tests).
//
// Prices (USD + EUR, in ./versions.ts) are the FINAL maintainer-approved customer amounts (AI Plus
// $20/€18, AI Max $100/€90). They drive display + Stripe provisioning; the cost-of-serve
// (lib/billing/model-costs.ts) remains the authoritative per-model cost basis.

/** The standalone AI tiers, matching the console's `AiTier` union (lib/billing/ai-plan.ts). */
export type AiPlanId = "ai_free" | "ai_plus" | "ai_max";

/** Display copy for one AI tier — never raw credit numbers (proportions/tier only). */
export interface AiPlanCatalogEntry {
	id: AiPlanId;
	name: string;
	/** Display price (the authoritative amount is the Stripe AI price). `undefined` = free. */
	priceLabel: string;
	/** Monthly amount in MINOR units per currency (the Stripe-provisioning SSOT). `0` = free. */
	priceMonthly?: PriceByCurrency;
	tagline: string;
	/** Whether this tier is a paid AI subscription (has a Stripe price). */
	paid: boolean;
	/** What this tier's Elench does for you, in one line (no model names). */
	advisor: string;
	/** Short punchy highlights for the AI upgrade UI. */
	highlights: string[];
	/** The tier the upgrade UI should visually recommend (at most one). */
	recommended?: boolean;
}

export const AI_PLAN_CATALOG: AiPlanCatalogEntry[] = [
	{
		id: "ai_free",
		name: "AI Free",
		priceLabel: "Free",
		priceMonthly: currentAiCatalogVersion("ai_free").price,
		tagline: "Included with every workspace.",
		paid: false,
		advisor: "Everyday help from Elench",
		highlights: [
			"Session + weekly AI allowance",
			"Repo scans, agent & Ask AI",
			"Upgrade any time for higher limits",
		],
	},
	{
		id: "ai_plus",
		name: "AI Plus",
		priceLabel: "$20 / mo",
		priceMonthly: currentAiCatalogVersion("ai_plus").price,
		tagline: "For teams that work with Elench every day.",
		paid: true,
		advisor: "Deeper planning and review",
		recommended: true,
		highlights: [
			"Much higher session and weekly limits",
			"Deeper planning and review on every request",
			"Top-up credit packs when you need more",
		],
	},
	{
		id: "ai_max",
		name: "AI Max",
		priceLabel: "$100 / mo",
		priceMonthly: currentAiCatalogVersion("ai_max").price,
		tagline: "Our most capable Elench, with the most room to work.",
		paid: true,
		advisor: "Deep reasoning on demand",
		highlights: [
			"5× the limits of AI Plus",
			"Deep reasoning on demand for the hardest changes",
			"Top-up credit packs when you need more",
		],
	},
];

/** The paid AI tiers, in upgrade order (the AI upgrade UI). */
export const PAID_AI_PLANS = AI_PLAN_CATALOG.filter((p) => p.paid);

/** Catalog copy for an AI tier (falls back to AI Free — the first entry). */
export function aiPlanMeta(tier: AiPlanId): AiPlanCatalogEntry {
	const found = AI_PLAN_CATALOG.find((p) => p.id === tier);
	if (found) return found;
	const [free] = AI_PLAN_CATALOG;
	if (!free) throw new Error("AI_PLAN_CATALOG is empty");
	return free;
}

// ── Display language ────────────────────────────────────────────────────────────────────────
// The catalog is written in English. The Bulgarian interface (the pricing page and the console, for
// buyers in Bulgaria) reads the same entries through these two functions, which swap the WORDS and
// keep every id, price and number — see ./bg.ts.

/** The languages the catalog's display text is written in. */
export type CatalogLocale = "en" | "bg";

/**
 * A plan entry with its display text in `locale`. English returns the entry itself; Bulgarian
 * returns a copy whose tagline, price label, highlights, feature groups and checkout lines are
 * Bulgarian, and whose name, prices and flags are the entry's own.
 */
export function localizePlan(entry: PlanCatalogEntry, locale: CatalogLocale): PlanCatalogEntry {
	if (locale === "en") return entry;
	const text = PLAN_TEXT_BG[entry.id];
	return {
		...entry,
		tagline: text.tagline,
		priceLabel: text.priceLabel,
		highlights: [...text.highlights],
		included: text.included.map((group) => ({ label: group.label, items: [...group.items] })),
		...(entry.checkoutFeatures && text.checkoutFeatures
			? { checkoutFeatures: text.checkoutFeatures.map((feature) => ({ ...feature })) }
			: {}),
	};
}

/** An AI tier with its display text in `locale` — the same rule as {@link localizePlan}. */
export function localizeAiPlan(entry: AiPlanCatalogEntry, locale: CatalogLocale): AiPlanCatalogEntry {
	if (locale === "en") return entry;
	const text = AI_PLAN_TEXT_BG[entry.id];
	return {
		...entry,
		tagline: text.tagline,
		priceLabel: text.priceLabel,
		advisor: text.advisor,
		highlights: [...text.highlights],
	};
}

/**
 * The AI tier's per-month charge in the smallest currency unit (cents) for the given
 * currency (default USD) — what Stripe's `unit_amount` expects. Sourced from the catalog
 * SSOT (`priceMonthly`) so the provisioned Stripe AI price never drifts from the advertised
 * one. Throws for the free tier (no numeric price).
 */
export function aiPlanUnitAmountCents(
	tier: AiPlanId,
	currency: SupportedCurrency = "usd",
): number {
	const amount = aiPlanMeta(tier).priceMonthly?.[currency];
	if (amount == null) {
		throw new Error(`AI tier "${tier}" has no ${currency.toUpperCase()} price.`);
	}
	return amount;
}

// ── Live-price formatting ────────────────────────────────────────────────────────
// The authoritative price amount lives in Stripe; both the console and the marketing
// site read it live and render it with these shared helpers (so a "$29 / seat / mo"
// label is formatted identically everywhere). The catalog's priceLabel/priceMonthly
// are the FALLBACK used only when Stripe isn't configured / the lookup fails.

/** Minimal currency-symbol map; falls back to the uppercase ISO code + space. */
const CURRENCY_SYMBOL: Record<string, string> = {
	usd: "$",
	eur: "€",
	gbp: "£",
};

/** "month" → "mo", "year" → "yr"; anything else passes through (default "mo"). */
export function shortInterval(interval: string | undefined | null): string {
	if (interval === "month") return "mo";
	if (interval === "year") return "yr";
	return interval ?? "mo";
}

/**
 * "$29" — whole amounts drop the cents, fractional amounts keep two decimals.
 *
 * NOT `@repo/format`'s `formatMoney`, and not a duplicate of it either: this is a compact price
 * LABEL that deliberately drops `.00`, where that one is a billing-table amount that deliberately
 * never does. Two registers, and until #4176's part (b) they also shared a NAME, which is what
 * made the difference invisible at a call site — `formatMoney` imported from `@repo/plan-catalog`
 * and `formatMoney` imported from `@repo/format` read identically and answer differently. Hence
 * `formatPriceLabel`: the register is now in the name.
 *
 * ── #4096, AND WHAT IS ACTUALLY TRUE ABOUT THE `/ 100` ───────────────────────────────────────
 *
 * The doc that stood here until part (b) said this function "carries #3581's divisor defect,
 * unfixed", because "`currency` is a `string` fed straight from a live Stripe `Price`". That was
 * FALSE WHEN WRITTEN and the signature one line below it says so: the parameter is
 * `SupportedCurrency`, not `string`, and every caller narrows through `asSupportedCurrency` before
 * it gets here. `"usd"` and `"eur"` are both two-decimal for a Stripe CHARGE, so the unconditional
 * `/ 100` is correct for EVERY input this function's type admits — not unreachable-in-practice,
 * which is what the old text claimed, but right.
 *
 * WHAT WOULD MAKE IT WRONG is widening `SupportedCurrency` to a zero-decimal code (JPY, KRW) or a
 * three-decimal one (BHD). That is a real possibility — the maintainer's step-6 ruling on #4176 is
 * "render any currency Stripe returns as-is" — so the claim is now ENFORCED rather than asserted:
 * `apps/console/tests/lib/billing/supported-currency-divisor.test.ts` asserts
 * `stripeChargeDivisor(c) === 100` for every member of `SupportedCurrency`, and goes red on the
 * commit that widens the union rather than on the invoice that renders 100x wrong. The console is
 * where that test lives because the console is the one workspace that depends on BOTH packages.
 *
 * THE DIVISOR IS STILL NOT SHARED, deliberately. Taking `stripeChargeDivisor` from `@repo/format`
 * needs `@repo/plan-catalog` to gain a runtime dependency it has never had, which rewrites
 * `pnpm-lock.yaml`; transcribing Stripe's table a second time here is the failure mode
 * `packages/format/src/minor-units.ts` exists to prevent. The test above buys the safety without
 * buying either.
 *
 * @param unitAmountCents the amount in MINOR units, as `priceMonthly` and Stripe hold it.
 * @param currency one of the currencies the product sells in.
 */
export function formatPriceLabel(unitAmountCents: number, currency: SupportedCurrency): string {
	const symbol = CURRENCY_SYMBOL[currency] ?? `${currency.toUpperCase()} `;
	const amount = unitAmountCents / 100;
	const value = Number.isInteger(amount) ? String(amount) : amount.toFixed(2);
	return `${symbol}${value}`;
}

/**
 * The runner-minute overage rate per minute, e.g. "$0.012" or "€0.011" — or, in Bulgarian, "0,011 €".
 * Its own formatter because the rate is a fraction of a minor unit, which {@link formatPriceLabel}
 * (whole cents) would round away: the catalog holds it per 1000 minutes, so the per-minute figure is
 * that over 100 000, shown with three or four decimals.
 *
 * @param per1000Minor the rate in minor units per 1000 minutes; the catalog's own by default. A caller
 *   that shows a consumer the VAT-inclusive rate passes the gross figure its tax helper computed.
 */
export function formatRunnerMinuteRate(
	currency: SupportedCurrency,
	locale: CatalogLocale = "en",
	per1000Minor: number = RUNNER_MINUTE_OVERAGE_PER_1000[currency],
): string {
	return new Intl.NumberFormat(locale === "bg" ? "bg-BG" : "en-GB", {
		style: "currency",
		currency: currency.toUpperCase(),
		currencyDisplay: "narrowSymbol",
		minimumFractionDigits: 3,
		maximumFractionDigits: 4,
	}).format(per1000Minor / 100_000);
}

/** How {@link checkoutFeaturesIn} states the extra-minute rate. */
export interface RateDisplay {
	/** The interface language the rate's number is written in. */
	locale?: CatalogLocale;
	/**
	 * The VAT-inclusive rate per 1000 minutes, in minor units, for a buyer who is shown consumer
	 * prices: stated beside the net rate, on the same basis as the plan price beside it. The caller
	 * computes it with its tax helper; the catalog never applies a VAT rate itself.
	 */
	consumerGrossPer1000?: number | null;
}

/** "(€0.0132 incl. VAT for EU consumers)" — the consumer note after the net rate, in `locale`. */
function consumerRateNote(gross: string, locale: CatalogLocale): string {
	return locale === "bg" ? ` (${gross} с ДДС за потребители в ЕС)` : ` (${gross} incl. VAT for EU consumers)`;
}

/**
 * A plan's checkout "What's included" lines in one currency. The extra-minutes line (the one with an
 * `overageRateSuffix`) states the per-minute overage rate in `currency` — "€0.011 per minute beyond
 * the included minutes" for a EUR buyer — so the rail cannot quote dollars beside a euro order
 * summary, and, when `display.consumerGrossPer1000` is given, the VAT-inclusive rate after it. Every
 * other line is returned as written.
 */
export function checkoutFeaturesIn(
	entry: Pick<PlanCatalogEntry, "checkoutFeatures">,
	currency: SupportedCurrency,
	display: RateDisplay = {},
): CheckoutFeature[] {
	const locale = display.locale ?? "en";
	const gross = display.consumerGrossPer1000;
	const note = gross == null ? "" : consumerRateNote(formatRunnerMinuteRate(currency, locale, gross), locale);
	return (entry.checkoutFeatures ?? []).map((f) =>
		f.overageRateSuffix === undefined
			? f
			: { ...f, detail: `${formatRunnerMinuteRate(currency, locale)}${f.overageRateSuffix}${note}` },
	);
}

/** The short billing interval in Bulgarian: „мес.“ for a month, „год.“ for a year. */
function shortIntervalBg(interval: string | undefined | null): string {
	if (interval === "year") return "год.";
	if (interval === "month" || interval == null) return "мес.";
	return interval;
}

/**
 * Format a Stripe price (MINOR units) into a per-seat label like "$29 / seat / mo" — or, in
 * Bulgarian, "$29 / място / мес.".
 */
export function formatSeatPrice(
	unitAmountCents: number,
	currency: SupportedCurrency,
	interval: string | undefined | null,
	locale: CatalogLocale = "en",
): string {
	const price = formatPriceLabel(unitAmountCents, currency);
	if (locale === "bg") return `${price} / място / ${shortIntervalBg(interval)}`;
	return `${price} / seat / ${shortInterval(interval)}`;
}

/**
 * A flat monthly catalog price in one currency — `"$20 / mo"`, `"€18 / mo"` — for the AI tiers on
 * the pricing page. A free entry keeps its own label ("Free"), and an entry with no amount in that
 * currency falls back to its hand-written `priceLabel` rather than inventing a figure. In Bulgarian
 * the unit is „/ мес.“ (pass a {@link localizeAiPlan}-ed entry so "Free" is Bulgarian too).
 */
export function monthlyPriceLabel(
	entry: { readonly priceLabel: string; readonly priceMonthly?: PriceByCurrency },
	currency: SupportedCurrency,
	locale: CatalogLocale = "en",
): string {
	const amount = entry.priceMonthly?.[currency];
	if (amount == null || amount === 0) return entry.priceLabel;
	return `${formatPriceLabel(amount, currency)} / ${locale === "bg" ? "мес." : "mo"}`;
}

// ── Paid availability copy ─────────────────────────────────────────────────────────
// What every pricing and upgrade surface SAYS about whether paid plans can be bought (#6906,
// REL-L3). The launch state itself is decided in `@repo/legal/launch` (`paidLaunchState()`, #6774);
// this section only turns that state into sentences, so the marketing pricing page, the console's
// upgrade sheets and anything after them say the same thing in the same words. No surface writes
// its own "not on sale" sentence.
//
// THE STATE IS TAKEN STRUCTURALLY, NOT IMPORTED. This package's one dependency is
// `@repo/cloud-catalog`; importing `@repo/legal` (or `@repo/format` for the date) would add a
// runtime dependency and rewrite `pnpm-lock.yaml`. `PaidAvailability` below is the subset of
// `LaunchState` the copy reads, so `paidLaunchState().paid` is passed as it is, and the caller
// hands in the date formatter it already uses (`@repo/format`'s `formatDate`). The stage name and
// the open markets arrive the same way, as `LaunchWording` (EA-4, #7326): the caller passes
// `RELEASE_STAGE` and `openMarketSummary()` from `@repo/legal/launch`, so this package never writes
// the stage name itself and cannot name a market the gate does not open.
//
// THE COPY NEVER OPENS ANYTHING. `onSale` is true exactly when the state says `open`; the purchase
// gate (`apps/console/lib/billing/eligibility.ts`) stays the authority over any single sale.

/**
 * Whether paid plans can be bought — the part of `@repo/legal/launch`'s `LaunchState` the copy
 * reads. `LaunchState` is assignable to it.
 *
 *  - `open` — at least one market is open.
 *  - `announced` — nothing is open; `from` (`YYYY-MM-DD`) is the promised date, still ahead.
 *  - `closed` — nothing is open and no date is promised.
 */
export type PaidAvailability =
	| { readonly status: "open" }
	| { readonly status: "announced"; readonly from: string }
	| { readonly status: "closed" };

/** A launch state in which nothing can be bought: announced for a date, or closed. */
export type PaidUnavailability = Exclude<PaidAvailability, { readonly status: "open" }>;

/** The billing lines, which every state carries. */
interface BillingLines {
	/**
	 * How Pro is billed. Says how a sale is paid, and that prices exclude VAT, only when the state is
	 * `open`: until a sale can be taken, "billed monthly by card" describes a payment nobody can make.
	 */
	readonly proBilling: string;
	/** How AI Plus and AI Max are billed, under the same rule as `proBilling`. */
	readonly aiBilling: string;
}

/** The sentences for a state in which paid plans cannot be bought. */
export interface NotOnSaleCopy extends BillingLines {
	readonly onSale: false;
	/** The line beside a paid price, and the reason a disabled paid call to action is disabled. */
	readonly notice: string;
	/** The heading of a surface that opens on the state (the upgrade sheet). */
	readonly heading: string;
	/** The body under `heading`. Names the free tier from the catalog. */
	readonly body: string;
}

/**
 * The sentences for the open state: a notice naming the stage and the open markets, no heading, and
 * billing lines that say the price excludes VAT and the VAT is added at checkout (founder decision
 * 2026-12-01: Alethia sells directly by card through Stripe; list prices are exclusive of VAT,
 * console `lib/billing/stripe-tax-behavior.ts`), and that EU consumers see the VAT-inclusive price
 * beside each one — `consumerPriceLabel` in `@repo/legal/commerce` writes that figure (explainer
 * item 15, accepted 2026-12-01).
 */
export interface OnSaleCopy extends BillingLines {
	readonly onSale: true;
	/**
	 * The stage, who can buy, and that there is no uptime SLA, e.g. "<stage> is open to
	 * businesses in Bulgaria and the US, with no uptime SLA". No full stop, so a surface can follow
	 * it with its own sentence.
	 */
	readonly notice: string;
	readonly heading: null;
	readonly body: null;
}

/** Every sentence a pricing or upgrade surface shows about paid availability. */
export type PaidAvailabilityCopy = OnSaleCopy | NotOnSaleCopy;

/** Formats a `YYYY-MM-DD` date for display, e.g. `15 Feb 2027`. */
export type FormatDay = (isoDate: string) => string;

/**
 * The words the copy needs from `@repo/legal/launch` and does not import (see the section note).
 */
export interface LaunchWording {
	/** The commercial stage's name. In production, `RELEASE_STAGE`. */
	readonly stage: string;
	/**
	 * Who can buy today, lower-case, or `null` when no market is open. In production,
	 * `openMarketSummary()` — derived from the cells, never typed.
	 */
	readonly openMarkets: string | null;
}

/**
 * The stage line for the open state, without a full stop: "<stage> is open to businesses in
 * Bulgaria and the US, with no uptime SLA". With no markets to name (a console whose test-mode
 * waiver opened the sale while every cell is closed) it says the stage and the SLA only.
 */
function openStageLine(wording: LaunchWording, locale: CatalogLocale): string {
	if (locale === "bg") {
		if (wording.openMarkets === null) return `${wording.stage}, без гарантирана наличност (SLA)`;
		return `${wording.stage} е отворен за ${wording.openMarkets}, без гарантирана наличност (SLA)`;
	}
	if (wording.openMarkets === null) return `${wording.stage}, with no uptime SLA`;
	return `${wording.stage} is open to ${wording.openMarkets}, with no uptime SLA`;
}

/**
 * The one line a surface shows about the commercial stage, outside a price: the home page's line
 * under the stage badge.
 *
 * With a market open it says who can buy ("<stage> is open to businesses in Bulgaria and the
 * US, with no uptime SLA."). With none open it says only that there is no uptime SLA during the
 * stage, and nothing about buying — whether anything is on sale is the pricing page's to say, in
 * `paidAvailabilityCopy`'s words.
 *
 * In Bulgarian, pass `openMarkets` in Bulgarian too (`openMarketSummary(PAID_MARKETS, "bg")`).
 */
export function releaseStageLine(wording: LaunchWording, locale: CatalogLocale = "en"): string {
	if (wording.openMarkets === null) {
		return locale === "bg"
			? `Без гарантирана наличност (SLA) по време на ${wording.stage}.`
			: `No uptime SLA during ${wording.stage}.`;
	}
	return `${openStageLine(wording, locale)}.`;
}

/**
 * The sentences for a state in which nothing can be bought.
 *
 * `announced` says the date and nothing more: "Paid plans available from 15 Feb 2027". `closed`
 * keeps the sentence production has said since #6132 — "Pro isn't on sale yet" — because with no
 * date promised there is no date to say. Neither promises to notify anyone.
 *
 * A surface that already KNOWS nothing is on sale — the upgrade sheet, after the server said so —
 * calls this directly with the announced or closed state, rather than `paidAvailabilityCopy`.
 *
 * @param state the announced or closed launch state.
 * @param formatDay renders the announced date; pass `@repo/format`'s `formatDate` pinned to UTC,
 *   since the date is a calendar day and not an instant.
 * @param locale the language of the sentences; English by default.
 */
export function notOnSaleCopy(
	state: PaidUnavailability,
	formatDay: FormatDay,
	locale: CatalogLocale = "en",
): NotOnSaleCopy {
	const pro = planMeta("pro").name;
	const free = planMeta("community").name;
	if (locale === "bg") return notOnSaleCopyBg(state, formatDay, pro, free);
	const proBilling = `${pro} will be billed per active member of your organization, monthly.`;
	const aiBilling = "AI plans will be billed monthly, separately from your workspace plan.";
	if (state.status === "announced") {
		const day = formatDay(state.from);
		return {
			onSale: false,
			notice: `Paid plans available from ${day}`,
			heading: `${pro} is available from ${day}`,
			body: `We can't take payment for ${pro} yet. Paid plans are available from ${day}; ${free} stays free, with no time limit.`,
			proBilling,
			aiBilling,
		};
	}
	return {
		onSale: false,
		notice: "Not on sale yet",
		heading: `${pro} isn't on sale yet`,
		body: `We can't take payment for ${pro} in any country yet. ${free} stays free, with no time limit.`,
		proBilling,
		aiBilling,
	};
}

/**
 * The sentences for one launch state — `open`, `announced` or `closed`.
 *
 * The open state names the stage and the open markets from `wording`; the other two are
 * `notOnSaleCopy`'s, unchanged, because a visitor outside every open cell can still buy nothing.
 *
 * @param state the launch state — pass `paidLaunchState().paid` (or `.trial`) as it is.
 * @param formatDay renders the announced date (see `notOnSaleCopy`).
 * @param wording the stage name and the open markets — pass `RELEASE_STAGE` and
 *   `openMarketSummary()` from `@repo/legal/launch` (`openMarketSummary(PAID_MARKETS, "bg")` in
 *   Bulgarian).
 * @param locale the language of the sentences; English by default.
 */
export function paidAvailabilityCopy(
	state: PaidAvailability,
	formatDay: FormatDay,
	wording: LaunchWording,
	locale: CatalogLocale = "en",
): PaidAvailabilityCopy {
	if (state.status !== "open") return notOnSaleCopy(state, formatDay, locale);
	const pro = planMeta("pro").name;
	if (locale === "bg") {
		const vat =
			"Цените са без ДДС; дължимият ДДС се добавя при плащането. Потребителите в ЕС виждат цената с ДДС до всяка цена.";
		return {
			onSale: true,
			notice: openStageLine(wording, locale),
			heading: null,
			body: null,
			proBilling: `${pro} се таксува месечно с карта, за всеки активен член на Вашата организация. ${vat}`,
			aiBilling: `AI плановете се таксуват месечно с карта, отделно от плана на работното Ви пространство. ${vat}`,
		};
	}
	return {
		onSale: true,
		notice: openStageLine(wording, locale),
		heading: null,
		body: null,
		proBilling: `${pro} is billed per active member of your organization, monthly, by card. Prices exclude VAT; any VAT due is added at checkout. EU consumers see the price including VAT next to each price.`,
		aiBilling: "AI plans are billed monthly by card, separately from your workspace plan. Prices exclude VAT; any VAT due is added at checkout. EU consumers see the price including VAT next to each price.",
	};
}

/** {@link notOnSaleCopy}'s sentences in Bulgarian — the same three states, the same promises. */
function notOnSaleCopyBg(
	state: PaidUnavailability,
	formatDay: FormatDay,
	pro: string,
	free: string,
): NotOnSaleCopy {
	const proBilling = `${pro} ще се таксува месечно, за всеки активен член на Вашата организация.`;
	const aiBilling = "AI плановете ще се таксуват месечно, отделно от плана на работното Ви пространство.";
	if (state.status === "announced") {
		const day = formatDay(state.from);
		return {
			onSale: false,
			notice: `Платените планове са достъпни от ${day}`,
			heading: `${pro} е достъпен от ${day}`,
			body: `Все още не можем да приемем плащане за ${pro}. Платените планове са достъпни от ${day}; ${free} остава безплатен, без срок.`,
			proBilling,
			aiBilling,
		};
	}
	return {
		onSale: false,
		notice: "Все още не се продава",
		heading: `${pro} все още не се продава`,
		body: `Все още не можем да приемем плащане за ${pro} в никоя държава. ${free} остава безплатен, без срок.`,
		proBilling,
		aiBilling,
	};
}
