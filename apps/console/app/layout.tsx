// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import type { Metadata } from "next";
import "@xyflow/react/dist/style.css";
import { PublicEnvScript } from "next-runtime-env";
import { consoleFontVariables } from "@repo/brand/console-fonts";
import { NextIntlClientProvider } from "next-intl";
import { getLocale, getTranslations } from "next-intl/server";
import { ThemeProvider } from "@/components/providers/theme-provider";
import { Providers } from "./providers";
import "./globals.css";

/** The document's metadata; its description is in the request's interface language. */
export async function generateMetadata(): Promise<Metadata> {
	const t = await getTranslations("shell.site");
	const description = t("description");
	return {
		metadataBase: new URL("https://alethialabs.io"),
		title: {
			default: "Alethia",
			template: "%s — Alethia",
		},
		description,
		applicationName: "Alethia",
		openGraph: {
			title: "Alethia",
			description,
			url: "/",
			siteName: "Alethia",
			type: "website",
		},
		twitter: {
			card: "summary_large_image",
			title: "Alethia",
			description,
		},
	};
}

/**
 * The document shell: fonts, theme, the data layer, toasts — and the interface language. `lang`
 * follows the request's language (`i18n/request.ts`) so a screen reader reads Bulgarian copy with
 * Bulgarian pronunciation, and `NextIntlClientProvider` hands the same language and its messages
 * to client components.
 */
export default async function RootLayout({
	children,
}: Readonly<{
	children: React.ReactNode;
}>) {
	const locale = await getLocale();
	return (
		// The font variables go on <html>, not <body>. `app/globals.css` declares
		// `--font-sans: var(--font-plex-sans)` in `@theme inline`, which Tailwind emits on `:root`,
		// and Tailwind's preflight sets `html { font-family: var(--default-font-family, <system>) }`.
		// Both resolve ON <html>, so a variable defined only on <body> left them invalid and every
		// line of sans text fell back to the system font — in production, from launch until
		// 2026-12-29. `e2e/audit/typeface.ts` measures the computed face so it cannot regress quietly.
		<html lang={locale} className={consoleFontVariables} suppressHydrationWarning>
			<head>
				<PublicEnvScript />
			</head>
			<body className="antialiased">
				{/* `enableSystem` must stay on: the account menu offers a System option,
				    and with it off picking that option silently did nothing.

				    The default is `light`, for the whole console and matching apps/marketing,
				    apps/blog and the docs (maintainer ruling 2026-11-30: light by default
				    everywhere). It used to be `system`, so a first-time visitor on a dark-mode
				    OS landed in a dark console. Only the DEFAULT is light: the account-menu
				    toggle still pins Light, Dark or System, and anyone who already chose keeps
				    it, because localStorage wins. Keep the four surfaces on one default, or the
				    theme flips the moment a visitor crosses from the site into the login page. */}
				<ThemeProvider attribute="class" defaultTheme="light" enableSystem>
					<NextIntlClientProvider>
						<Providers>{children}</Providers>
					</NextIntlClientProvider>
				</ThemeProvider>
			</body>
		</html>
	);
}
