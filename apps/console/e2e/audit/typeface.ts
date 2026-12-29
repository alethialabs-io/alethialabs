// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Is the console's interface text actually set in Geist?
//
// WHY THIS EXISTS. From launch until 2026-12-29 it was not. `app/layout.tsx` put the next/font
// variables (`--font-geist-sans`, …) on <body>, while `@repo/brand/tokens.css` resolves
// `--font-sans: var(--font-geist-sans)` on `:root` and Tailwind's preflight sets the font on `html`.
// At <html> the variable did not exist yet, so the whole chain was invalid and every line of sans
// text fell back to the system font. Headings and `font-mono` read the variables directly, so the
// page LOOKED branded at a glance, every type-check and lint passed, and the defect shipped to
// production. Only a computed style can see it — a check on the layout's markup would pass the next
// time a token is renamed or moved.
//
// WHAT IS MEASURED, without hard-coding next/font's generated family name: the value of
// `--font-geist-sans` wherever <body> sees it (empty = the variables are not on the page at all),
// against `font-family` as <body> COMPUTES it. They must be the same list, and the first family in
// it must be a face the document has loaded. The reading also carries `--font-sans` at <html>, which
// names the cause when the two disagree.

import type { Page } from "@playwright/test";

/** What the page's cascade did with the interface face. */
export interface TypefaceReading {
	/** `--font-geist-sans` as <body> sees it — next/font's family list, or "" when it is absent. */
	brandFace: string;
	/** `--font-sans` at <html>, where the token resolves; "" is the 2026-12 defect. */
	tokenAtRoot: string;
	/** <body>'s computed `font-family`. */
	bodyFamily: string;
	/** Whether a face named by `brandFace`'s first family is loaded in `document.fonts`. */
	faceLoaded: boolean;
	/** True only when <body> computes the brand face and that face is loaded. */
	ok: boolean;
}

/** Reads the interface typeface off the current page (waits for `document.fonts.ready`). */
export async function readInterfaceTypeface(page: Page): Promise<TypefaceReading> {
	return page.evaluate(async () => {
		const norm = (v: string) =>
			v
				.split(",")
				.map((f) => f.trim().replace(/^["']|["']$/g, ""))
				.filter((f) => f.length > 0)
				.join(",");
		const body = getComputedStyle(document.body);
		const brandFace = body.getPropertyValue("--font-geist-sans").trim();
		const tokenAtRoot = getComputedStyle(document.documentElement).getPropertyValue("--font-sans").trim();
		const bodyFamily = body.fontFamily;
		const first = norm(brandFace).split(",")[0] ?? "";
		let faceLoaded = false;
		if (first) {
			await document.fonts.load(`13px "${first}"`).catch(() => []);
			await document.fonts.ready;
			document.fonts.forEach((face) => {
				if (face.family.replace(/^["']|["']$/g, "") === first && face.status === "loaded") faceLoaded = true;
			});
		}
		const ok = brandFace !== "" && norm(bodyFamily) === norm(brandFace) && faceLoaded;
		return { brandFace, tokenAtRoot, bodyFamily, faceLoaded, ok };
	});
}

/**
 * The positive control: the 2026-12 defect, rebuilt in a blank page — the variable on <body> only,
 * the token on `:root`, the preflight's fallback on `html`. `readInterfaceTypeface` must call it
 * broken, or the check has stopped being able to see the thing it guards.
 */
export const BODY_ONLY_VARIABLE_DEFECT = `<!doctype html><html><head><style>
	:root { --font-sans: var(--font-geist-sans); --default-font-family: var(--font-sans); }
	html { font-family: var(--default-font-family, system-ui, sans-serif); }
	body { --font-geist-sans: "auditControlFace", "auditControlFace Fallback"; }
</style></head><body>control</body></html>`;

/** A one-line account of a reading, for an assertion message. */
export function describeTypeface(r: TypefaceReading): string {
	return (
		`body computes font-family ${JSON.stringify(r.bodyFamily)}; --font-geist-sans there is ` +
		`${JSON.stringify(r.brandFace)}; --font-sans at <html> is ${JSON.stringify(r.tokenAtRoot)}; ` +
		`brand face loaded: ${r.faceLoaded}`
	);
}
