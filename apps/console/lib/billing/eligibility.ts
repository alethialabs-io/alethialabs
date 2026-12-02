// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// THE single server-side gate every paid conversion passes through (#2372).
//
// Before this module there were six independent entry points to taking money — hosted Checkout, the
// embedded subscription intent, the AI subscription intent, the new-org subscription intent, the
// credit-pack intent and a plan change — and each carried its own ad-hoc preconditions (is there an
// org? is there already a subscription?). None asked the two questions that decide whether the sale
// is lawful at all: has this person accepted the current Terms, and may we sell into their market in
// the capacity they are buying as?
//
// Six copies of a compliance rule is zero copies of it, because the seventh entry point will not
// have one. So the rule lives here, `assertPaidConversionAllowed` is the only way through, and
// `tests/billing/eligibility-coverage.test.ts` reds if a new exported conversion action appears in
// billing.ts without calling it.
//
// FAIL-CLOSED everywhere. Every unknown — no acceptance row, no billing country, an unrecognised
// capacity, an empty market table — refuses the sale. The failure mode of refusing a lawful sale is
// a support ticket; the failure mode of allowing an unlawful one is a regulator.
//
// THE MARKET DEPENDS ON WHO SELLS (`marketOpen`). The sale goes through a provider, and the provider
// decides the seller of record, which decides the table:
//
//   paddle  Paddle is the merchant of record → MOR_MARKETS (`marketOpenFor("paddle", …)`). Paddle
//           charges and remits the tax, so the seller-side checks — the complimentary-grant routing
//           (which exists because WE could not invoice an EU business) and the turnover thresholds
//           (which count OUR sales by buyer country) — do not apply and are skipped.
//   stripe  Alethia is the seller → the direct-sale cells (`marketOpenFor("stripe", …)`), but only
//           while a LIVE direct sale is configured (`directCardCheckoutConfigured`: the switch, the NRA
//           e-shop number and Stripe Tax) or the console is a Stripe-direct TEST deployment
//           (`stripeTestModeSaleOpen`, below). The cells are a rule, not a list, so without that
//           coupling every EU consumer's cell would read "open" on a deployment that cannot sell — and
//           the card-less trial, which passes this gate but no card switch, would start there. A cell
//           in PAID_MARKETS (the Stripe-era table, still empty) also opens a Stripe sale, as it always did.
//   none    no `BILLING_PROVIDER` → PAID_MARKETS alone, the rule as it stood before providers. No sale
//           can be taken without a provider, so this only keeps a preview's answer what it was.
//
// THREE waivers, each only of the market check and each impossible with a key that moves real money:
//  - `testModeMarketOpen`: a Stripe TEST secret key with the release gate's flag (#5412). It opens
//    EVERY cell, closed ones included, and a live key refuses whatever the flag says.
//  - `stripeTestModeSaleOpen`: a Stripe TEST-mode key on a console whose sales provider is Stripe
//    (`BILLING_PROVIDER=stripe`). It opens only the direct-sale cells — exactly what the live
//    configuration will open — so a branch env can walk the real checkout to the card step without
//    the release gate's flag. No flag, because no cell opens here that a live direct sale would not.
//  - `paddleSandboxMarketOpen`: a complete Paddle SANDBOX configuration (PADDLE_ENVIRONMENT=sandbox and
//    a sandbox API key), only for a sale that goes to Paddle. A live Paddle key never passes it.

import { and, eq } from "drizzle-orm";
import {
	anyPaidMarketOpen,
	complimentaryGrantEligible,
	marketOpenFor,
	type PayerCapacity,
	paidMarketEnabled,
	vatIdGivenOf,
	vatIdStatusRequired,
} from "@repo/legal/commerce";
import { LEGAL_DOCUMENTS } from "@repo/legal/documents";
import { MOR_MARKETS } from "@repo/legal/mor-markets";
import { usStateThreshold } from "@repo/legal/thresholds";
import { parsePaddleConfig } from "@/lib/billing/paddle/config";
import { paddleApiKey, paddleKeyEnvironment } from "@/lib/billing/paddle-key";
import { directCardCheckoutConfigured } from "@/lib/billing/provider/direct-card";
import { salesProvider } from "@/lib/billing/provider/sales-provider";
import { sellerVatRegistered } from "@/lib/billing/seller-vat";
import { isStripeTestModeKey, stripeSecretKey } from "@/lib/billing/stripe-key";
import { crossedThresholds, type SaleAmount } from "@/lib/billing/turnover";
import { getServiceDb } from "@/lib/db";
import { legalAcceptance, organizationBilling } from "@/lib/db/schema";
import type { BillingProviderId } from "@/lib/db/schema/billing-provider";

type Env = Readonly<Record<string, string | undefined>>;

/**
 * Why a paid conversion was refused — a closed set, so callers can branch without parsing prose.
 *
 * The Early Access refusals (#7324):
 *  - `vat_status_not_declared` — an organization in an EU member state other than Bulgaria has not
 *    said whether it has a VAT number. The answer decides the paid-market cell, so it is not guessed.
 *  - `state_missing` — a US buyer gave no state (or one that is not a USPS code): the sale could not
 *    be counted against any state's threshold.
 *  - `complimentary_grant` — an EU business with a VAT number, while sales are not yet made as a
 *    VAT-registered supplier (`sellerVatRegistered`, lib/billing/seller-vat.ts).
 *    Selling to it needs an Art. 97a registration first; it is routed to the complimentary Early
 *    Access request (EA-3) instead. Callers link to `EARLY_ACCESS_REQUEST_PATH`.
 *  - `us_state_closed` — the buyer's US state's economic-nexus threshold would be reached by this sale.
 *  - `threshold_reached` — the Bulgarian registration threshold or the EU EUR 10,000 cross-border
 *    threshold would be crossed by this sale.
 */
export type PaidConversionRefusal =
	| "terms_not_accepted"
	| "capacity_not_declared"
	| "billing_country_missing"
	| "vat_status_not_declared"
	| "state_missing"
	| "complimentary_grant"
	| "market_closed"
	| "us_state_closed"
	| "threshold_reached";

/** A refusal carrying the reason and a message safe to show the user. */
export class PaidConversionNotAllowedError extends Error {
	readonly reason: PaidConversionRefusal;

	constructor(reason: PaidConversionRefusal, message: string) {
		super(message);
		this.name = "PaidConversionNotAllowedError";
		this.reason = reason;
	}
}

/** What the gate needs to know about the attempted purchase. */
export interface PaidConversionContext {
	readonly userId: string;
	readonly organizationId: string;
	/** Declared by the payer, never inferred from the shape of their address. */
	readonly capacity: PayerCapacity | null | undefined;
	/** ISO 3166-1 alpha-2. */
	readonly billingCountry: string | null | undefined;
	/**
	 * Whether an organization declared a VAT number: `true` given, `false` not given, `null`/omitted
	 * undeclared. Optional so callers written before #7324 still compile — and an omitted answer is
	 * UNDECLARED, which refuses an EU organization outside Bulgaria rather than guessing.
	 */
	readonly vatIdGiven?: boolean | null;
	/** USPS state code for a US buyer. Omitted or unknown refuses a US sale (`state_missing`). */
	readonly billingState?: string | null;
	/**
	 * What this sale charges, for the threshold check ("stop BEFORE the sale that crosses"). Omitted,
	 * the totals are read alone: a crossed threshold still refuses, only the last sale before it is
	 * not caught early.
	 */
	readonly sale?: SaleAmount | null;
	/**
	 * The provider this sale goes through, which decides the seller of record and so the market table
	 * (see the header). Omitted (`undefined`), the instance's sales provider (`BILLING_PROVIDER`) is
	 * asked; `null` means no provider. A caller that knows the rail — the Stripe actions in billing.ts,
	 * the Paddle half of checkout.ts — says so, because an org's existing subscription can route it to
	 * a provider other than the instance's.
	 */
	readonly provider?: BillingProviderId | null;
}

/**
 * The document every user must have accepted before ANY use, paid or not.
 *
 * Derived from LEGAL_DOCUMENTS rather than hard-coded, so adding a second acceptance-required
 * document (a DPA, an AI addendum) extends the gate automatically instead of silently not applying.
 */
export function acceptanceRequiredDocuments() {
	return LEGAL_DOCUMENTS.filter((d) => d.acceptanceRequired);
}

/**
 * Whether this user has accepted the CURRENT version of every acceptance-required document.
 *
 * "Current version" and not "ever accepted": a new version is a new agreement, and treating an old
 * acceptance as covering it would be inventing consent — the same rule #2371 applied when it refused
 * to migrate a v1 consent cookie into v2.
 */
export async function hasAcceptedCurrentDocuments(
	userId: string,
): Promise<boolean> {
	const required = acceptanceRequiredDocuments();
	if (required.length === 0) return true;
	const db = getServiceDb();
	for (const doc of required) {
		const [row] = await db
			.select({ id: legalAcceptance.id })
			.from(legalAcceptance)
			.where(
				and(
					eq(legalAcceptance.userId, userId),
					eq(legalAcceptance.documentId, doc.id),
					eq(legalAcceptance.documentVersion, doc.version),
				),
			)
			.limit(1);
		if (!row) return false;
	}
	return true;
}

/**
 * The gate-only flag that opens the market check for a Stripe TEST-mode console (#5412).
 *
 * Set by `.github/workflows/release-gate.yml` on the legs that promise `stripe`, and nowhere else —
 * and that is enforced, not just stated: `scripts/check-billing-test-market-flag.mjs` (CI, the
 * `guards` job) fails when the name appears in any tracked file outside its short allowlist, which
 * covers every deploy workflow, `deploy/`, `infra/` and env assembly (#5443).
 */
export const TEST_MODE_MARKET_FLAG = "ALETHIA_BILLING_TEST_MARKET";

/**
 * Whether the `market_closed` check is waived because no real money can move (#5412).
 *
 * The release gate has to drive the real checkout — the subscription intent, Stripe.js's card
 * fields, the hosted Checkout session — or the day a market opens is the first day it runs.
 * `PAID_MARKETS` is empty and must stay empty, so the gate needs a second way past the market check
 * that cannot open a live sale. BOTH halves are required, and each one closes a different hole:
 *
 *  - the key must be a TEST secret (`sk_test_…`). A test-mode Stripe account cannot charge a card,
 *    so a sale this lets through is not a sale. Deliberately narrower than `isStripeTestModeKey`
 *    (which also accepts a restricted `rk_test_…` key): the release gate runs on a secret key, and
 *    a flag that opens EVERY cell is kept to exactly that (tests/billing/paid-conversion-test-mode.test.ts). A live key with the flag set — a copied env, a
 *    mistaken deploy — still refuses, which is the case the maintainer's ruling names.
 *  - the flag must be exactly "1". A test key alone is every sandbox env and every developer's
 *    `.env`; they keep measuring the product as it ships, refusals included. (A test key on a console
 *    that also sets `BILLING_PROVIDER=stripe` opens the direct-sale cells, `stripeTestModeSaleOpen`;
 *    this flag is what opens every OTHER cell.)
 *
 * Only the MARKET check is waived. Terms acceptance, the payer's declared capacity and the billing
 * country are still asked first, so the gate run walks the same declaration a customer does.
 *
 * Read from `process.env` at call time, not at import, so a test can flip it between calls. That is
 * NOT what keeps it out of a client bundle, and an earlier version of this comment said it was:
 * Next inlines only `NEXT_PUBLIC_*` names (plus any listed under `next.config`'s `env`, which the
 * console does not use), so a server-only name such as this one is never baked in however it is
 * read. `scripts/check-billing-test-market-flag.mjs` fails if the name ever appears in
 * `next.config` or any other env assembly.
 *
 * The key is read through `stripeSecretKey`, the same accessor the Stripe client is built from, so
 * the key this waiver judges is the key that would move the money (#5443).
 */
export function testModeMarketOpen(env: Env = process.env): boolean {
	const key = stripeSecretKey(env);
	return key.startsWith("sk_test_") && env[TEST_MODE_MARKET_FLAG] === "1";
}

/**
 * Whether the Stripe DIRECT-SALE cells are open because this console is a Stripe-direct TEST
 * deployment — the Stripe counterpart of `paddleSandboxMarketOpen`, so a branch env set up with
 * `pnpm env:set --profile stripe-test … --set BILLING_PROVIDER=stripe` reaches the card step while no
 * live direct sale is configured.
 *
 * Both halves are read, and either refuses alone:
 *  - the key must be a Stripe TEST key (`isStripeTestModeKey`: `sk_test_…` or `rk_test_…`, the same
 *    reading the direct-card switch's `test_mode` basis asks). A test-mode account cannot charge a
 *    card; a live key never passes, whatever else is set.
 *  - the console's sales provider must be Stripe (`BILLING_PROVIDER=stripe`, read through
 *    `salesProvider`). A Stripe test key alone is in every developer's `.env`; the provider is what an
 *    env sets on purpose when it means to sell through Stripe.
 *
 * Unlike `testModeMarketOpen` it opens NO cell outside the direct-sale rule (`marketOpenFor("stripe",
 * …)`): a consumer outside the EU, say, is refused exactly as the live configuration refuses them, so
 * the env measures the product as it will ship. It needs no flag for the same reason, and
 * `scripts/check-billing-test-market-flag.mjs` still guards the flag that opens everything else.
 */
export function stripeTestModeSaleOpen(env: Env = process.env): boolean {
	return isStripeTestModeKey(env) && salesProvider(env) === "stripe";
}

/**
 * Whether the Stripe direct-sale cells apply on this console: a live direct sale is configured, or it
 * is a Stripe-direct test deployment (`stripeTestModeSaleOpen`).
 */
function directSaleCellsApply(env: Env): boolean {
	return directCardCheckoutConfigured(env) || stripeTestModeSaleOpen(env);
}

/**
 * Whether the `market_closed` check is waived for a sale through Paddle because this console is a
 * Paddle SANDBOX — the Paddle counterpart of `testModeMarketOpen`, so a sandbox branch env (`pnpm
 * env:set --profile paddle-sandbox …`) can open a real Paddle checkout while MOR_MARKETS is empty.
 *
 * Both halves are read, and either refuses alone:
 *  - the API KEY must be a sandbox key (`pdl_sdbx_apikey_…`, read through `paddleApiKey`, the reading
 *    the Paddle client is built from). The key, not the environment name, decides where money moves:
 *    a sandbox account cannot charge a real card, and a live key refuses whatever else is set.
 *  - the whole Paddle config must load (`parsePaddleConfig`, the accessor the client uses) and say
 *    `PADDLE_ENVIRONMENT=sandbox`. The config refuses a key whose prefix disagrees with the declared
 *    environment, and an incomplete one could not open a checkout anyway.
 *
 * It needs no second flag, unlike the Stripe waiver: a Stripe test key is in every developer's `.env`,
 * so the flag is what keeps those measuring the product as it ships; a Paddle sandbox configuration
 * is only ever put into an env on purpose. It is consulted only for a sale that goes to Paddle.
 */
export function paddleSandboxMarketOpen(env: Env = process.env): boolean {
	if (paddleKeyEnvironment(paddleApiKey(env)) !== "sandbox") return false;
	try {
		return parsePaddleConfig(env).environment === "sandbox";
	} catch {
		return false;
	}
}

/**
 * Whether this buyer's market cell is open for a sale through `provider`, waivers included — THE market
 * question, asked by `assertPaidConversionAllowed`. See the header for the table per provider.
 */
export function marketOpen(
	provider: BillingProviderId | null,
	country: string,
	capacity: PayerCapacity,
	vatIdGiven: boolean | null,
	env: Env = process.env,
): boolean {
	switch (provider) {
		case "paddle":
			return marketOpenFor("paddle", country, capacity, vatIdGiven) || paddleSandboxMarketOpen(env);
		case "stripe":
			return (
				paidMarketEnabled(country, capacity, vatIdGiven) ||
				(directSaleCellsApply(env) && marketOpenFor("stripe", country, capacity, vatIdGiven)) ||
				testModeMarketOpen(env)
			);
		case null:
			return paidMarketEnabled(country, capacity, vatIdGiven) || testModeMarketOpen(env);
	}
}

/**
 * Whether Pro is on sale to ANYONE right now — the one question the upgrade sheet asks before it
 * shows the payer declaration (#6132, F030). With no cell open it opens on "Pro isn't on sale yet"
 * instead of a form whose every answer ends in `market_closed`.
 *
 * It reads the market through the SAME inputs `marketOpen` does, for the instance's sales provider —
 * the provider's table, the live direct-sale configuration and the waivers — so the release gate, whose
 * console carries the Stripe waiver, and a Paddle sandbox env still see the declaration form and drive
 * the real checkout. It is a global answer, not a per-payer one: once any cell opens, a payer outside
 * it walks the form and gets the gate's per-country refusal, which remains the authority.
 */
export function paidSalesOpen(env: Env = process.env): boolean {
	switch (salesProvider(env)) {
		case "paddle":
			return MOR_MARKETS.length > 0 || paddleSandboxMarketOpen(env);
		case "stripe":
			return anyPaidMarketOpen() || directSaleCellsApply(env) || testModeMarketOpen(env);
		case null:
			return anyPaidMarketOpen() || testModeMarketOpen(env);
	}
}

/**
 * Refuses the sale unless every commercial precondition holds. Throws
 * PaidConversionNotAllowedError; returns nothing on success, so a caller cannot accidentally use a
 * truthy return as "allowed" while ignoring a rejection.
 *
 * The order of the checks is the order a user can act on them: accept the terms, tell us who you
 * are, tell us where you are (and, for an EU organization, whether it has a VAT number; for a US
 * buyer, which state), and only then do we say whether we can sell there. Leading with
 * `market_closed` would make the other checks unreachable and every refusal look permanent.
 *
 * `complimentary_grant` comes BEFORE the market: an EU business with a VAT number is not a buyer we
 * may sell to while unregistered, whatever the cells say, and it has somewhere to go today (EA-3).
 * The thresholds come AFTER it, and the waivers open only the market check — a release gate run still
 * walks every Early Access refusal a customer would. Both the complimentary grant and the thresholds
 * are about Alethia as the SELLER, so a sale through Paddle (the merchant of record) skips them.
 */
export async function assertPaidConversionAllowed(
	ctx: PaidConversionContext,
): Promise<void> {
	if (!(await hasAcceptedCurrentDocuments(ctx.userId))) {
		throw new PaidConversionNotAllowedError(
			"terms_not_accepted",
			"Accept the current Terms of Service before subscribing.",
		);
	}
	if (ctx.capacity !== "consumer" && ctx.capacity !== "organization") {
		throw new PaidConversionNotAllowedError(
			"capacity_not_declared",
			"Tell us whether you are buying as an individual or on behalf of an organization — " +
				"the two carry different rights, so we cannot guess.",
		);
	}
	const country = ctx.billingCountry?.trim().toUpperCase() ?? "";
	if (country.length !== 2) {
		throw new PaidConversionNotAllowedError(
			"billing_country_missing",
			"Add a billing address before subscribing.",
		);
	}
	const vatIdGiven = ctx.capacity === "organization" ? (ctx.vatIdGiven ?? null) : null;
	if (vatIdGiven === null && vatIdStatusRequired(country, ctx.capacity)) {
		throw new PaidConversionNotAllowedError(
			"vat_status_not_declared",
			"Tell us whether the organization has a VAT number before subscribing.",
		);
	}
	const state = country === "US" ? normaliseState(ctx.billingState) : null;
	if (country === "US" && state === null) {
		throw new PaidConversionNotAllowedError(
			"state_missing",
			"Select the US state this purchase is billed in before subscribing.",
		);
	}
	const provider = ctx.provider === undefined ? salesProvider() : ctx.provider;
	const weAreTheSeller = provider !== "paddle";
	if (
		weAreTheSeller &&
		complimentaryGrantEligible(country, ctx.capacity, vatIdGiven, sellerVatRegistered())
	) {
		throw new PaidConversionNotAllowedError(
			"complimentary_grant",
			"Alethia cannot yet invoice a business in this country that has a VAT number. " +
				"Request complimentary Early Access instead: you get the plan with nothing to pay, " +
				"and nothing is ever charged for the free period.",
		);
	}
	if (!marketOpen(provider, country, ctx.capacity, vatIdGiven)) {
		// No word about a trial (#5443), and none is true to add: the card-less trial (`startProTrial`)
		// passes this same gate (decision M12, #6907), so a closed market refuses it for this same
		// reason, and Hobby is the only thing a closed market leaves open.
		throw new PaidConversionNotAllowedError(
			"market_closed",
			"Alethia is not yet able to sell to customers in this country in this capacity. " +
				"Hobby stays free, with no time limit. " +
				"Contact sales@alethialabs.io and we will tell you when it opens.",
		);
	}
	if (!weAreTheSeller) return;
	const crossed = await crossedThresholds(
		{ country, capacity: ctx.capacity, vatIdGiven, state },
		ctx.sale ?? null,
	);
	if (crossed.some((c) => c.counter.id === "us_state")) {
		throw new PaidConversionNotAllowedError(
			"us_state_closed",
			"Alethia cannot take new purchases billed to this US state at the moment. " +
				"Hobby stays free. Contact sales@alethialabs.io and we will tell you when it reopens.",
		);
	}
	if (crossed.length > 0) {
		throw new PaidConversionNotAllowedError(
			"threshold_reached",
			"Alethia cannot take new purchases from this country at the moment. " +
				"Hobby stays free. Contact sales@alethialabs.io and we will tell you when it reopens.",
		);
	}
}

/** A USPS code the thresholds know, upper-case, or null — the same reading the gate counts by. */
function normaliseState(state: string | null | undefined): string | null {
	const code = state?.trim().toUpperCase() ?? "";
	return usStateThreshold(code) === null ? null : code;
}

/**
 * The gate for an EXISTING organization: reads the payer facts it declared, then applies the rule.
 *
 * This lives here rather than in the calling action so the module owns its own inputs. A caller that
 * assembled the context itself would be a second place where "which columns are the payer facts?"
 * is decided — and, more practically, a test that mocks this module would still be left with a
 * stray database read in the action, perturbing whatever else it had stubbed.
 *
 * @param provider the rail this sale goes through (see `PaidConversionContext.provider`); omitted, the
 *   instance's sales provider.
 */
export async function assertOrgPaidConversionAllowed(
	userId: string,
	organizationId: string,
	sale?: SaleAmount | null,
	provider?: BillingProviderId | null,
): Promise<void> {
	const [row] = await getServiceDb()
		.select({
			capacity: organizationBilling.payerCapacity,
			billingCountry: organizationBilling.billingCountry,
			vatIdStatus: organizationBilling.vatIdStatus,
			billingState: organizationBilling.billingState,
		})
		.from(organizationBilling)
		.where(eq(organizationBilling.organizationId, organizationId))
		.limit(1);
	await assertPaidConversionAllowed({
		userId,
		organizationId,
		capacity: row?.capacity ?? null,
		billingCountry: row?.billingCountry ?? null,
		vatIdGiven: vatIdGivenOf(row?.vatIdStatus),
		billingState: row?.billingState ?? null,
		sale: sale ?? null,
		provider,
	});
}

/**
 * Whether a paid conversion would be allowed, without throwing — for rendering a disabled CTA and
 * an honest explanation rather than letting a user fill in a card form that will be refused.
 *
 * Deliberately a SECOND function over the same rule and not a separate implementation: it calls
 * `assertPaidConversionAllowed` and catches, so the UI can never disagree with the gate.
 */
export async function paidConversionStatus(
	ctx: PaidConversionContext,
): Promise<{ allowed: true } | { allowed: false; reason: PaidConversionRefusal; message: string }> {
	try {
		await assertPaidConversionAllowed(ctx);
		return { allowed: true };
	} catch (err) {
		if (err instanceof PaidConversionNotAllowedError) {
			return { allowed: false, reason: err.reason, message: err.message };
		}
		throw err;
	}
}
