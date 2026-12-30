// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The marker a server-started sale passes in place of a shown price's quote (lib/billing/sale-prices.ts,
// `bindQuote`). Its own module, with no imports, so a server page or action can name it without loading
// the Stripe client.

/**
 * The marker of a sale started by the server with no price shown by a sheet: the hosted Checkout `/start`
 * opens straight away (`startProFor`; the page shows no price, and Stripe's page shows the Prices it
 * charges). A Symbol cannot cross the server-action boundary, so no browser can send it: every
 * client-callable purchase is bound.
 *
 * A third route is unbound without this marker: a trial on a Paddle-routed organization
 * (`startProTrial`'s `rail === "paddle"` branch) is a local grant with no provider Price, so it returns
 * before any quote is read, whatever quote it was sent.
 */
export const SERVER_STARTED_SALE: unique symbol = Symbol("server-started sale");

/**
 * What a purchase passes for the price the buyer was shown: the sheet's quote (`string`), `null` when the
 * sheet showed the catalog's fallback figure, or {@link SERVER_STARTED_SALE} for a sale no sheet priced.
 */
export type QuoteBinding = string | null | typeof SERVER_STARTED_SALE;
