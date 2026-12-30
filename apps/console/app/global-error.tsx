"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Catastrophic boundary — only renders when the ROOT layout itself fails, so it
// must supply its own <html>/<body> and cannot rely on the ThemeProvider. We
// re-declare the fonts + import globals.css so the branded ErrorState still styles
// correctly (defaults to the light token set; no theme class is applied here).
//
// Same route-error form as app/error.tsx (polish-wave spec §4, #7741). Support is a mail link:
// with the root layout down, no console page can be relied on to render.

import { useEffect, useState, useSyncExternalStore } from "react";
import { dateLocaleFor, type Locale, LOCALE_COOKIE, resolveLocale } from "@/i18n/locales";
// Only the four words this page shows, not the catalogue index: this is a client component on every
// route's first load, and `@/i18n/messages` would bundle every namespace in both languages.
import bgRouteError from "@/i18n/messages/bg/route-error.json";
import enRouteError from "@/i18n/messages/en/route-error.json";
import { consoleFontVariables } from "@repo/brand/console-fonts";
import { AlethiaMark } from "@repo/brand/lockup";
import { formatDate } from "@repo/format";
import { LEGAL_ENTITY } from "@repo/legal/entity";
import { ErrorState } from "@repo/ui/error-state";
import { Button } from "@repo/ui/button";
import { captureException } from "@/lib/analytics/track";
import "./globals.css";

/** Never changes: the language is read once, from what the browser already holds. */
function subscribeNever(): () => void {
	return () => {};
}

/**
 * The interface language without next-intl: this page replaces the root layout, so its provider is
 * gone. The same rule as `i18n/request.ts` — the language saved in account settings (`LOCALE_COOKIE`),
 * else, on the purchase path only, the browser's languages — read in the browser; the server render
 * (and its hydration) says English.
 */
function readBrowserLocale(): Locale {
	const cookie = document.cookie
		.split("; ")
		.find((part) => part.startsWith(`${LOCALE_COOKIE}=`))
		?.slice(LOCALE_COOKIE.length + 1);
	return resolveLocale(cookie, navigator.languages.join(","), window.location.pathname);
}

/** English, for the server render. */
function serverLocale(): Locale {
	return "en";
}

/** The root-layout failure page: its own document, the route-error form, retry and support. */
export default function GlobalError({
	error,
	reset,
}: {
	error: Error & { digest?: string };
	reset: () => void;
}) {
	// The instant the boundary first rendered, reported in UTC on the `ref` line.
	const [at] = useState(() => new Date());
	const locale = useSyncExternalStore(subscribeNever, readBrowserLocale, serverLocale);
	const t = locale === "bg" ? bgRouteError : enRouteError;

	useEffect(() => {
		console.error("[global] root error:", error.digest ?? error.message, error);
		captureException(error, { boundary: "global", digest: error.digest });
	}, [error]);

	return (
		// The font variables on <html>, as in app/layout.tsx: the tokens resolve there.
		<html lang={locale} className={consoleFontVariables}>
			<body className="antialiased">
				<ErrorState
					fullPage
					// The hollow dot is the brand's "failed" shape: the mark's point, drawn as a ring.
					mark={<AlethiaMark className="[&_circle]:fill-none [&_circle]:stroke-current [&_circle]:[stroke-width:1.6]" />}
					title={t.brokeTitle}
					description={t.brokeDescription}
					actions={
						<>
							<Button size="sm" onClick={reset}>
								{t.tryAgain}
							</Button>
							<Button
								size="sm"
								variant="outline"
								nativeButton={false}
								render={<a href={`mailto:${LEGAL_ENTITY.supportEmail}`} />}
							>
								{t.contactSupport}
							</Button>
							<span
								suppressHydrationWarning
								className="basis-full select-all font-mono text-ui-xs text-text-tertiary"
							>
								{error.digest ? `ref ${error.digest} · ` : ""}
								{formatDate(at, "datetime", "UTC", dateLocaleFor(locale))} UTC
							</span>
						</>
					}
				/>
			</body>
		</html>
	);
}
