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
import { headers } from "next/headers";
import { z } from "zod";
import { createCheckoutSession, getProOffer, startProTrial } from "@/app/server/actions/billing";
import { setActiveOrganization } from "@/app/server/actions/workspace";
import { defineAction } from "@/lib/actions/define-action";
import { ActionRefusal, type ActionResult } from "@/lib/actions/result";
import { NotOrgMemberError, UnauthorizedError } from "@/lib/auth/errors";
import { deduceBillingCountry } from "@/lib/auth/onboarding";
import { getOwner, getViewer } from "@/lib/auth/owner";
import { currentActor } from "@/lib/authz/guard";
import { type PaidConversionRefusal, PaidConversionNotAllowedError } from "@/lib/billing/eligibility";
import { immediateStartConsentSchema } from "@/lib/billing/immediate-start";
import { orderBillingAddressSchema, PaidOrderRefusedError } from "@/lib/billing/paid-order";
import { planQuotas } from "@/lib/billing/plan";
import { getOrgBilling, getOrgPlanStanding } from "@/lib/billing/queries";
import { getServiceDb } from "@/lib/db";
import { member, organization, user } from "@/lib/db/schema";
import { localizeForRequest } from "@/lib/i18n/request-sentences";
import { log } from "@/lib/observability/log";
import type { PayerCapacity } from "@repo/legal/commerce";
import { sentence } from "@/i18n/sentences";
import {
	asSupportedCurrency,
	planMeta,
	planUnitAmountCents,
	resolveCurrency,
	type SupportedCurrency,
} from "@repo/plan-catalog";

/** Why an organization cannot be chosen in the modal, or null when it can. */
export type StartProBlock =
	/** Already on a paid plan, named as the catalogue names it ("Enterprise"). */
	| { kind: "plan"; plan: string }
	/** The person is not its owner; `owner` names one who is, when there is one. */
	| { kind: "not-owner"; owner: string | null };

/** One organization the person belongs to, as the modal lists it. */
export interface StartProOrg {
	id: string;
	slug: string;
	name: string;
	blocked: StartProBlock | null;
	/** The currency Pro is sold to this organization in: its declared country's, else the request's. */
	currency: SupportedCurrency;
	/** Pro's price per seat a month in that currency, in minor units, from the plan catalogue. */
	priceCents: number;
	/** The payer facts already declared on it, for the address step; null when none are. */
	payer: { capacity: PayerCapacity; country: string; state: string | null } | null;
}

/** What the modal needs: the organizations, Pro's included minutes, and the card-less trial if offered. */
export interface StartProView {
	orgs: StartProOrg[];
	includedMinutes: number;
	/** The account's one card-less trial, in days, while it still holds it; null otherwise. */
	trialDays: number | null;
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
		.select({ id: organization.id, slug: organization.slug, name: organization.name, role: member.role })
		.from(member)
		.innerJoin(organization, eq(organization.id, member.organizationId))
		.where(and(eq(member.userId, viewer.id), eq(member.status, "active")))
		.orderBy(asc(member.createdAt));
	const h = await headers();
	const orgs = await Promise.all(
		memberships.flatMap((row) =>
			row.slug
				? [
						describeOrg({ id: row.id, slug: row.slug, name: row.name, role: row.role }, {
							geoCountry: h.get("cf-ipcountry"),
							email: viewer.email,
							acceptLanguage: h.get("accept-language"),
						}),
					]
				: [],
		),
	);
	const offer = await getProOffer().catch(() => ({ kind: "none" as const, trialDays: undefined }));
	return {
		orgs,
		includedMinutes: planQuotas("pro").includedRunnerMinutes,
		trialDays: offer.kind === "trial" ? (offer.trialDays ?? null) : null,
	};
}

/** The request's evidence for a billing country, used only when the organization declared none. */
interface CountryHints {
	geoCountry: string | null;
	email: string | null;
	acceptLanguage: string | null;
}

/** One membership as the modal lists it: why it is blocked, and the price it would pay. */
async function describeOrg(
	row: { id: string; slug: string; name: string; role: string },
	hints: CountryHints,
): Promise<StartProOrg> {
	const [standing, billing] = await Promise.all([getOrgPlanStanding(row.id), getOrgBilling(row.id)]);
	const country = deduceBillingCountry({ declared: billing?.billingCountry, ...hints });
	const currency = resolveCurrency(country?.code ?? null);
	let blocked: StartProBlock | null = null;
	if (standing.inForce && standing.plan !== "community") {
		blocked = { kind: "plan", plan: planMeta(standing.plan).name };
	} else if (row.role !== "owner") {
		blocked = { kind: "not-owner", owner: await ownerName(row.id) };
	}
	return {
		id: row.id,
		slug: row.slug,
		name: row.name,
		blocked,
		currency,
		priceCents: planUnitAmountCents("pro", currency),
		// Only to its owner, the one person who can buy: a member's browser has no use for them.
		payer: row.role === "owner" ? declaredPayer(billing) : null,
	};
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

/** The name (else the address) of the organization's first owner, or null when it has none. */
async function ownerName(orgId: string): Promise<string | null> {
	const [owner] = await getServiceDb()
		.select({ name: user.name, email: user.email })
		.from(member)
		.innerJoin(user, eq(user.id, member.userId))
		.where(and(eq(member.organizationId, orgId), eq(member.role, "owner")))
		.orderBy(asc(member.createdAt))
		.limit(1);
	if (!owner) return null;
	return owner.name?.trim() || owner.email;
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
	| { kind: "refused"; reason: PaidConversionRefusal; message: string };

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
			await startProTrial({ orgId: input.orgId });
			const [row] = await getServiceDb()
				.select({ slug: organization.slug })
				.from(organization)
				.where(eq(organization.id, input.orgId))
				.limit(1);
			return { kind: "trial-started", slug: row?.slug ?? "" };
		}
		const shown = input.shownCurrency ? asSupportedCurrency(input.shownCurrency.toLowerCase()) : null;
		const { url } = await createCheckoutSession("pro", {
			billingAddress: input.billingAddress,
			immediateStart: input.immediateStart,
			...(shown ? { shownCurrency: shown } : {}),
		});
		return { kind: "checkout", url };
	} catch (err) {
		// In-process, so the classes survive: no action boundary sits between here and the gate.
		if (err instanceof PaidConversionNotAllowedError) {
			if (err.reason === "terms_not_accepted") return { kind: "terms" };
			const message = await localizeForRequest(err.message);
			if (PAYER_REASONS.has(err.reason)) return { kind: "needs-payer", message };
			return { kind: "refused", reason: err.reason, message };
		}
		if (err instanceof PaidOrderRefusedError) {
			return { kind: "needs-address", message: await localizeForRequest(err.message) };
		}
		log.warn("start_pro.failed", { orgId: input.orgId, via: input.via, error: String(err) });
		throw err;
	}
}
