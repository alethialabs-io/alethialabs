"use server";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The plan hand-off (first-run design 2026-12-29, `handoff-1-no-page.html`): someone chose Pro on
// alethialabs.io and was sent to the console to pay. `/start` goes straight to Stripe Checkout when
// there is one organization they can buy for and nothing left to ask; otherwise it opens the
// "Start Pro" modal on that organization's Overview, which asks which organization and, once per
// organization, who is paying. Both read and act through this file.
//
// NOTHING HERE DECIDES WHO MAY BUY. The purchase actions it calls (`createCheckoutSession`,
// `startProTrial`) authorise `manage_billing` and run the purchase gate exactly as every other
// purchase does. What this file adds is the list the modal shows — which organizations are already on
// a paid plan, and which the person does not own — and a translation of each refusal into a value the
// modal can show in place, instead of an error with its reason erased at the action boundary.

import { and, asc, eq } from "drizzle-orm";
import { z } from "zod";
import { createCheckoutSession, getProOffer, startProTrial } from "@/app/server/actions/billing";
import { type DeclarePayerInput, declarePayer, payerConversionStatus } from "@/app/server/actions/legal";
import { setActiveOrganization } from "@/app/server/actions/workspace";
import { defineAction } from "@/lib/actions/define-action";
import { ActionRefusal, type ActionResult } from "@/lib/actions/result";
import { NotOrgMemberError, UnauthorizedError } from "@/lib/auth/errors";
import { getOwner, getViewer } from "@/lib/auth/owner";
import { authorizeInOrg, currentActor } from "@/lib/authz/guard";
import { ForbiddenError } from "@/lib/authz/types";
import { isStripeConfigured } from "@/lib/billing/config";
import { displaySaleCurrency } from "@/lib/billing/currency";
import { type PaidConversionRefusal, PaidConversionNotAllowedError } from "@/lib/billing/eligibility";
import { immediateStartConsentSchema } from "@/lib/billing/immediate-start";
import { orderBillingAddressSchema, PaidOrderRefusedError } from "@/lib/billing/paid-order";
import {
	DIRECT_CARD_CHECKOUT_REFUSED_MESSAGE,
	DirectCardCheckoutRefusedError,
	directCardCheckoutEnabled,
} from "@/lib/billing/provider/direct-card";
import { PurchaseRefusedError, VatNumberRefusedError } from "@/lib/billing/purchase-refusal";
import { planQuotas } from "@/lib/billing/plan";
import { getPlanPrice, type LivePlanPrice } from "@/lib/billing/pricing";
import { providerForOrg } from "@/lib/billing/provider/select";
import { getOrgBilling, getOrgPlanStanding } from "@/lib/billing/queries";
import { alertOperator } from "@/lib/billing/operator-alert";
import { PriceChangedError, SALE_UNAVAILABLE, SaleRefusedError } from "@/lib/billing/sale-prices";
import { SERVER_STARTED_SALE } from "@/lib/billing/server-started-sale";
import { saleSeatQuote, type SeatQuote } from "@/lib/billing/subscription-price";
import { proOrderSeats } from "@/lib/billing/pro-order";
import { countBillableSeats } from "@/lib/billing/seats";
import { getServiceDb } from "@/lib/db";
import { member, organization, user } from "@/lib/db/schema";
import { localizeForRequest } from "@/lib/i18n/request-sentences";
import { log } from "@/lib/observability/log";
import { EU_MEMBER_STATES, type PayerCapacity } from "@repo/legal/commerce";
import { sentence } from "@/i18n/sentences";
import {
	asSupportedCurrency,
	planMeta,
	type SupportedCurrency,
} from "@repo/plan-catalog";

/** Why an organization cannot be chosen in the modal, or null when it can. */
export type StartProBlock =
	/** Already on a paid plan, named as the catalogue names it ("Enterprise"). */
	| { kind: "plan"; plan: string }
	/**
	 * The person may not manage its billing; `owner` is an owner's NAME when one has a name (never an
	 * address: a member is not shown an owner's email here).
	 */
	| { kind: "not-owner"; owner: string | null }
	/**
	 * Nothing is chargeable in the organization's sale currency: Stripe sells here and its Pro Price has
	 * no amount in `currency` (or cannot be read), so checkout and the trial would both refuse.
	 */
	| { kind: "unpriced"; currency: SupportedCurrency };

/** One organization the person belongs to, as the modal lists it. */
export interface StartProOrg {
	id: string;
	slug: string;
	name: string;
	blocked: StartProBlock | null;
	/**
	 * The currency Pro is sold to this organization in — the same decision the charge makes
	 * (`displaySaleCurrency`: a live subscription's, else the declared country's, else the request's).
	 */
	currency: SupportedCurrency;
	/**
	 * Pro's price per seat a month in that currency, in minor units, EXCLUDING VAT — what checkout would
	 * charge (`saleSeatQuote`). Null when nothing is chargeable in that currency: Stripe sells here and its
	 * Price has no amount in it (or cannot be read). The organization is then `blocked` as `unpriced`.
	 */
	priceCents: number | null;
	/**
	 * Whether the price is shown with VAT: true when the declared payer is a consumer in the EU, who
	 * pays VAT on top and must be shown what they pay (`consumerGrossPrice`); else it is shown "excl. VAT".
	 */
	consumerPrice: boolean;
	/**
	 * The quote of the sale `priceCents` was read from (`LivePlanPrice.priceQuote`), sent back with the
	 * purchase so it charges exactly what was shown; null when the figure is the catalog's.
	 */
	priceQuote: string | null;
	/**
	 * The seats a Pro checkout would bill it for today: its billable members, at least one
	 * (`proOrderSeats`) — the quantity the checkout session is created with.
	 */
	seats: number;
	/** The payer facts already declared on it, for the address step; null when none are. */
	payer: { capacity: PayerCapacity; country: string; state: string | null } | null;
}

/** What the modal needs: the organizations, Pro's included minutes, and the card-less trial if offered. */
export interface StartProView {
	orgs: StartProOrg[];
	includedMinutes: number;
	/** The account's one card-less trial, in days, while it still holds it; null otherwise. */
	trialDays: number | null;
	/**
	 * Why paying by card cannot start on this deployment, in the person's words; null when it can.
	 * While it is set the modal offers no way to pay now, only the trial (if any) and this sentence.
	 */
	cardCheckoutRefusal: string | null;
}

/** Pro's price for one organization: the currency, the list price, and whether it is shown with VAT. */
export interface StartProPrice {
	currency: SupportedCurrency;
	/** As {@link StartProOrg.priceCents}: null when nothing is chargeable in `currency`. */
	priceCents: number | null;
	consumerPrice: boolean;
	/** As {@link StartProOrg.priceQuote}. */
	priceQuote: string | null;
	/** As {@link StartProOrg.seats}. */
	seats: number;
}

/**
 * The person's organizations for the "Start Pro" modal, each with the reason it cannot be chosen, if
 * any, and Pro's price in the currency it would be billed in. Reads only; an organization the person
 * is not a member of is never listed. Ordered by when the person joined, the first one first.
 */
export async function readStartPro(): Promise<StartProView> {
	const viewer = await getViewer();
	if (!viewer) throw new UnauthorizedError();
	const memberships = await getServiceDb()
		.select({ id: organization.id, slug: organization.slug, name: organization.name })
		.from(member)
		.innerJoin(organization, eq(organization.id, member.organizationId))
		.where(and(eq(member.userId, viewer.id), eq(member.status, "active")))
		.orderBy(asc(member.createdAt));
	const live = await getPlanPrice("pro");
	const orgs = await Promise.all(
		memberships.flatMap((row) => (row.slug ? [describeOrg({ id: row.id, slug: row.slug, name: row.name }, live)] : [])),
	);
	const trialDays = await getProOffer().then(
		(offer) => (offer.kind === "trial" ? (offer.trialDays ?? null) : null),
		() => null,
	);
	return {
		orgs,
		includedMinutes: planQuotas("pro").includedRunnerMinutes,
		trialDays,
		cardCheckoutRefusal: directCardCheckoutEnabled() ? null : await localizeForRequest(DIRECT_CARD_CHECKOUT_REFUSED_MESSAGE),
	};
}

/**
 * Whether the person may buy for this organization: the same `manage_billing` decision the purchase
 * actions enforce, asked of the policy rather than read off the role name, so a custom role that
 * carries it is offered the purchase. Any refusal reads as "may not"; the purchase re-asks anyway.
 */
async function mayManageBilling(orgId: string): Promise<boolean> {
	try {
		await authorizeInOrg("manage_billing", { type: "billing" }, orgId);
		return true;
	} catch (err) {
		if (!(err instanceof ForbiddenError)) log.warn("start_pro.authz_unreadable", { orgId, error: String(err) });
		return false;
	}
}

/** One membership as the modal lists it: why it is blocked, and the price it would pay. */
async function describeOrg(row: { id: string; slug: string; name: string }, live: LivePlanPrice): Promise<StartProOrg> {
	const [standing, billing, mayBuy, billable] = await Promise.all([
		getOrgPlanStanding(row.id),
		getOrgBilling(row.id),
		mayManageBilling(row.id),
		countBillableSeats(row.id),
	]);
	const currency = await displaySaleCurrency(billing, billing?.billingCountry);
	let blocked: StartProBlock | null = null;
	if (standing.inForce && standing.plan !== "community") {
		blocked = { kind: "plan", plan: planMeta(standing.plan).name };
	} else if (!mayBuy) {
		blocked = { kind: "not-owner", owner: await ownerName(row.id) };
	}
	const quote = proQuote(live, currency, billing);
	if (!blocked && !quote) blocked = { kind: "unpriced", currency };
	// Only to someone who may buy: nobody else's browser has a use for the payer facts.
	const payer = mayBuy ? declaredPayer(billing) : null;
	return {
		id: row.id,
		slug: row.slug,
		name: row.name,
		blocked,
		currency,
		priceCents: quote?.amount.minor ?? null,
		consumerPrice: isEuConsumer(payer),
		priceQuote: quote?.priceQuote ?? null,
		seats: proOrderSeats(billable),
		payer,
	};
}

/** Pro's price for an organization as its billing row now stands: the charge's currency and VAT basis. */
async function priceFor(orgId: string): Promise<StartProPrice> {
	const [billing, live, billable] = await Promise.all([
		getOrgBilling(orgId),
		getPlanPrice("pro"),
		countBillableSeats(orgId),
	]);
	const currency = await displaySaleCurrency(billing, billing?.billingCountry);
	const quote = proQuote(live, currency, billing);
	return {
		currency,
		priceCents: quote?.amount.minor ?? null,
		consumerPrice: isEuConsumer(declaredPayer(billing)),
		priceQuote: quote?.priceQuote ?? null,
		seats: proOrderSeats(billable),
	};
}

/**
 * What a Pro purchase on this organization would charge per seat in `currency` — `saleSeatQuote`, the
 * one call the Billing plan card reads too, with Stripe as the seller when it is configured and the
 * organization is not routed to Paddle. Null when nothing is chargeable in that currency.
 */
function proQuote(
	live: LivePlanPrice,
	currency: SupportedCurrency,
	billing: Parameters<typeof providerForOrg>[0],
): SeatQuote | null {
	return saleSeatQuote(live, "pro", currency, isStripeConfigured() && providerForOrg(billing) !== "paddle");
}

/** Whether declared payer facts are an EU consumer's: the one buyer shown a price with VAT. */
function isEuConsumer(payer: StartProOrg["payer"]): boolean {
	return payer?.capacity === "consumer" && EU_MEMBER_STATES.includes(payer.country);
}

/** The declared capacity and country on a billing row, when both are there. */
function declaredPayer(
	billing: { payerCapacity: string | null; billingCountry: string | null; billingState: string | null } | null,
): StartProOrg["payer"] {
	const capacity = billing?.payerCapacity;
	const country = billing?.billingCountry;
	if ((capacity !== "consumer" && capacity !== "organization") || !country) return null;
	return { capacity, country, state: billing?.billingState ?? null };
}

/** The name of the organization's first owner, or null when it has none or the owner has no name. */
async function ownerName(orgId: string): Promise<string | null> {
	const [owner] = await getServiceDb()
		.select({ name: user.name })
		.from(member)
		.innerJoin(user, eq(user.id, member.userId))
		.where(and(eq(member.organizationId, orgId), eq(member.role, "owner")))
		.orderBy(asc(member.createdAt))
		.limit(1);
	return owner?.name?.trim() || null;
}

/** What the modal (or `/start`) asks for: Pro on one organization, by checkout or by the trial. */
const startProInput = z.object({
	orgId: z.string().uuid(),
	/** `trial` starts the account's card-less trial; `checkout` opens Stripe Checkout. */
	via: z.enum(["checkout", "trial"]),
	/** The billing address, from the address step; the checkout validates it again. */
	billingAddress: orderBillingAddressSchema.optional(),
	/** A consumer's immediate-start request and acknowledgement, from the address step. */
	immediateStart: immediateStartConsentSchema.optional(),
	/** The currency the pricing page showed (`?currency=`), checked against Stripe by the checkout. */
	shownCurrency: z.string().max(8).optional(),
	/**
	 * The quote of the price the modal showed ({@link StartProPrice.priceQuote}); required, and a quote
	 * that is not the sale's now is refused (`price-changed`). `/start`, which shows no price and sends
	 * the browser to Stripe's page, passes `SERVER_STARTED_SALE`, which no browser can send.
	 */
	priceQuote: z.union([
		z.string().max(200),
		z.null(),
		z.custom<typeof SERVER_STARTED_SALE>((value) => value === SERVER_STARTED_SALE),
	]),
	/**
	 * The seats the modal quoted ({@link StartProPrice.seats}). A checkout bills the org's billable seats
	 * as they are NOW; when that differs from the quote, nothing is bought and the modal is shown the new
	 * order (`price-changed`). Omitted by `/start`, which quotes nothing.
	 */
	seats: z.number().int().min(1).max(100_000).optional(),
});

/** What {@link startProFor} hands back: where to go next, or what to show in place. */
export type StartProOutcome =
	/** Checkout is open: send the browser here. */
	| { kind: "checkout"; url: string }
	/** The trial started; the billing page shows it. */
	| { kind: "trial-started"; slug: string }
	/** The current terms are not accepted yet: the accept-terms page comes first. */
	| { kind: "terms" }
	/** The payer facts are missing or incomplete: the declaration step is next. */
	| { kind: "needs-payer"; message: string }
	/** Checkout needs the billing address (or a consumer's immediate-start consent) first. */
	| { kind: "needs-address"; message: string }
	/** The purchase gate refused, for a reason the person can read; the plan is unchanged. */
	| { kind: "refused"; reason: PaidConversionRefusal; message: string }
	/** The price changed since the modal showed it: nothing was bought; `price` is the one on sale now. */
	| { kind: "price-changed"; message: string; price: StartProPrice }
	/** Pro cannot be sold right now (the operator has been told): nothing was bought. */
	| { kind: "unavailable"; message: string };

/** The gate refusals a declaration answers: the modal sends these back to the payer step. */
const PAYER_REASONS: ReadonlySet<PaidConversionRefusal> = new Set([
	"capacity_not_declared",
	"billing_country_missing",
	"vat_status_not_declared",
	"state_missing",
]);

/**
 * Starts Pro on one organization: opens Stripe Checkout, or starts the account's card-less trial.
 *
 * The organization is NAMED and made the session's active one first (`setActiveOrganization` checks
 * membership), then the purchase runs on the actor the request resolves to — and refuses unless that is
 * the named organization. On the modal that is always so (it lives on the chosen organization's own
 * address); on `/start`, which names no organization, the session is the only answer, and it was just
 * set. So a purchase can never land on an organization other than the one the person chose.
 *
 * Every refusal the person can act on comes back as a value with its reason: the terms, the payer
 * facts, the billing address, and the gate's own sentence. Anything else is an unexpected failure
 * (logged, shown as "Checkout didn't open"), never a raw error message.
 */
export async function startProFor(raw: z.input<typeof startProInput>): Promise<ActionResult<StartProOutcome>> {
	return defineAction({ input: startProInput, run: ({ input }) => runStartPro(input) })(raw);
}

/** The body of {@link startProFor}, on parsed input. */
async function runStartPro(input: z.output<typeof startProInput>): Promise<StartProOutcome> {
	const userId = await getOwner();
	if (!userId) throw new UnauthorizedError();
	try {
		await setActiveOrganization(input.orgId);
	} catch (err) {
		if (err instanceof NotOrgMemberError) throw new ActionRefusal("not-found", sentence("startProNotMember"));
		throw err;
	}
	const actor = await currentActor();
	if (actor.orgId !== input.orgId) {
		// The page names another organization than the one chosen: buy nothing on either.
		throw new ActionRefusal("conflict", sentence("startProWrongOrg"));
	}
	try {
		if (input.via === "trial") {
			const refused = await startProTrial({ orgId: input.orgId, priceQuote: input.priceQuote });
			if (refused) {
				// Already in the request's language (billing.ts `saleRefusal`).
				if ("priceChanged" in refused) return priceChanged(input.orgId, refused.error);
				return { kind: "unavailable", message: refused.error };
			}
			const [row] = await getServiceDb()
				.select({ slug: organization.slug })
				.from(organization)
				.where(eq(organization.id, input.orgId))
				.limit(1);
			return { kind: "trial-started", slug: row?.slug ?? "" };
		}
		if (input.seats !== undefined && input.seats !== proOrderSeats(await countBillableSeats(input.orgId))) {
			// The modal quoted another seat count than checkout would bill: buy nothing, show the new one.
			return priceChanged(input.orgId, await localizeForRequest(sentence("startProSeatsChanged")));
		}
		const shown = input.shownCurrency ? asSupportedCurrency(input.shownCurrency.toLowerCase()) : null;
		const { url } = await createCheckoutSession("pro", {
			billingAddress: input.billingAddress,
			immediateStart: input.immediateStart,
			priceQuote: input.priceQuote,
			// The modal's Pay now is charged today; only `/start` (the public "Start free trial", which shows
			// no price and hands the browser to Stripe's page) keeps the free first month on the card.
			start: input.priceQuote === SERVER_STARTED_SALE ? "first-month-free" : "pay-now",
			...(shown ? { shownCurrency: shown } : {}),
		});
		return { kind: "checkout", url };
	} catch (err) {
		// In-process, so the classes survive: no action boundary sits between here and the gate.
		if (err instanceof SaleRefusedError) {
			const message = await localizeForRequest(err.message);
			if (err instanceof PriceChangedError) return priceChanged(input.orgId, message);
			return { kind: "unavailable", message };
		}
		if (err instanceof PaidConversionNotAllowedError) {
			if (err.reason === "terms_not_accepted") return { kind: "terms" };
			const message = await localizeForRequest(err.message);
			if (PAYER_REASONS.has(err.reason)) return { kind: "needs-payer", message };
			return { kind: "refused", reason: err.reason, message };
		}
		if (err instanceof PaidOrderRefusedError) {
			return { kind: "needs-address", message: await localizeForRequest(err.message) };
		}
		if (err instanceof DirectCardCheckoutRefusedError) {
			// Card checkout is not switched on here: retrying cannot help, so say so.
			throw new ActionRefusal("conflict", await localizeForRequest(err.message));
		}
		if (err instanceof PurchaseRefusedError) {
			// A refusal written for the person (a trial already used, a purchase already in progress):
			// shown in place, in their words, rather than as "Checkout didn't open".
			throw new ActionRefusal("conflict", await localizeForRequest(err.message));
		}
		log.warn("start_pro.failed", { orgId: input.orgId, via: input.via, error: String(err) });
		throw err;
	}
}

/**
 * The answer to a purchase refused on its price: the price on sale now, for the person to review and
 * buy at. When that price carries no quote either (Stripe unread, or a figure only the catalog states),
 * no purchase from the modal can succeed, so it is `unavailable` and the operator is told, rather than
 * the same figure offered again as a new one.
 */
async function priceChanged(orgId: string, message: string): Promise<StartProOutcome> {
	const price = await priceFor(orgId);
	if (price.priceQuote !== null) return { kind: "price-changed", message, price };
	await alertOperator({
		title: "Pro cannot be priced for sale",
		subject: { type: "price", id: "pro" },
		summary:
			"The Start Pro modal has no Stripe-stated price to show for Pro (the price lookup failed, or the Price lacks a currency option), so purchases from it are refused. Re-run stripe:setup or check the Stripe Price.",
		once: `start-pro-unpriced:${new Date().toISOString().slice(0, 10)}`,
	});
	return { kind: "unavailable", message: await localizeForRequest(SALE_UNAVAILABLE) };
}

/** What {@link declareStartProPayer} hands back: declared, or why not, where the modal shows it. */
export type StartProDeclaration =
	/**
	 * Recorded, and the purchase gate would sell to this payer: try the purchase again. `price` is Pro's
	 * price as the declared facts now decide it (the currency follows the declared country, the VAT
	 * basis the declared capacity), so the modal shows what the charge will be before it is made.
	 */
	| { kind: "declared"; price: StartProPrice }
	/** The EU VAT register does not list the VAT number: shown under the VAT field. */
	| { kind: "vat-refused"; message: string }
	/** Recorded, but the purchase gate refuses this payer, in its own words. */
	| { kind: "refused"; reason: PaidConversionRefusal; message: string };

/**
 * Records the payer facts on the chosen organization (`declarePayer`, which authorises
 * `manage_billing` there) and asks the purchase gate whether it would now sell. A VAT number the EU
 * register does not list comes back as a value, so the modal can say so under the field instead of
 * as a generic failure.
 */
export async function declareStartProPayer(
	facts: DeclarePayerInput,
	opts: { orgId: string },
): Promise<ActionResult<StartProDeclaration>> {
	return defineAction({
		input: z.object({ orgId: z.string().uuid() }),
		run: async ({ input }): Promise<StartProDeclaration> => {
			try {
				await declarePayer(facts, { orgId: input.orgId });
			} catch (err) {
				if (err instanceof VatNumberRefusedError) {
					return { kind: "vat-refused", message: await localizeForRequest(err.message) };
				}
				throw err;
			}
			const verdict = await payerConversionStatus(facts);
			if (!verdict.allowed) return { kind: "refused", reason: verdict.reason, message: verdict.message };
			return { kind: "declared", price: await priceFor(input.orgId) };
		},
	})(opts);
}
