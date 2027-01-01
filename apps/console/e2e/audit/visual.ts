// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// R11 — visual baselines (#9379, product-exercise spec §4.1 item 4).
//
// Per route, four shots: {light, dark} × {1280, 768}, viewport-sized, animations off, caret hidden,
// with the regions that change between runs MASKED — timestamps (`<time>`), avatars and images, and
// every string the run itself generated (the org slug, the seeded project slug and ids), which the
// caller passes in. A shot matches its baseline when at most 0.2% of its pixels differ.
//
// WHERE THE BASELINES LIVE, AND WHY NOT `toHaveScreenshot`. They are committed under
// `apps/console/e2e/audit/__screenshots__/<stem>-<theme>-<width>.png`: the inventory
// (`scripts/exercise/lib/sections.mjs`) flips a route's `visual_baseline` fact by finding a file there
// that starts with `<stem>-`. Playwright's `toHaveScreenshot` writes beside the spec
// (`routes.spec.ts-snapshots/…`) unless the CONFIG sets `snapshotPathTemplate`, which is not a
// per-file option. So the compare is done here, by the browser itself: both PNGs are decoded with
// `createImageBitmap` on a blank page and compared channel by channel. No image dependency, and the
// decoder is the same Chromium that rendered the shot.
//
// WHERE THEY COME FROM. Only a Linux CI run. A baseline rendered on a Mac differs from the runner's in
// every glyph, so this module measures nothing off Linux (NOT MEASURED, with that reason). A shot with
// no committed baseline is NOT MEASURED too — never PASS — and its candidate is written to
// `test-results/ui-audit-screenshots/`, which the release-gate leg uploads. A baseline lands, or
// changes, only by committing those candidates in a labelled PR, the way the gate ledger moves; a
// shot that no longer matches FAILS, and its actual render is written beside the candidates.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Locator, Page } from "@playwright/test";
import type { A11yTheme } from "../helpers/a11y";
import { AUDIT_VIEWPORT_HEIGHT } from "./predicates";
import { applyTheme } from "./signals";
import { LAB_THEMES, settleLab } from "./vitals";

/** The widths R11 shoots at (spec §4.1). */
export const R11_WIDTHS: readonly number[] = [1280, 768];

/** The share of pixels that may differ before a shot fails (spec §4.1: 0.2%). */
export const R11_TOLERANCE = 0.002;

/** A channel moving by more than this (of 255) counts the pixel as changed — anti-aliasing noise is less. */
const CHANNEL_DELTA = 32;

/** Committed baselines. */
export const BASELINE_DIR = path.resolve(__dirname, "__screenshots__");

/** Candidates and failed renders, inside the leg's uploaded `test-results/`. */
export const CANDIDATE_DIR = path.join(process.cwd(), "test-results", "ui-audit-screenshots");

/**
 * The file stem for a route — the inventory's convention, exactly: `root` for `/`, otherwise the route
 * without its leading `/` and its brackets, segments joined by `__` (`/[org]/projects` → `org__projects`).
 */
export function visualStem(route: string): string {
	if (route === "/") return "root";
	// Byte-for-byte `baselineStem()` in scripts/exercise/lib/sections.mjs — the reader of these files.
	// A catch-all keeps its dots (`/dashboard/[[...rest]]` → `dashboard__...rest`).
	return route.slice(1).replace(/[[\]]/g, "").replace(/\//g, "__");
}

/** One shot's outcome. */
export interface ShotResult {
	file: string;
	theme: A11yTheme;
	width: number;
	status: "match" | "differs" | "no-baseline" | "size-changed";
	diffRatio: number | null;
}

/** The pixel comparison, done by the browser on a blank page so the audited page is untouched. */
async function diffPngs(page: Page, expected: Buffer, actual: Buffer): Promise<{ sameSize: boolean; ratio: number }> {
	const blank = await page.context().newPage();
	try {
		return await blank.evaluate(
			async ({ a, b, delta }) => {
				const decode = async (b64: string) => {
					const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
					const bitmap = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
					const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
					const ctx = canvas.getContext("2d");
					if (ctx === null) throw new Error("no 2d context");
					ctx.drawImage(bitmap, 0, 0);
					return ctx.getImageData(0, 0, bitmap.width, bitmap.height);
				};
				const x = await decode(a);
				const y = await decode(b);
				if (x.width !== y.width || x.height !== y.height) return { sameSize: false, ratio: 1 };
				let changed = 0;
				for (let i = 0; i < x.data.length; i += 4) {
					if (
						Math.abs(x.data[i] - y.data[i]) > delta ||
						Math.abs(x.data[i + 1] - y.data[i + 1]) > delta ||
						Math.abs(x.data[i + 2] - y.data[i + 2]) > delta
					) {
						changed++;
					}
				}
				return { sameSize: true, ratio: changed / (x.width * x.height) };
			},
			{ a: expected.toString("base64"), b: actual.toString("base64"), delta: CHANNEL_DELTA },
		);
	} finally {
		await blank.close();
	}
}

/**
 * A name a run's sign-up generated: `e2e-` and a millisecond timestamp. Three digits, not thirteen:
 * the switcher may truncate the name to "E2E e2e-179…" in the DOM itself, not only with CSS.
 */
const RUN_NAME = /e2e-\d{3}/i;

/** A millisecond timestamp, as a seeded name carries it. */
const MILLIS = /\d{13}/;

/** A UUID, whose first eight characters a page may print on their own. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** An elapsed or remaining time in the console's short form: `0s`, `13m 7s`, `23h 45m`, `2d 4h`. */
const DURATION = /\b\d+[dhms](?: \d+[hms])?\b/;

/**
 * How long ago, in words. The approvals inbox and review print these outside a `<time>`. Both of
 * `formatRelative`'s shapes: date-fns' long form ("13 minutes ago", "an hour ago", still what a
 * future time or an older build says) and the short past ladder @repo/format has said since the
 * 2026-12-29 fidelity work ("12 min ago", "3 h ago", "just now"). The short form was not masked
 * at first, and a review shot then failed on "10 min ago" against "12 min ago".
 */
const AGO =
	/\b(?:(?:\d+|an?) (?:second|minute|hour|day|week|month|year)s? ago|\d+ (?:min|h) ago|just now)\b/i;

/**
 * Eight hex characters standing alone: a seeded row's id or a plan digest the page shortens (the
 * approval review's "Plan job 2c306659", "digest 0861ea90"). The audit seeds these rows itself, so
 * their ids are not among the caller's run strings.
 */
const HEX8 = /\b[0-9a-f]{8}\b/i;

/** The same digest as the approval review prints it for comparing by eye: "0861 ea90". */
const SPLIT_DIGEST = /\b[0-9a-f]{4} [0-9a-f]{4}\b/i;

/**
 * A whole SHA-256 in hex, as the Approval tab prints a plan's digest under its glance form. The audit
 * plans afresh every run, so the digest is the run's; HEX8 cannot reach it, because 64 hex
 * characters in a row hold no word boundary at the eighth. Seen once the jobs list opened its top
 * request beside the list: the line wraps at 768, and the two runs' digests differed by 0.3%.
 */
const SHA256_HEX = /\b[0-9a-f]{64}\b/i;

/** The regions that change between runs, as locators on `page`. */
function masksFor(page: Page, runStrings: readonly string[]): Locator[] {
	const masks: Locator[] = [page.locator("time"), page.locator("img"), page.locator('[data-slot="avatar"]')];
	for (const s of runStrings) if (s.trim().length > 0) masks.push(page.getByText(s, { exact: false }));
	// The names the run's sign-ups were given carry the run's timestamp (`e2e-1798395240514-…`): the
	// org switcher prints the org's NAME ("E2E e2e-1798…"), which is not its slug, and the account
	// chip prints the persona's. Neither is a value the caller holds, so they are matched by shape.
	masks.push(page.getByText(RUN_NAME));
	// A seeded row's name carries the moment it was written ("Audit 1798402790286"), and a job is
	// shown by its id's first eight characters as well as in full.
	masks.push(page.getByText(MILLIS));
	for (const s of runStrings) if (UUID.test(s)) masks.push(page.getByText(s.slice(0, 8), { exact: false }));
	// How long ago, how long left, how long it took: "23h 45m left", "Queued 13m 7s", "SUCCESS 0s".
	// They move with the clock between any two runs, and none is a `<time>`.
	masks.push(page.getByText(DURATION));
	masks.push(page.getByText(AGO));
	masks.push(page.getByText(HEX8));
	masks.push(page.getByText(SPLIT_DIGEST));
	masks.push(page.getByText(SHA256_HEX));
	return masks;
}

/**
 * Rewrite the run's generated identifiers in the page's text to one fixed string before the shot.
 *
 * A run's sign-ups and seeded rows are named from its key (`e2e-1798529708417-18217`) and its
 * millisecond timestamps. Masking hides those pixels, but not the WIDTH they take: Geist's digits
 * are proportional, so a key made of different digits is a few pixels wider or narrower, and
 * everything after it on the line moves. The job pane's meta line ("SUCCESS · <starter> · <time>
 * <id>") failed R11 at 768 that way on a promotion (0.2% of pixels, run 52473261430) with nothing
 * but the starter's name changed.
 *
 * Only the two shapes that are certainly run-generated are rewritten, and each is rewritten to a
 * string of the SAME shape, so RUN_NAME and MILLIS still find and mask it: nothing that was
 * unmasked before becomes hidden, and nothing a page wrote is altered.
 */
async function normalizeRunText(page: Page): Promise<void> {
	await page.evaluate(() => {
		const runKey = /e2e-\d{3,}(?:-\d+)*/g;
		const millis = /\d{13}/g;
		/** Rewrite one text node in place, if it carries a run-generated shape. */
		const fix = (node: Node): void => {
			const text = node.nodeValue ?? "";
			const next = text.replace(runKey, "e2e-0000000000000-00000").replace(millis, "0000000000000");
			if (next !== text) node.nodeValue = next;
		};
		/** Rewrite every text node under `root`. */
		const sweep = (root: Node): void => {
			if (root.nodeType === Node.TEXT_NODE) return fix(root);
			const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
			for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) fix(node);
		};
		sweep(document.body);
		// A form shows the run's names as the VALUE of an input or a textarea (the org's name and URL
		// on Settings · General), which is no text node and no `getByText` match: rewritten the same
		// way, to the same shape, so the field draws the same pixels on every run. Only what is on
		// screen changes; React's state, and anything submitted, are not touched by a shot.
		for (const field of document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>("input, textarea")) {
			const next = field.value.replace(runKey, "e2e-0000000000000-00000").replace(millis, "0000000000000");
			if (next !== field.value) field.value = next;
		}
		// React can re-render a row between this sweep and the shot (a refetch, a ticking time) and
		// put the real name back, which is how one run passed and the next failed on the approvals
		// inbox. A MutationObserver's callback runs before the next paint, so anything React writes
		// is rewritten before the screenshot can see it. A navigation drops the observer with the
		// document; each shot loads its page afresh and installs a new one.
		new MutationObserver((records) => {
			for (const r of records) {
				if (r.type === "characterData") fix(r.target);
				for (const added of r.addedNodes) sweep(added);
			}
		}).observe(document.body, { subtree: true, childList: true, characterData: true });
	});
}

/** R11's verdict for one route, before it is recorded. */
export type R11Outcome =
	| { kind: "verdict"; pass: boolean; evidence: ShotResult[] }
	| { kind: "not-measured"; reason: string; evidence: ShotResult[] };

/** What a shot of a STATE of a page, rather than the page as it loads, adds to {@link measureRouteVisual}. */
export interface VisualState {
	/** The file stem, in place of the route's: the state's own baselines (`bell-open-light-1280.png`). */
	stem: string;
	/** Puts the loaded page into the state (opens a popover, …) and waits until it has settled. */
	prepare(page: Page): Promise<void>;
	/** Regions of the state that change between runs and that the common masks do not reach. */
	masks?(page: Page): Locator[];
}

/**
 * Shoot `url` four ways and compare each shot with its committed baseline. Leaves the page on the
 * route, in light, at 1280 wide.
 *
 * @param runStrings  every value this run generated that a page may print (slugs, ids)
 * @param state       a state of the page to shoot instead of the page as it loads (bell.spec.ts)
 */
export async function measureRouteVisual(
	page: Page,
	route: string,
	url: string,
	runStrings: readonly string[],
	state?: VisualState,
): Promise<R11Outcome> {
	const shots: ShotResult[] = [];
	if (process.platform !== "linux") {
		return { kind: "not-measured", reason: `baselines are Linux CI renders and this run is on ${process.platform}`, evidence: shots };
	}
	const stem = state?.stem ?? visualStem(route);
	mkdirSync(CANDIDATE_DIR, { recursive: true });
	for (const theme of LAB_THEMES) {
		await applyTheme(page, theme);
		for (const width of R11_WIDTHS) {
			await page.setViewportSize({ width, height: AUDIT_VIEWPORT_HEIGHT });
			await page.goto(url, { waitUntil: "domcontentloaded" });
			await settleLab(page);
			if (state) await state.prepare(page);
			await normalizeRunText(page);
			const actual = await page.screenshot({
				animations: "disabled",
				caret: "hide",
				mask: [...masksFor(page, runStrings), ...(state?.masks?.(page) ?? [])],
			});
			const file = `${stem}-${theme}-${width}.png`;
			const baseline = path.join(BASELINE_DIR, file);
			if (!existsSync(baseline)) {
				writeFileSync(path.join(CANDIDATE_DIR, file), actual);
				shots.push({ file, theme, width, status: "no-baseline", diffRatio: null });
				continue;
			}
			const { sameSize, ratio } = await diffPngs(page, readFileSync(baseline), actual);
			const status: ShotResult["status"] = !sameSize ? "size-changed" : ratio <= R11_TOLERANCE ? "match" : "differs";
			if (status !== "match") writeFileSync(path.join(CANDIDATE_DIR, `${stem}-${theme}-${width}.actual.png`), actual);
			shots.push({ file, theme, width, status, diffRatio: sameSize ? Number(ratio.toFixed(5)) : null });
		}
	}
	await applyTheme(page, "light");
	await page.setViewportSize({ width: 1280, height: AUDIT_VIEWPORT_HEIGHT });
	const missing = shots.filter((s) => s.status === "no-baseline");
	if (missing.length > 0) {
		return {
			kind: "not-measured",
			reason: `no committed baseline for ${missing.length} of ${shots.length} shots — candidates are in test-results/ui-audit-screenshots/`,
			evidence: shots,
		};
	}
	return { kind: "verdict", pass: shots.every((s) => s.status === "match"), evidence: shots };
}
