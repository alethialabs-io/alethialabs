#!/usr/bin/env node
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
//
// Renders the website's lockup, `[ Alethia · LABS ]` (AlethiaLockup tag="labs", lockup.tsx), to the
// PNG every transactional email shows in its header.
//
// WHY A PNG. Gmail and Outlook strip inline <svg>, and email clients load no web fonts, so neither
// the component nor its CSS can be sent. The email's old header drew a different, older lockup
// (`[·] Alethia Labs`, an inline SVG that Gmail removed, beside system-font text), which is how
// the email and the website came to show two logos.
//
// WHAT IS RENDERED. `LOCKUP_MARKUP` below is the component's static markup;
// tests/email-lockup.test.tsx renders the real component with react-dom/server and fails when the
// two differ, so this file cannot drift from lockup.tsx. The CSS is read from tokens.css's lockup
// section at run time, and the fonts are the package's own woff2 files. The ink is the email
// palette's text colour on the email card's white, baked in as an opaque background: email is
// light-only, and a client that darkens the page around the card (Gmail's app, Outlook) then
// shows a white chip with the logo intact instead of dark ink on a dark page.
//
// Output: packages/assets/static/brand/email/alethia-lockup.png, served by the console at
// /brand/email/alethia-lockup.png (scripts/sync-public-assets.mjs). Rendered at 3× for sharp
// display on high-density screens; packages/email shows it at EMAIL_LOCKUP.width × .height.
//
// Usage: node packages/brand/scripts/render-email-lockup.mjs   (needs Google Chrome; --chrome=<path> to point at it)

import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { argv } from "node:process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const BRAND = resolve(HERE, "..");
const OUT = resolve(BRAND, "../assets/static/brand/email/alethia-lockup.png");

/** AlethiaLockup tag="labs" (static), as react-dom/server renders it. Locked by tests/email-lockup.test.tsx. */
export const LOCKUP_MARKUP =
	'<span class="ah-mark ah-mark--static" style="--mark-s:22px">' +
	'<svg class="ah-mark__br" viewBox="5 4.5 7.5 23" fill="none" aria-hidden="true"><path d="M11 6 H6.5 V26 H11" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"></path></svg>' +
	'<span class="ah-mark__word ah-mark__alethia"><span>Alethia</span></span>' +
	'<span class="ah-mark__dot" aria-hidden="true"></span>' +
	'<span class="ah-mark__word ah-mark__labs" style="letter-spacing:0.26em"><span>LABS</span></span>' +
	'<svg class="ah-mark__br" viewBox="19.5 4.5 7.5 23" fill="none" aria-hidden="true"><path d="M21 6 H25.5 V26 H21" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"></path></svg>' +
	"</span>";

/** The lockup's height in CSS px (AlethiaLockup `size`), and the render scale. */
export const LOCKUP_SIZE = 22;
const SCALE = 3;
/** The email card's white and the email palette's primary ink (packages/email/src/components/theme.ts). */
const SURFACE = "#ffffff";
const INK = "#18181a";

/** The lockup section of tokens.css, from its banner to the next one. */
export function lockupCss(css) {
	const banner = "/* ============================================================";
	const at = css.indexOf("The lockup — AlethiaLockup");
	if (at < 0) throw new Error('tokens.css has no "The lockup — AlethiaLockup" section');
	const start = css.lastIndexOf(banner, at);
	const next = css.indexOf(banner, at);
	return css.slice(start, next < 0 ? undefined : next);
}

/** The page Chrome screenshots: the lockup alone, padded by nothing, on the card white. */
function page() {
	const font = (file) => pathToFileURL(join(BRAND, "src/fonts", file)).href;
	const css = lockupCss(readFileSync(join(BRAND, "src/tokens.css"), "utf8"));
	return `<!doctype html><html><head><meta charset="utf-8"><style>
@font-face{font-family:"SG";src:url("${font("space-grotesk-latin-wght-normal.woff2")}") format("woff2");font-weight:400 700}
@font-face{font-family:"GM";src:url("${font("geist-mono-latin-wght-normal.woff2")}") format("woff2");font-weight:100 900}
:root{--font-grotesk:"SG";--font-mono:"GM";--font-geist-sans:"SG"}
html,body{margin:0;background:${SURFACE};color:${INK}}
#box{display:inline-block;padding:0}
${css}
</style></head><body><div id="box">${LOCKUP_MARKUP}</div>
<script>document.fonts.ready.then(()=>{const r=document.getElementById("box").getBoundingClientRect();document.title=Math.ceil(r.width)+"x"+Math.ceil(r.height);});</script>
</body></html>`;
}

/** Runs headless Chrome; returns its stdout. */
function chrome(args) {
	const flag = argv.find((a) => a.startsWith("--chrome="));
	const bin = flag ? flag.slice("--chrome=".length) : "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
	return execFileSync(bin, ["--headless=new", "--disable-gpu", "--hide-scrollbars", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
}

if (argv[1] && resolve(argv[1]) === fileURLToPath(import.meta.url)) {
	const dir = mkdtempSync(join(tmpdir(), "email-lockup-"));
	try {
		const html = join(dir, "lockup.html");
		writeFileSync(html, page());
		// First pass measures the lockup with its real fonts; the second screenshots exactly that box.
		const dom = chrome(["--virtual-time-budget=3000", "--dump-dom", pathToFileURL(html).href]);
		const m = /<title>(\d+)x(\d+)<\/title>/.exec(dom);
		if (!m) throw new Error("Chrome did not report the lockup's size");
		const [w, h] = [Number(m[1]), Number(m[2])];
		chrome([
			"--virtual-time-budget=3000",
			`--force-device-scale-factor=${SCALE}`,
			`--window-size=${w},${h}`,
			`--screenshot=${OUT}`,
			pathToFileURL(html).href,
		]);
		console.log(`✓ wrote ${OUT} (${w}×${h} CSS px at ${SCALE}×)`);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}
