// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
"use client";

// next-themes' provider, made correct at first paint on the one render path its script cannot reach.
//
// next-themes sets the theme class twice: an inline <script> in the server's HTML, which runs before
// the first paint, and a passive effect after hydration. That covers every page whose HTML the server
// renders. It does not cover a page the browser gets as Next's empty error shell
// (`<html id="__next_error__">`) and React then builds entirely on the client. An organization
// address that does not resolve is one: `[org]/layout.tsx` throws `notFound()` while the document is
// still being rendered, so the server sends the shell and the client renders the org 404 itself
// (page look round 4, 2027-01-01: stored dark, painted light, dark class ~280 ms later). There:
//
// - React never executes a <script> it creates on the client, so the no-flash script is dead; and
// - next-themes' own effect is passive, so it runs only AFTER the browser has painted the light page.
//
// So this wrapper applies the stored theme in a LAYOUT effect, which React runs after it has written
// the DOM and before the browser paints it. On a hydrated page the inline script already set the same
// class, and this sets it again, unchanged. It runs once, on mount; every later change is next-themes'.
//
// The script itself is asked for as `text/plain` when it renders on the client: a client-created
// script never runs anyway, and React exempts a non-JavaScript type from its "Encountered a script
// tag" warning (`isScriptDataBlock`). The server's HTML still carries `text/javascript`, so the script
// still runs before paint wherever there is server HTML. The type differing between the two renders is
// no hydration mismatch: next-themes puts `suppressHydrationWarning` on the script.

import { ThemeProvider as NextThemesProvider } from "next-themes";
import { type ComponentProps, useLayoutEffect } from "react";

type ThemeProviderProps = ComponentProps<typeof NextThemesProvider>;

/** The two themes a browser's `color-scheme` understands; next-themes sets it only for these. */
const COLOR_SCHEMES = ["light", "dark"];

/**
 * Applies the stored theme to `<html>` exactly as next-themes' inline script does for the same
 * props: the stored choice (else the default), `system` resolved through `prefers-color-scheme`,
 * written to the class list or the data attribute(s), plus `color-scheme` for light and dark.
 * A storage read that throws (a locked-down browser) leaves the page as it is, as the script does.
 */
export function applyStoredTheme(props: ThemeProviderProps): void {
	const enableSystem = props.enableSystem ?? true;
	const defaultTheme = props.defaultTheme ?? (enableSystem ? "system" : "light");
	const themes = props.themes ?? COLOR_SCHEMES;
	const attributes = props.attribute === undefined ? ["data-theme"] : Array.isArray(props.attribute) ? props.attribute : [props.attribute];
	let chosen: string;
	try {
		chosen = props.forcedTheme ?? window.localStorage.getItem(props.storageKey ?? "theme") ?? defaultTheme;
	} catch {
		return;
	}
	const theme = enableSystem && chosen === "system" ? (window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light") : chosen;
	const root = document.documentElement;
	const mapped = props.value?.[theme] ?? theme;
	for (const attribute of attributes) {
		if (attribute === "class") {
			root.classList.remove(...themes.map((name) => props.value?.[name] ?? name));
			root.classList.add(mapped);
		} else {
			root.setAttribute(attribute, mapped);
		}
	}
	if ((props.enableColorScheme ?? true) && COLOR_SCHEMES.includes(theme)) root.style.colorScheme = theme;
}

/** next-themes' `ThemeProvider`, with the stored theme applied before the first paint of a client-only render. */
export function ThemeProvider(props: ThemeProviderProps) {
	// Once, on mount, before paint. Deliberately no dependencies: after mount next-themes owns the class.
	// eslint-disable-next-line react-hooks/exhaustive-deps -- mount-only by design, see above
	useLayoutEffect(() => applyStoredTheme(props), []);
	return (
		<NextThemesProvider
			{...props}
			scriptProps={{ type: typeof window === "undefined" ? "text/javascript" : "text/plain" }}
		/>
	);
}
