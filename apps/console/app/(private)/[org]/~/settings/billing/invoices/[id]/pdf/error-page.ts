// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The invoice PDF route's failure answer (CON-L3, R6 F-08). The route is read in two places that
// both RENDER whatever comes back: the preview dialog's iframe, and the browser tab a "Download PDF"
// click navigates. It used to answer every failure with JSON, so a person saw
// `{"error":"Forbidden"}` printed in the preview. It now answers a small, self-contained HTML page
// with one sentence, and the status code is unchanged, so anything that reads the status still
// gets the same answer it always did.
//
// Self-contained on purpose: the page renders inside an iframe with none of the console's CSS, so
// it carries its own minimal style and uses the system font, in both colour schemes. Every string
// it prints is one of the fixed catalogue sentences (`billingSettings.pdfError`), escaped; nothing
// from the request or the database reaches the markup — the request only picks the language.

import { getLocale, getTranslations } from "next-intl/server";
import type { Locale } from "@/i18n/locales";

/** Why the route could not serve a PDF. */
export type InvoicePdfFailure =
	| "signed-out"
	| "forbidden"
	| "not-found"
	| "being-issued"
	| "unavailable";

/**
 * The status, and the `billingSettings.pdfError` keys of the title and the sentence, for each
 * failure. The sentences are translated into the requester's interface language (the saved setting,
 * else `Accept-Language` on the purchase path) when the page is built.
 */
const FAILURES = {
	"signed-out": { status: 401, title: "signedOutTitle", body: "signedOutBody" },
	forbidden: { status: 403, title: "forbiddenTitle", body: "forbiddenBody" },
	"not-found": { status: 404, title: "notFoundTitle", body: "notFoundBody" },
	// No stored фактура yet (EA-7b, #7338). The payment went through; the invoice document is
	// pending and the operator has been alerted. Still 404, because the PDF does not exist yet,
	// and the route never substitutes Stripe's hosted invoice for it.
	"being-issued": { status: 404, title: "beingIssuedTitle", body: "beingIssuedBody" },
	unavailable: { status: 503, title: "unavailableTitle", body: "unavailableBody" },
} as const satisfies Record<InvoicePdfFailure, { status: number; title: string; body: string }>;

/** The words one failure page prints, already in the interface language. */
type InvoicePdfErrorCopy = { title: string; body: string };

/**
 * Escapes the characters that can open markup in element text, so a translated sentence can never
 * become markup. Quotes are left as they are: the sentences are only ever element text, never an
 * attribute value, and an apostrophe ("Couldn't") must read as one.
 */
function escapeHtml(text: string): string {
	return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** The HTML page a failure renders as, in `lang`. Exported for the route's tests. */
export function invoicePdfErrorHtml(
	failure: InvoicePdfFailure,
	copy: InvoicePdfErrorCopy,
	lang: Locale,
): string {
	const title = escapeHtml(copy.title);
	const body = escapeHtml(copy.body);
	return `<!doctype html>
<html lang="${lang}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>${title}</title>
<style>
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;font-family:system-ui,-apple-system,sans-serif;background:Canvas;color:CanvasText}
main{max-width:28rem;padding:1.5rem;text-align:center}
.t{margin:0 0 .5rem;font-size:1rem;font-weight:600}
.b{margin:0;font-size:.875rem;line-height:1.5}
</style>
</head>
<body>
<main data-invoice-pdf-error="${failure}">
<p class="t">${title}</p>
<p class="b">${body}</p>
</main>
</body>
</html>`;
}

/**
 * The route's failure response: the HTML page, in the requester's interface language, under the
 * failure's status code.
 */
export async function invoicePdfError(failure: InvoicePdfFailure): Promise<Response> {
	const [t, locale] = await Promise.all([getTranslations("billingSettings.pdfError"), getLocale()]);
	const { status, title, body } = FAILURES[failure];
	return new Response(invoicePdfErrorHtml(failure, { title: t(title), body: t(body) }, locale), {
		status,
		headers: {
			"Content-Type": "text/html; charset=utf-8",
			"Cache-Control": "private, no-store",
		},
	});
}
