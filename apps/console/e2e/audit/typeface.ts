// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Is the console's text actually set in IBM Plex — Plex Sans for the interface, Plex Mono for
// machine values?
//
// WHY THIS EXISTS. From launch until 2026-12-29 the console's text was not in its brand face at all.
// `app/layout.tsx` put the next/font variables on <body>, while the tokens resolve `--font-sans` on
// `:root` and Tailwind's preflight sets the font on `html`. At <html> the variable did not exist yet,
// so the whole chain was invalid and every line of sans text fell back to the system font. Headings
// and `font-mono` read the variables directly, so the page LOOKED branded at a glance, every
// type-check and lint passed, and the defect shipped to production. Only a computed style can see it.
// The faces changed from Geist to Plex the same day (founder, "A · Graphite"); the guard now also
// asserts WHICH face, so a console quietly back on Geist fails as surely as one on the system font.
//
// WHAT IS MEASURED, without hard-coding next/font's generated family name: the value of
// `--font-plex-sans` wherever <body> sees it (empty = the variables are not on the page at all),
// against `font-family` as <body> COMPUTES it. They must be the same list, its first family must be
// a face the document has loaded, and that family must be the Plex loader's (next/font names a local
// family after the constant it is assigned to — `plexSans` in @repo/brand/console-fonts). The same
// three questions are asked of a `font-mono` probe against `--font-plex-mono`.

import type { Page } from "@playwright/test";

/** What the page's cascade did with one face. */
export interface FaceReading {
	/** The face's next/font variable as the element sees it — the family list, or "" when absent. */
	brandFace: string;
	/** The element's computed `font-family`. */
	computedFamily: string;
	/** Whether a face named by `brandFace`'s first family is loaded in `document.fonts`. */
	faceLoaded: boolean;
	/** Whether that first family is the IBM Plex loader's (its name carries "plex"). */
	isPlex: boolean;
	/** True only when the element computes the brand face, it is Plex, and it is loaded. */
	ok: boolean;
}

/** What the page's cascade did with the interface and the machine-value faces. */
export interface TypefaceReading {
	/** `<body>` against `--font-plex-sans`. */
	sans: FaceReading;
	/** A `font-mono` probe against `--font-plex-mono`. */
	mono: FaceReading;
	/** `--font-sans` at <html>, where the token resolves; "" is the 2026-12 defect. */
	tokenAtRoot: string;
	/** True only when both faces read ok. */
	ok: boolean;
}

/** Reads the interface and mono typefaces off the current page (waits for `document.fonts.ready`). */
export async function readInterfaceTypeface(page: Page): Promise<TypefaceReading> {
	return page.evaluate(async () => {
		const norm = (v: string) =>
			v
				.split(",")
				.map((f) => f.trim().replace(/^["']|["']$/g, ""))
				.filter((f) => f.length > 0)
				.join(",");
		const read = async (el: Element, variable: string) => {
			const style = getComputedStyle(el);
			const brandFace = style.getPropertyValue(variable).trim();
			const computedFamily = style.fontFamily;
			const first = norm(brandFace).split(",")[0] ?? "";
			let faceLoaded = false;
			if (first) {
				await document.fonts.load(`13px "${first}"`).catch(() => []);
				await document.fonts.ready;
				document.fonts.forEach((face) => {
					if (face.family.replace(/^["']|["']$/g, "") === first && face.status === "loaded") faceLoaded = true;
				});
			}
			const isPlex = /plex/i.test(first);
			const ok = brandFace !== "" && norm(computedFamily) === norm(brandFace) && faceLoaded && isPlex;
			return { brandFace, computedFamily, faceLoaded, isPlex, ok };
		};
		const sans = await read(document.body, "--font-plex-sans");
		const probe = document.createElement("span");
		probe.className = "font-mono";
		probe.textContent = "sha256:0f";
		document.body.appendChild(probe);
		const mono = await read(probe, "--font-plex-mono");
		probe.remove();
		const tokenAtRoot = getComputedStyle(document.documentElement).getPropertyValue("--font-sans").trim();
		return { sans, mono, tokenAtRoot, ok: sans.ok && mono.ok };
	});
}

/**
 * The positive control: the 2026-12 defect, rebuilt in a blank page — the variables on <body> only,
 * the tokens on `:root`, the preflight's fallback on `html`. The faces are even named like Plex, so
 * the control fails on the cascade, not on the name. `readInterfaceTypeface` must call it broken, or
 * the check has stopped being able to see the thing it guards.
 */
export const BODY_ONLY_VARIABLE_DEFECT = `<!doctype html><html><head><style>
	:root { --font-sans: var(--font-plex-sans); --font-mono: var(--font-plex-mono); --default-font-family: var(--font-sans); }
	html { font-family: var(--default-font-family, system-ui, sans-serif); }
	.font-mono { font-family: var(--font-mono, ui-monospace, monospace); }
	body { --font-plex-sans: "plexSans", "plexSans Fallback"; --font-plex-mono: "plexMono", "plexMono Fallback"; }
</style></head><body>control</body></html>`;

/**
 * The second control: the variables in the right place, but the face is not Plex (the console back
 * on Geist). Everything resolves and a face loads — only the face's identity is wrong.
 */
export const NOT_PLEX_FACE = `<!doctype html><html><head><style>
	@font-face { font-family: "geistSans"; src: local("Arial"), local("Helvetica"); }
	@font-face { font-family: "geistMono"; src: local("Courier New"), local("Courier"); }
	html { --font-plex-sans: "geistSans"; --font-plex-mono: "geistMono"; font-family: var(--font-plex-sans); }
	.font-mono { font-family: var(--font-plex-mono); }
</style></head><body>control</body></html>`;

/** A one-line account of one face's reading. */
function describeFace(name: string, variable: string, r: FaceReading): string {
	return (
		`${name} computes font-family ${JSON.stringify(r.computedFamily)}; ${variable} there is ` +
		`${JSON.stringify(r.brandFace)}; loaded: ${r.faceLoaded}; Plex: ${r.isPlex}`
	);
}

/** A one-line account of a reading, for an assertion message. */
export function describeTypeface(r: TypefaceReading): string {
	return (
		`${describeFace("body", "--font-plex-sans", r.sans)}. ${describeFace("font-mono", "--font-plex-mono", r.mono)}. ` +
		`--font-sans at <html> is ${JSON.stringify(r.tokenAtRoot)}`
	);
}
