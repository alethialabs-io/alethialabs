// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import type { Metadata } from "next";
import "@xyflow/react/dist/style.css";
import { PublicEnvScript } from "next-runtime-env";
import { brandFontVariables } from "@repo/brand/fonts";
import { ThemeProvider } from "next-themes";
import { Toaster } from "@repo/ui/sonner";
import { Providers } from "./providers";
import "./globals.css";

const SITE_DESCRIPTION =
	"Configure multi-cloud infrastructure in the browser. Deploy from the terminal.";

export const metadata: Metadata = {
	metadataBase: new URL("https://alethialabs.io"),
	title: {
		default: "Alethia",
		template: "%s — Alethia",
	},
	description: SITE_DESCRIPTION,
	applicationName: "Alethia",
	openGraph: {
		title: "Alethia",
		description: SITE_DESCRIPTION,
		url: "/",
		siteName: "Alethia",
		type: "website",
	},
	twitter: {
		card: "summary_large_image",
		title: "Alethia",
		description: SITE_DESCRIPTION,
	},
};

export default function RootLayout({
	children,
}: Readonly<{
	children: React.ReactNode;
}>) {
	return (
		<html lang="en" suppressHydrationWarning>
			<head>
				<PublicEnvScript />
			</head>
			<body
				className={`${brandFontVariables} antialiased`}
			>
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
					<Providers>{children}</Providers>
					{/* Bottom-center keeps toasts clear of the bottom-right floating chrome (setup
					    guide card + assistant button) without a brittle fixed offset. Sonner already
					    sits above everything (z-index ~1e9), so this is purely positional. */}
					<Toaster position="bottom-center" closeButton />
				</ThemeProvider>
			</body>
		</html>
	);
}
