// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
"use client";

// next-themes' provider, with its no-flash script marked as a data block once it renders on the client.
//
// The provider renders an inline <script> that sets the theme class before the first paint. That
// script only matters in the server's HTML. When React builds the tree on the client instead of
// hydrating it — a 404 under an address nothing serves is one such render — it creates the element
// itself and logs "Encountered a script tag while rendering React component" (page look 2026-12-31).
// React exempts a script whose type is not JavaScript (`isScriptDataBlock`), and a client-created
// script never runs anyway, so the client render asks for `text/plain`. The server's HTML still
// carries `text/javascript`, so the theme is still set before paint. The type differing between the
// two renders is no hydration mismatch: next-themes puts `suppressHydrationWarning` on the script.

import { ThemeProvider as NextThemesProvider } from "next-themes";
import type { ComponentProps } from "react";

/** next-themes' `ThemeProvider`, whose inline script is inert (and unwarned) when rendered on the client. */
export function ThemeProvider(props: ComponentProps<typeof NextThemesProvider>) {
	return (
		<NextThemesProvider
			{...props}
			scriptProps={{ type: typeof window === "undefined" ? "text/javascript" : "text/plain" }}
		/>
	);
}
