// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
//
// FILTER FUZZ — RANDOM FACET COMBINATIONS ON EVERY FILTER-STANDARD LIST (spec §4.1, PX-L2 #9380).
//
// F8–F10 (`e2e/audit/filters.ts`) drive ONE option of ONE facet per route, the first that narrows.
// This drives the rest of the bar from a seeded generator and asks what a person combining filters
// would notice:
//
//   url       applying an option writes one of the surface's own URL params;
//   fresh     that URL opened in a FRESH TAB shows the same rows (a fresh tab has its own
//             sessionStorage, so only the URL can restore the view — `filters.ts` explains why);
//   back      leaving the page and pressing Back shows the same rows again;
//   count     the option's count equals the rows the list returns for it — asked only when the list is
//             complete (no "Load more"), is one list, and exactly one option is applied, because the
//             count is the server's answer over the unfiltered universe for that one option;
//   visible   the selected option is still in its facet, still selected — the F-family rule that a
//             filter must stay un-selectable (an option that vanished once chosen cannot be cleared);
//   unselect  choosing it again clears it: the URL loses the param and the full rows come back;
//   empty     a combination that matches nothing — two facets and, where the bar has a search, a
//             nonsense token — renders the shared `EmptyState` (`[data-slot="empty"]`), with no
//             hand-rolled "No results" beside it and no error;
//   reset     the bar's Reset clears every param the surface writes and returns exactly the
//             unfiltered rows — nothing skipped, nothing repeated;
//   paging    on a list with more pages, "Load more" keeps every row of the first page and adds rows.
//
// ROWS ARE COMPARED, NOT JUST COUNTED. A row's identity is the text of its `[data-list-item]`
// (the marker every list primitive emits, #7673), with digits and relative-time phrases folded so a
// "2 minutes ago" that became "3 minutes ago" between two reads is the same row. Two rows with the
// same text are kept as two (a multiset), so a list that showed one twice and dropped another is
// seen.
//
// EVERY PRIMITIVE IS F8–F10's. The facet options (`markFacetOptions`), the openers (`markOpeners`,
// `openProbe`), the settled list size (`settle`), the URL params, Reset and the empty-state reading
// are imported from `e2e/audit/filters.ts`, so the fuzz and the audit cannot disagree about what an
// option or a settled list is. And like F8–F10 it has a POSITIVE CONTROL: `filtersFuzzControl` runs
// the fuzz against that file's fixture bar, which must pass every check, and against its `no-url`
// bar, which must fail `url` — a fuzz that cannot fail reads as a clean board.

import type { Page } from "@playwright/test";

import {
	closeOverlays,
	CONTROL_ORIGIN,
	CONTROL_SURFACE,
	markFacetOptions,
	markOpeners,
	OPENER_BUDGET,
	openProbe,
	presentParams,
	readEmptyState,
	resetButton,
	SEARCH_TOKEN,
	searchInput,
	serveControl,
	settle,
	waitForUrl,
	type FacetProbe,
	type OwnedSurface,
} from "../audit/filters";
import { createRng, type Rng } from "./rng";

/** The checks, worded as the symptom a finding names when one fails. */
export const CHECKS = {
	url: "applying a facet option does not write the list's URL",
	fresh: "a filtered URL opened in a fresh tab shows different rows",
	back: "Back to a filtered list shows different rows",
	count: "a facet option's count differs from the rows the list returns for it",
	visible: "a selected facet option disappears or reads unselected",
	unselect: "un-selecting the only applied option does not return the full list",
	empty: "a filter combination that matches nothing does not render the shared empty state",
	reset: "Reset does not return exactly the unfiltered rows",
	paging: "Load more loses or repeats rows of the first page",
} as const;

/** One check id. */
export type CheckId = keyof typeof CHECKS;

/** One check's outcome on one route. */
export interface FuzzCheck {
	check: CheckId;
	ok: boolean;
	detail: string;
}

/** What one route's fuzz measured. `not-measured` names why nothing could be asked. */
export interface FuzzOutcome {
	status: "measured" | "not-measured";
	reason: string | null;
	facets: number;
	checks: FuzzCheck[];
	steps: string[];
}

/** A facet as discovered: how to reveal it, the opener's text (to find it again), and its options. */
interface Facet {
	probe: FacetProbe;
	openerText: string | null;
	options: { label: string; count: number; pressed: boolean }[];
}

/** The rows a list renders, as comparable keys, and whether it is one complete list. */
export interface Rows {
	keys: string[];
	/** No "Load more" footer in `main`: every row the filter matches is on the page. */
	complete: boolean;
	/** Every item shares one parent: one list, so its size is the filter's answer. */
	singleList: boolean;
}

// ── reading ──────────────────────────────────────────────────────────────────────────────────────

/**
 * The rows in `main`: the text of each outermost visible `[data-list-item]`, folded (see the header)
 * and sorted, so two reads of the same rows compare equal whatever order they render in.
 */
export async function readRows(page: Page): Promise<Rows> {
	return page.evaluate(() => {
		const main = document.querySelector("main");
		if (main === null) return { keys: [], complete: true, singleList: true };
		const shown = (el: Element) => {
			const r = el.getBoundingClientRect();
			return r.width > 0 && r.height > 0;
		};
		const items = [...main.querySelectorAll("[data-list-item]")].filter((el) => shown(el) && (el.parentElement?.closest("[data-list-item]") ?? null) === null);
		const fold = (el: Element) =>
			(el instanceof HTMLElement ? el.innerText : (el.textContent ?? ""))
				.toLowerCase()
				// A relative time, WITH its qualifier: "less than a minute ago" and "1 minute ago" are the
				// same row read a minute apart (date-fns' formatDistance wording, which the console uses).
				.replace(/\b(?:less than |about |over |almost |nearly )?(?:a|an|\d+) (?:second|minute|hour|day|week|month|year)s?(?: ago)?\b/g, "~")
				.replace(/\bin ~|~ ago|\bjust now\b|\byesterday\b|\btoday\b/g, "~")
				.replace(/\d+/g, "#")
				.replace(/\s+/g, " ")
				.trim()
				.slice(0, 160);
		const parents = new Set(items.map((el) => el.parentElement));
		return {
			keys: items.map(fold).sort(),
			complete: main.querySelector('[data-slot="list-footer"]') === null,
			singleList: parents.size <= 1,
		};
	});
}

/** Null when two reads are the same rows; else a short account of the difference. */
export function rowsDiffer(a: Rows, b: Rows): string | null {
	if (a.keys.length === b.keys.length && a.keys.every((k, i) => k === b.keys[i])) return null;
	const left = [...a.keys];
	const onlyB: string[] = [];
	for (const k of b.keys) {
		const i = left.indexOf(k);
		if (i >= 0) left.splice(i, 1);
		else onlyB.push(k);
	}
	return `${a.keys.length} row(s) vs ${b.keys.length}; only in the first: [${left.slice(0, 3).join(" | ")}]; only in the second: [${onlyB.slice(0, 3).join(" | ")}]`;
}

/** The text an opener carries, with counts and separators folded away so "Status · 1" is "status". */
function foldOpener(text: string): string {
	return text.toLowerCase().replace(/[\d·•,]+/g, " ").replace(/\s+/g, " ").trim();
}

/** The folded text of every opener `markOpeners` marked, by index. */
async function openerTexts(page: Page): Promise<string[]> {
	const n = await markOpeners(page);
	const texts = await page.evaluate((count) => {
		const out: string[] = [];
		for (let i = 0; i < count; i += 1) {
			const el = document.querySelector(`[data-filter-opener="${i}"]`);
			const label = el?.getAttribute("aria-label") ?? "";
			out.push(label !== "" ? label : el instanceof HTMLElement ? el.innerText : "");
		}
		return out;
	}, n);
	return texts.map(foldOpener);
}

/**
 * Every facet the bar reveals: inline options in `main` (opener null), then each opener in turn, and
 * one panel deep behind a `FunnelFilter` — the same walk `discoverFacet` makes, but keeping every
 * facet rather than stopping at the first that narrows. Two openers revealing the same option set
 * are one facet.
 */
export async function discoverFacets(page: Page): Promise<Facet[]> {
	const facets: Facet[] = [];
	const seen = new Set<string>();
	const keep = (probe: FacetProbe, openerText: string | null, options: { label: string; count: number; pressed: boolean }[]) => {
		const usable = options.filter((o) => o.count >= 0);
		if (usable.length === 0) return;
		const signature = usable.map((o) => o.label).sort().join("\u0000");
		if (seen.has(signature)) return;
		seen.add(signature);
		facets.push({ probe, openerText, options: usable });
	};
	const inline = (await markFacetOptions(page)).filter((o) => o.inMain);
	keep({ opener: null, descend: false }, null, inline);
	const texts = await openerTexts(page);
	const n = Math.min(texts.length, OPENER_BUDGET);
	for (let i = 0; i < n; i += 1) {
		for (const descend of [false, true]) {
			const probe = { opener: i, descend };
			if (!(await openProbe(page, probe))) continue;
			const revealed = await markFacetOptions(page);
			const outside = revealed.filter((o) => !o.inMain);
			keep(probe, texts[i], outside.length > 0 ? outside : revealed.filter((o) => !inline.some((x) => x.label === o.label)));
			await closeOverlays(page);
		}
	}
	return facets;
}

/**
 * Reveal a facet again, preferring the opener whose folded text matches the one it was found under
 * (an applied filter can add or move controls, so the index alone may now name another opener).
 */
async function reopen(page: Page, facet: Facet): Promise<boolean> {
	if (facet.probe.opener === null) return true;
	const texts = await openerTexts(page);
	const byText = facet.openerText !== null && facet.openerText !== "" ? texts.indexOf(facet.openerText) : -1;
	const opener = byText >= 0 ? byText : facet.probe.opener;
	return openProbe(page, { opener, descend: facet.probe.descend });
}

/** The option labelled `label` in a revealed facet, marked, or null. Leaves the facet open. */
async function findOption(page: Page, facet: Facet, label: string): Promise<{ index: number; pressed: boolean } | null> {
	const options = await markFacetOptions(page);
	const scope = facet.probe.opener === null ? options.filter((o) => o.inMain) : options;
	const found = scope.find((o) => o.label === label);
	return found === undefined ? null : { index: found.index, pressed: found.pressed };
}

/** Choose (or un-choose) one option of a facet. False when the facet or the option could not be found. */
async function toggleOption(page: Page, facet: Facet, label: string): Promise<boolean> {
	if (!(await reopen(page, facet))) return false;
	const option = await findOption(page, facet, label);
	if (option === null) {
		await closeOverlays(page);
		return false;
	}
	await page.locator(`[data-filter-option="${option.index}"]`).click({ timeout: 3_000 });
	await closeOverlays(page);
	return true;
}

/** Is an error showing instead of a list? An alert in `main` that says so, or Next's error page. */
async function errorShowing(page: Page): Promise<string | null> {
	return page.evaluate(() => {
		const alert = [...document.querySelectorAll('main [role="alert"]')].find((el) => /error|went wrong|couldn.?t load|failed/i.test(el.textContent ?? ""));
		if (alert) return (alert.textContent ?? "").trim().slice(0, 120);
		if (/application error/i.test(document.body.innerText.slice(0, 2_000))) return "Application error";
		return null;
	});
}

// ── the fuzz ─────────────────────────────────────────────────────────────────────────────────────

/** Where the fuzz runs: the list's URL, a page to leave to (for Back), and how to open a fresh tab. */
export interface FuzzTarget {
	url: string;
	surfaces: readonly OwnedSurface[];
	elsewhere: string;
	openPage: () => Promise<Page>;
}

/**
 * Fuzz one list page. The page is left wherever it ended.
 *
 * Two rounds, both drawn from `rng`: a SINGLE option (url, count, fresh, back, visible, unselect), then
 * a COMBINATION aimed at zero rows (empty, fresh, reset); `paging` is asked on the unfiltered list
 * when it has a next page.
 */
export async function fuzzRoute(page: Page, target: FuzzTarget, rng: Rng): Promise<FuzzOutcome> {
	const checks: FuzzCheck[] = [];
	const steps: string[] = [];
	const record = (check: CheckId, ok: boolean, detail: string) => checks.push({ check, ok, detail });
	const facetParams = [...new Set(target.surfaces.flatMap((s) => s.params.filter((p) => p.array).map((p) => p.param)))];
	const allParams = [...new Set(target.surfaces.flatMap((s) => s.params.map((p) => p.param)))];
	const searchParams = target.surfaces.flatMap((s) => (s.searchParam === null ? [] : [s.searchParam]));
	const hasSearch = searchParams.length > 0;
	const notMeasured = (reason: string, facets = 0): FuzzOutcome => ({ status: "not-measured", reason, facets, checks, steps });

	await page.goto(target.url, { waitUntil: "domcontentloaded" });
	const full = await settle(page);
	if (full.busy) return notMeasured("the unfiltered list was still aria-busy when the settle budget ran out");
	if (full.value === null) return notMeasured("the page rendered no list in main (no [data-list-item], table or empty state)");
	const fullRows = await readRows(page);
	steps.push(`unfiltered: ${fullRows.keys.length} row(s)${fullRows.complete ? "" : ", more to load"}`);

	// paging — only a list with a next page can be asked.
	if (!fullRows.complete) {
		const more = page.locator('main [data-slot="list-footer"] button').first();
		if ((await more.count()) > 0) {
			await more.click({ timeout: 3_000 }).catch(() => {});
			await settle(page);
			const paged = await readRows(page);
			const lost = fullRows.keys.filter((k) => !paged.keys.includes(k));
			record("paging", lost.length === 0 && paged.keys.length > fullRows.keys.length, `${fullRows.keys.length} → ${paged.keys.length} row(s); first-page rows missing after Load more: ${lost.length}`);
			await page.goto(target.url, { waitUntil: "domcontentloaded" });
			await settle(page);
		}
	}

	const facets = await discoverFacets(page);
	// An option is found again BY ITS LABEL, so a label two options share (two projects' "production"
	// environments) cannot be driven: the click could land on the other one, and its count would be
	// compared with the wrong rows. Such options are left out of every draw.
	const unique = (facet: Facet) => facet.options.filter((o) => facet.options.filter((x) => x.label === o.label).length === 1);
	const choices = facets.flatMap((facet) => unique(facet).filter((o) => !o.pressed && o.count > 0).map((option) => ({ facet, option })));
	if (choices.length === 0) return notMeasured("no facet offered an unselected, uniquely labelled option with a count above zero", facets.length);
	steps.push(`${facets.length} facet(s), ${choices.length} option(s) with rows`);

	// ── round 1: one option
	const one = rng.pick(choices);
	steps.push(`apply "${one.option.label}" (count ${one.option.count})`);
	if (!(await toggleOption(page, one.facet, one.option.label))) return notMeasured(`the option "${one.option.label}" could not be found again to apply`, facets.length);
	const wrote = await waitForUrl(page, (u) => presentParams(u, facetParams).size > 0);
	record("url", wrote, wrote ? `wrote ${[...presentParams(page.url(), facetParams).keys()].join(", ")}` : `no param of [${facetParams.join(", ")}] in ${page.url()}`);
	await settle(page);
	const narrowed = await readRows(page);
	const filteredUrl = page.url();
	if (fullRows.complete && narrowed.complete && narrowed.singleList) {
		record("count", narrowed.keys.length === one.option.count, `option count ${one.option.count}, rows ${narrowed.keys.length}`);
	} else {
		steps.push("count not asked: the list pages, or the page holds more than one list");
	}

	const fresh = await target.openPage();
	try {
		await fresh.goto(filteredUrl, { waitUntil: "domcontentloaded" });
		const settled = await settle(fresh);
		const diff = rowsDiffer(narrowed, await readRows(fresh));
		record("fresh", !settled.busy && diff === null, diff ?? "same rows");
	} finally {
		await fresh.close();
	}

	await page.goto(target.elsewhere, { waitUntil: "domcontentloaded" });
	await page.goBack({ waitUntil: "domcontentloaded" }).catch(() => null);
	const returned = await waitForUrl(page, (u) => u === filteredUrl, 5_000);
	await settle(page);
	const backDiff = rowsDiffer(narrowed, await readRows(page));
	record("back", returned && backDiff === null, returned ? (backDiff ?? "same rows") : `Back landed on ${page.url()}, not ${filteredUrl}`);
	if (!returned) {
		await page.goto(filteredUrl, { waitUntil: "domcontentloaded" });
		await settle(page);
	}

	if (await reopen(page, one.facet)) {
		const still = await findOption(page, one.facet, one.option.label);
		await closeOverlays(page);
		record("visible", still !== null && still.pressed, still === null ? `"${one.option.label}" is gone from its facet` : still.pressed ? "still selected" : `"${one.option.label}" reads unselected`);
	} else {
		record("visible", false, "the facet's opener could not be found again");
	}

	steps.push(`un-select "${one.option.label}"`);
	if (await toggleOption(page, one.facet, one.option.label)) {
		const cleared = await waitForUrl(page, (u) => presentParams(u, facetParams).size === 0);
		await settle(page);
		const diff = rowsDiffer(fullRows, await readRows(page));
		record("unselect", cleared && diff === null, cleared ? (diff ?? "full list back") : `the URL still carries ${[...presentParams(page.url(), facetParams).keys()].join(", ")}`);
	} else {
		record("unselect", false, `"${one.option.label}" could not be found to un-select`);
	}

	// ── round 2: a combination aimed at zero rows
	await page.goto(target.url, { waitUntil: "domcontentloaded" });
	await settle(page);
	const order = [...facets];
	for (let i = order.length - 1; i > 0; i -= 1) {
		const j = rng.int(i + 1);
		[order[i], order[j]] = [order[j], order[i]];
	}
	const picked = order.slice(0, Math.min(2, order.length));
	for (const facet of picked) {
		const options = unique(facet).filter((o) => !o.pressed && o.count > 0);
		if (options.length === 0) continue;
		const option = rng.pick(options);
		steps.push(`combine "${option.label}"`);
		await toggleOption(page, facet, option.label);
		await settle(page);
	}
	const input = searchInput(page);
	const searched = hasSearch && (await input.count()) > 0 && (await input.isVisible());
	if (searched) {
		steps.push(`search "${SEARCH_TOKEN}"`);
		await input.fill(SEARCH_TOKEN);
		// The search reaches the URL once its debounce fires; only then is the list's answer the search's.
		await waitForUrl(page, (u) => searchParams.some((p) => new URL(u).searchParams.get(p) === SEARCH_TOKEN), 5_000);
		await page.waitForTimeout(300);
	}
	await settle(page);
	const combined = await readRows(page);
	const comboUrl = page.url();
	if (combined.keys.length === 0) {
		const empty = await readEmptyState(page);
		const error = await errorShowing(page);
		record("empty", empty.rendered && empty.handRolledOutside === 0 && error === null, `EmptyState ${empty.rendered ? "rendered" : "missing"}; ${empty.handRolledOutside} hand-rolled "no results"; ${error === null ? "no error" : `error: ${error}`}`);
	} else if (searched && fullRows.singleList) {
		record("empty", false, `a nonsense search ("${SEARCH_TOKEN}") with the combination still shows ${combined.keys.length} row(s)`);
	} else if (searched) {
		// A page of several lists (the alerts hub) searches ONE of them; the others keep their rows. Asked
		// of the UNFILTERED page: what is left after the search can all sit in one list while the page has three.
		steps.push(`the search left ${combined.keys.length} row(s) across several lists, so no zero-row state was asked`);
	} else {
		steps.push(`the combination left ${combined.keys.length} row(s) and the bar has no search, so no zero-row state was reached`);
	}

	const fresh2 = await target.openPage();
	try {
		await fresh2.goto(comboUrl, { waitUntil: "domcontentloaded" });
		const settled = await settle(fresh2);
		const diff = rowsDiffer(combined, await readRows(fresh2));
		record("fresh", !settled.busy && diff === null, diff === null ? "same rows for the combination" : `combination: ${diff}`);
	} finally {
		await fresh2.close();
	}

	const reset = resetButton(page);
	if ((await reset.count()) === 0) {
		record("reset", false, "no Reset control while filters were applied");
	} else {
		await reset.click({ timeout: 3_000 });
		const cleared = await waitForUrl(page, (u) => presentParams(u, allParams).size === 0);
		await settle(page);
		const diff = rowsDiffer(fullRows, await readRows(page));
		record("reset", cleared && diff === null, cleared ? (diff ?? "unfiltered rows back") : `the URL still carries ${[...presentParams(page.url(), allParams).keys()].join(", ")}`);
	}
	return { status: "measured", reason: null, facets: facets.length, checks, steps };
}

// ── the positive control ─────────────────────────────────────────────────────────────────────────

/**
 * Run the fuzz over `e2e/audit/filters.ts`'s fixture bars and return one line per arm that answered
 * wrong: the good bar (inline chips) and the good bar behind a popover trigger must pass every check
 * they ask; the bar that never writes its URL must fail `url`. Both directions, as the F8–F10
 * control asks them.
 */
export async function filtersFuzzControl(page: Page): Promise<string[]> {
	const context = page.context();
	const problems: string[] = [];
	const target: FuzzTarget = {
		url: `${CONTROL_ORIGIN}/list`,
		surfaces: [CONTROL_SURFACE],
		elsewhere: `${CONTROL_ORIGIN}/elsewhere`,
		openPage: () => context.newPage(),
	};
	try {
		for (const mode of ["good", "popover"] as const) {
			await serveControl(context, mode);
			const out = await fuzzRoute(page, target, createRng(7));
			if (out.status !== "measured") problems.push(`the ${mode} bar was not measured: ${out.reason}`);
			for (const c of out.checks.filter((x) => !x.ok)) problems.push(`the ${mode} bar failed ${c.check}: ${c.detail}`);
			for (const id of ["url", "count", "fresh", "back", "visible", "unselect", "empty", "reset"] as const) {
				if (!out.checks.some((c) => c.check === id)) problems.push(`the ${mode} bar never asked ${id}`);
			}
		}
		await serveControl(context, "no-url");
		const noUrl = await fuzzRoute(page, target, createRng(7));
		if (!noUrl.checks.some((c) => c.check === "url" && !c.ok)) problems.push("the bar that never writes its URL passed `url`");
	} finally {
		await context.unroute(`${CONTROL_ORIGIN}/**`).catch(() => {});
	}
	return problems;
}
