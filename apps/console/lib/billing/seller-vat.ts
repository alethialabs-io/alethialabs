// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Whether Alethia SELLS as a VAT-registered supplier right now — THE commerce switch the console
// reads, derived instead of typed (paid go-live, 2027).
//
// TWO DIFFERENT FACTS used to share one name. The company IS registered under ЗДДС чл. 100, ал. 1 from
// `LEGAL_ENTITY.vatRegisteredFrom` (01.12.2026), and the фактура already follows that date
// (factura/vat-treatment.ts `registeredOn`). What `LEGAL_ENTITY.vatRegistered` decided in the console
// was something else: whether a SALE is made as a registered supplier — whether an EU business with a
// VAT number is sold to (reverse charge) or routed to the complimentary Early Access grant, whether an
// EU VAT number may be recorded on a Stripe customer, and whether Early Access still takes requests.
// Those answers are only true while a sale can actually be taken, and the paid launch is held until
// it is opened by configuration (ruling of 31 Dec 2026: no sale date is set or announced).
//
// So the switch is the conjunction of the two facts that make it true, and nothing typed by hand:
//   1. the registration is in effect today (Sofia calendar day ≥ `vatRegisteredFrom`), and
//   2. a LIVE direct sale is configured (`directCardCheckoutConfigured`: STRIPE_CARD_CHECKOUT=1, a
//      well-formed NRA_ESHOP_NUMBER that equals the published one, STRIPE_TAX_ENABLED=true, and a first
//      sale day set in `DIRECT_SALE_OPENS_ON` that has come in Sofia — there is no default day, so
//      while it is unset every answer here stays the unregistered-seller one).
// The Stripe TEST-mode waiver is deliberately NOT a live configuration, so every sandbox env and the
// release gate keep behaving as an unregistered seller, exactly as they did while the constant was
// `false`. The go-live is therefore configuration only: the one status that opens the card checkout
// also switches these answers, at the same instant (the set first sale day's Sofia midnight, or the
// deploy that completes the keys and sets the day, whichever is later), never one without the other.
//
// `LEGAL_ENTITY.vatRegistered` stays in @repo/legal (`false`) for the package's own readers — the
// PAID_MARKETS-era launch status (launch.ts) and vat-treatment.ts's fallback for an entity record with
// no registration date — and the console no longer reads it for a commerce decision
// (tests/lib/billing/seller-vat.test.ts fails if it does).

import { registeredOn, supplierVatProfile } from "@/lib/billing/factura/vat-treatment";
import { directCardCheckoutConfigured } from "@/lib/billing/provider/direct-card";

type Env = Readonly<Record<string, string | undefined>>;

/** The calendar day of `now` in Sofia, as YYYY-MM-DD — the day the registration date is compared with. */
function sofiaCalendarDay(now: Date): string {
	return new Intl.DateTimeFormat("en-CA", {
		timeZone: "Europe/Sofia",
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
	}).format(now);
}

/**
 * Whether sales are made as a VAT-registered supplier on this deployment right now: the registration
 * is in effect on today's Sofia calendar day AND a live direct card sale is configured. See the file
 * header. Read at call time, so a deploy's environment change takes effect without a rebuild.
 *
 * @param env the environment; `process.env` in production.
 * @param now the instant asked about; the server clock in production.
 */
export function sellerVatRegistered(env: Env = process.env, now: Date = new Date()): boolean {
	if (!registeredOn(supplierVatProfile(), sofiaCalendarDay(now))) return false;
	return directCardCheckoutConfigured(env, now);
}
