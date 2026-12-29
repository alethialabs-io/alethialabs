// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The CONSOLE's faces: IBM Plex Sans for the interface and its headings, IBM Plex Mono for machine
// values (ids, digests, code, logs). The founder chose them on 2026-12-29 ("A · Graphite",
// management/design/design-system-directions-2026-12-29/directions/a.css): the system stays black and
// white, square and bracketed, and only the type changes. The docs and the marketing site keep
// `./fonts.ts` (Geist, Geist Mono, Space Grotesk) until their own design route is decided.
//
// A separate module on purpose. next/font emits an @font-face (and a preload) for every loader call
// in a module the route imports, so adding Plex to `./fonts.ts` would make the docs ship and preload
// it too, and adding Geist here would make the console preload a face it no longer sets.
//
// The files are IBM's own builds, byte-for-byte, from IBM's npm packages (@ibm/plex-sans-variable
// 1.0.0 and @ibm/plex-mono 2.5.0; checksums in ./fonts/README.md). Plex is SIL OFL 1.1 with the
// Reserved Font Name "Plex", so it may be redistributed only UNMODIFIED under that name: we ship
// IBM's `complete` files, not a subset of our own making. The complete files carry Cyrillic, so the
// Bulgarian routes are set in Plex as well, where the old Latin-only Geist subset fell back.
//
// The logo is not type: `[ Alethia · LABS ]` keeps its Space Grotesk wordmark and Geist Mono tag
// everywhere (`.ah-mark__alethia` / `.ah-mark__labs` in tokens.css read `--font-wordmark` and
// `--font-wordmark-tag`). Those two faces are loaded here under their usual variable names, without
// a preload: the console shows the full lockup only on the sign-in and error screens.

import localFont from "next/font/local";

/** IBM Plex Sans, variable weight 100–700 — the interface and heading face. Exposes `--font-plex-sans`. */
const plexSans = localFont({
	src: [{ path: "./fonts/ibm-plex-sans-var-roman.woff2", weight: "100 700", style: "normal" }],
	variable: "--font-plex-sans",
	display: "swap",
	adjustFontFallback: "Arial",
});

/**
 * IBM Plex Mono, 400/500/600 — machine values only. Exposes `--font-plex-mono`. Set at 97% of its
 * nominal size (`size-adjust`), the direction's `--mono-size-adjust`: Plex Mono runs slightly larger
 * than Plex Sans at the same font-size, so an id in a sentence would otherwise stand out of the line.
 */
const plexMono = localFont({
	src: [
		{ path: "./fonts/ibm-plex-mono-regular.woff2", weight: "400", style: "normal" },
		{ path: "./fonts/ibm-plex-mono-medium.woff2", weight: "500", style: "normal" },
		{ path: "./fonts/ibm-plex-mono-semibold.woff2", weight: "600", style: "normal" },
	],
	variable: "--font-plex-mono",
	display: "swap",
	adjustFontFallback: false,
	declarations: [{ prop: "size-adjust", value: "97%" }],
});

/** Space Grotesk — the logo's wordmark only. Exposes `--font-space-grotesk`. */
const wordmark = localFont({
	src: [{ path: "./fonts/space-grotesk-latin-wght-normal.woff2", weight: "400 700", style: "normal" }],
	variable: "--font-space-grotesk",
	display: "swap",
	preload: false,
	adjustFontFallback: "Arial",
	declarations: [{ prop: "unicode-range", value: "U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD" }],
});

/** Geist Mono — the logo's `LABS` tag only. Exposes `--font-geist-mono`. */
const wordmarkTag = localFont({
	src: [{ path: "./fonts/geist-mono-latin-wght-normal.woff2", weight: "100 900", style: "normal" }],
	variable: "--font-geist-mono",
	display: "swap",
	preload: false,
	adjustFontFallback: "Arial",
	declarations: [{ prop: "unicode-range", value: "U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD" }],
});

/**
 * The console's font variables, joined for the `<html>` element's `className`. On `<html>`, never
 * only `<body>`, for the reason `./fonts.ts` gives: the tokens resolve on `:root`.
 */
export const consoleFontVariables = `${plexSans.variable} ${plexMono.variable} ${wordmark.variable} ${wordmarkTag.variable}`;
