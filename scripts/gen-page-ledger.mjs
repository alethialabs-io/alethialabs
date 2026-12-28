#!/usr/bin/env node
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
//
// The beta page ledger: one entry per console page, its stage on the way to beta, and its CLI/MCP
// parity. `docs/beta/pages/ledger.json` is the source of truth; `docs/beta/pages/README.md` is
// rendered from it and never typed.
//
//   node scripts/gen-page-ledger.mjs              # validate, then write README.md
//   node scripts/gen-page-ledger.mjs --check      # fail on a schema break or a stale README.md
//   node scripts/gen-page-ledger.mjs --self-test  # the fixture suite for the validator
//   node scripts/gen-page-ledger.mjs --status     # print the status: counts, the page table, unplaced CLI
//
// WHY THE STATUS IS NOT IN README.md. Every page lane edits the ledger, and the README used to carry
// three things computed over ALL pages: the "N of M pages frozen" line, the one-row-per-page table
// and the list of CLI commands no page names (one line, which every PR adding a CLI command moved).
// Two PRs touching two different pages then always conflicted on README.md, and the merge queue
// deferred or dequeued one of them for a file nobody types (2026-12-26: four lanes in one afternoon).
// What is committed is now only what belongs to ONE page — its section — plus fixed text, so two
// lanes on two pages merge cleanly. The cross-page view is printed on demand (`--status`,
// `pnpm page-ledger:status`) and written to CI's job summary; it is never committed.
//
// WHY JSON AND NOT YAML. The root package.json has no YAML parser, and a de-hydrated worktree has no
// node_modules at all, so this runs under plain `node` with no import beyond the standard library.
//
// WHAT --check FAILS ON:
//   - an unknown stage, plan, list-standard verdict or state value;
//   - a `frozen` or `tutorial-done` page with null measurements or an open parity gap (a gap is
//     closed, or waived by the founder with a `waived_on` date, a `reason` and a dated `waived` log
//     line — a waiver is a deliberate exception, such as console-only by design, and is counted
//     apart from the open gaps);
//   - a waived gap with no reason, or a `waived_on`/`reason` on a gap that is not waived;
//   - a `tutorial-done` page with no tutorial, or a tutorial on a page that is not `tutorial-done`;
//   - a page whose stage is not the stage of its last stage-carrying log line, or a log whose dates
//     go backwards (the log is append-only);
//   - a console route (from docs/exercise/inventory.json, the sidebar's nav-config.ts and
//     settings-nav-items.ts) that no entry covers, or one route covered twice;
//   - a CLI command, MCP tool, filter store or list-standard decision named here that does not exist,
//     and a createFilterStore store that no page claims;
//   - a README.md that differs from what this script renders.
//
// Do NOT pipe it into `tail`/`head`: a pipe reports the exit code of the last command in it.

import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const LEDGER = "docs/beta/pages/ledger.json";
const README = "docs/beta/pages/README.md";
const INVENTORY = "docs/exercise/inventory.json";
const NAV_CONFIG = "apps/console/components/shell/nav-config.ts";
const SETTINGS_NAV = "apps/console/components/settings/settings-nav-items.ts";
const STORES_DIR = "apps/console/lib/stores";

export const STAGES = ["audited", "designing", "design-approved", "building", "measuring", "frozen", "tutorial-done"];
const PLANS = ["free", "pro", "enterprise"];
const SECTIONS = ["org", "project", "settings", "public"];
const LIST_STANDARD = ["compliant", "bounded", "non-compliant", "n/a"];
const STATE_VALUES = ["ok", "missing", "needs-work", "unmeasured", "n/a"];
const GAP_STATUS = ["open", "closed", "waived"];
const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** Reads a repo-relative text file. */
function read(rel) {
	return readFileSync(join(ROOT, rel), "utf8");
}

/** Index of a stage in the programme's order; frozen and later are "frozen or beyond". */
function stageIndex(stage) {
	return STAGES.indexOf(stage);
}

/**
 * Routes the sidebar names, as `/[org]/…` route patterns: the org view, the project view, the two
 * drills and every settings section in each scope it is shown in.
 * @param {string} navText nav-config.ts
 * @param {string} settingsText settings-nav-items.ts
 * @returns {string[]}
 */
export function navRoutes(navText, settingsText) {
	const out = new Set();
	const orgStart = navText.indexOf("export function buildSidebarNav");
	const projStart = navText.indexOf("export function buildProjectSidebarNav");
	const drillStart = navText.indexOf("export function buildDrills");
	if (orgStart < 0 || projStart < 0 || drillStart < 0) throw new Error(`${NAV_CONFIG}: a sidebar builder was renamed; the route scan would read nothing`);
	const orgPart = navText.slice(orgStart, projStart);
	const projPart = navText.slice(projStart, drillStart);
	if (/href: orgHref\(orgSlug\)/.test(orgPart)) out.add("/[org]");
	for (const m of orgPart.matchAll(/(?:sub: "([\w-]+)"|anchor: globalHref\(orgSlug, "([\w-]+)"\))/g)) out.add(`/[org]/~/${m[1] ?? m[2]}`);
	for (const m of projPart.matchAll(/sub: "([\w-]+)"/g)) out.add(`/[org]/[project]/${m[1]}`);
	const listStart = settingsText.indexOf("export const SETTINGS_NAV_ITEMS");
	if (listStart < 0) throw new Error(`${SETTINGS_NAV}: SETTINGS_NAV_ITEMS was renamed; the settings scan would read nothing`);
	const listText = settingsText.slice(listStart, settingsText.indexOf("];", listStart));
	let settings = 0;
	for (const obj of listText.matchAll(/\{[^{}]*\}/g)) {
		const sub = /sub: "([\w-]+)"/.exec(obj[0])?.[1];
		const scopes = /scopes: \[([^\]]*)\]/.exec(obj[0])?.[1] ?? "";
		if (!sub) continue;
		settings++;
		if (scopes.includes('"org"')) out.add(`/[org]/~/settings/${sub}`);
		if (scopes.includes('"project"')) out.add(`/[org]/[project]/settings/${sub}`);
	}
	if (settings === 0) throw new Error(`${SETTINGS_NAV}: no settings section parsed`);
	return [...out].sort();
}

/**
 * The names of every `createFilterStore` store exported under apps/console/lib/stores.
 * @returns {string[]}
 */
function filterStores() {
	const names = [];
	for (const f of readdirSync(join(ROOT, STORES_DIR))) {
		if (!f.endsWith(".ts")) continue;
		for (const m of read(`${STORES_DIR}/${f}`).matchAll(/export const (use\w+)\s*=\s*createFilterStore/g)) names.push(m[1]);
	}
	return names;
}

/**
 * Everything the validator checks the ledger against, read from the tree.
 * @returns {{inventoryRoutes: string[], navRoutes: string[], cli: Set<string>, mcpRemote: Set<string>, mcpLocal: Set<string>, stores: string[], exists: (p: string) => boolean}}
 */
function loadContext() {
	const inv = JSON.parse(read(INVENTORY));
	return {
		inventoryRoutes: inv.console_routes.map((r) => r.route),
		navRoutes: navRoutes(read(NAV_CONFIG), read(SETTINGS_NAV)),
		cli: new Set(inv.cli.commands.map((c) => c.path)),
		mcpRemote: new Set(inv.mcp_remote.map((t) => t.name)),
		mcpLocal: new Set(inv.mcp_local.tools.map((t) => t.name)),
		stores: filterStores(),
		exists: (p) => existsSync(join(ROOT, p)),
	};
}

/**
 * Validates the ledger against its schema, its own rules and the tree.
 * @param {object} ledger parsed ledger.json
 * @param {ReturnType<typeof loadContext>} ctx
 * @returns {string[]} one message per violation; empty when the ledger is sound
 */
export function validate(ledger, ctx) {
	const errs = [];
	if (!Array.isArray(ledger?.pages) || ledger.pages.length === 0) return ["ledger has no pages"];
	if (ctx.inventoryRoutes.length === 0) errs.push(`${INVENTORY} lists no console routes: the coverage check would be blind`);
	const covered = new Map();
	const ids = new Set();
	const claimedStores = new Map();

	/** Checks CLI commands and MCP tools named by one entry exist. */
	const checkSurface = (where, cli, mcp) => {
		for (const c of cli ?? []) if (!ctx.cli.has(c)) errs.push(`${where}: CLI command "${c}" is not in ${INVENTORY}`);
		for (const t of mcp?.remote ?? []) if (!ctx.mcpRemote.has(t)) errs.push(`${where}: remote MCP tool "${t}" is not in ${INVENTORY}`);
		for (const t of mcp?.local ?? []) if (!ctx.mcpLocal.has(t)) errs.push(`${where}: local MCP tool "${t}" is not in ${INVENTORY}`);
	};

	for (const p of ledger.pages) {
		const where = `page ${p.id ?? "?"}`;
		if (!p.id || ids.has(p.id)) errs.push(`${where}: missing or duplicate id`);
		ids.add(p.id);
		if (!p.title) errs.push(`${where}: no title`);
		if (!STAGES.includes(p.stage)) errs.push(`${where}: unknown stage "${p.stage}" (one of ${STAGES.join(", ")})`);
		if (!PLANS.includes(p.plan)) errs.push(`${where}: unknown plan "${p.plan}"`);
		if (!SECTIONS.includes(p.section)) errs.push(`${where}: unknown section "${p.section}"`);
		for (const r of [p.route, ...(p.covers ?? [])]) {
			if (typeof r !== "string" || !r.startsWith("/")) errs.push(`${where}: bad route ${JSON.stringify(r)}`);
			else if (covered.has(r)) errs.push(`${where}: route ${r} is already covered by ${covered.get(r)}`);
			else covered.set(r, p.id);
		}
		const w = p.web ?? {};
		if (!LIST_STANDARD.includes(w.list_standard)) errs.push(`${where}: unknown web.list_standard "${w.list_standard}"`);
		for (const k of ["loading", "empty", "error"]) if (!STATE_VALUES.includes(w[k])) errs.push(`${where}: unknown web.${k} "${w[k]}"`);
		for (const s of w.filter_stores ?? []) {
			if (!ctx.stores.includes(s)) errs.push(`${where}: filter store ${s} is not a createFilterStore store in ${STORES_DIR}`);
			if (claimedStores.has(s)) errs.push(`${where}: filter store ${s} is already claimed by ${claimedStores.get(s)}`);
			claimedStores.set(s, p.id);
		}
		for (const d of w.list_decisions ?? []) if (!ctx.exists(d)) errs.push(`${where}: list-standard decision ${d} does not exist`);
		if (w.list_standard === "bounded" && (w.list_decisions ?? []).length === 0) errs.push(`${where}: "bounded" names no list-standard decision`);
		checkSurface(where, p.cli, p.mcp);

		const gaps = p.parity_gaps ?? [];
		for (const g of gaps) {
			if (!g.gap) errs.push(`${where}: a parity gap with no text`);
			if (!GAP_STATUS.includes(g.status)) errs.push(`${where}: parity gap "${g.gap}" has unknown status "${g.status}"`);
			if (g.status === "waived") {
				const dated = DATE.test(g.waived_on ?? "");
				const line = (p.log ?? []).some((l) => l.date === g.waived_on && l.event === "waived");
				if (!dated || !line) errs.push(`${where}: parity gap "${g.gap}" is waived without a waived_on date and a matching dated "waived" log line`);
				if (typeof g.reason !== "string" || g.reason.trim() === "") errs.push(`${where}: parity gap "${g.gap}" is waived without a reason — a deliberate exception says why`);
			} else if (g.waived_on !== undefined || g.reason !== undefined) {
				errs.push(`${where}: parity gap "${g.gap}" carries waived_on or reason but its status is "${g.status}" — only a waived gap has them`);
			}
		}
		const log = p.log ?? [];
		if (log.length === 0) errs.push(`${where}: empty log`);
		let prev = "";
		let lastStage = null;
		for (const l of log) {
			if (!DATE.test(l.date ?? "")) errs.push(`${where}: log line with bad date ${JSON.stringify(l.date)}`);
			else if (l.date < prev) errs.push(`${where}: log dates go backwards at ${l.date} (the log is append-only)`);
			else prev = l.date;
			if (!l.event || !l.note) errs.push(`${where}: log line on ${l.date} lacks an event or a note`);
			if (l.stage !== undefined) {
				if (!STAGES.includes(l.stage)) errs.push(`${where}: log line on ${l.date} names unknown stage "${l.stage}"`);
				lastStage = l.stage;
			}
		}
		if (lastStage !== p.stage) errs.push(`${where}: stage is "${p.stage}" but the last stage-carrying log line says "${lastStage}"`);

		const atLeastFrozen = stageIndex(p.stage) >= stageIndex("frozen");
		if (atLeastFrozen) {
			if (p.measurements == null) errs.push(`${where}: ${p.stage} with null measurements`);
			const open = gaps.filter((g) => g.status === "open");
			if (open.length) errs.push(`${where}: ${p.stage} with ${open.length} open parity gap(s)`);
		}
		if (p.stage === "tutorial-done" && p.tutorial == null) errs.push(`${where}: tutorial-done with no tutorial`);
		if (p.tutorial != null && p.stage !== "tutorial-done") errs.push(`${where}: a tutorial exists but the stage is "${p.stage}" (a tutorial is written only after freeze)`);
		if (stageIndex(p.stage) >= stageIndex("design-approved") && p.design == null) errs.push(`${where}: ${p.stage} with no approved design recorded`);
	}

	for (const c of ledger.cli_only ?? []) {
		const where = `cli-only ${c.id ?? "?"}`;
		if (!c.id || !c.title || !c.note) errs.push(`${where}: needs id, title and note`);
		checkSurface(where, c.cli, c.mcp);
	}

	for (const r of ctx.inventoryRoutes) if (!covered.has(r)) errs.push(`console route ${r} (${INVENTORY}) has no ledger entry`);
	for (const r of ctx.navRoutes) if (!covered.has(r)) errs.push(`sidebar route ${r} (${NAV_CONFIG} / ${SETTINGS_NAV}) has no ledger entry`);
	for (const s of ctx.stores) if (!claimedStores.has(s)) errs.push(`filter store ${s} is claimed by no page`);
	return errs;
}

/** Escapes a table cell. */
function cell(s) {
	return String(s).replaceAll("|", "\\|").replaceAll("\n", " ");
}

/** The open (neither closed nor waived) parity gaps of a page. */
function openGaps(p) {
	return (p.parity_gaps ?? []).filter((g) => g.status === "open");
}

/** The waived parity gaps of a page: deliberate exceptions by founder ruling, counted apart from gaps. */
function waivedGaps(p) {
	return (p.parity_gaps ?? []).filter((g) => g.status === "waived");
}

/** A short CLI/MCP coverage cell. */
function surfaceCell(list) {
	return list.length === 0 ? "none" : `${list.length}`;
}

/**
 * Renders README.md from the ledger: fixed text and one section per page, nothing computed across
 * pages. Deterministic: no clock, no environment.
 * @param {object} ledger
 * @returns {string}
 */
export function render(ledger) {
	const pages = ledger.pages;
	const L = [];
	L.push("<!--", "SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>", "SPDX-License-Identifier: AGPL-3.0-only", "-->", "");
	L.push("<!-- GENERATED by scripts/gen-page-ledger.mjs from docs/beta/pages/ledger.json. Do not edit; run `pnpm gen:page-ledger`. -->", "");
	L.push("# The beta page ledger", "");
	L.push("Beta is reached page by page (founder ruling, 2026-12-26). This file records where every console page stands and what happened to it. It is rendered from `docs/beta/pages/ledger.json`; edit that file and run `pnpm gen:page-ledger`. `pnpm check:page-ledger` fails CI when this file is stale or the ledger breaks its rules. The status across all pages (how many are frozen, the one-row-per-page table, the CLI commands no page names) is not kept here, because it changed with every page's PR and made two PRs on two different pages conflict: run `pnpm page-ledger:status`, or read the job summary of CI's `Authz / open-core guards` job.", "");
	L.push("## The stages", "");
	L.push("A page moves through these stages in order. Each move is a dated line in the page's log.", "");
	L.push("| Stage | Meaning |", "|---|---|");
	L.push("| `audited` | The page's current state is recorded here: its list standard, URL state, loading, empty and error states, overlays, and its CLI and MCP coverage. |");
	L.push("| `designing` | Mockups are being made. They must be close to the end product. |");
	L.push("| `design-approved` | The founder approved one design. The entry's `design` names it. |");
	L.push("| `building` | The approved design is being built. |");
	L.push("| `measuring` | Every state is being checked and the performance written down. |");
	L.push("| `frozen` | Measured, and its parity gaps closed or waived. The page does not change without a new log line that reopens it. |");
	L.push("| `tutorial-done` | The page's tutorial is written. A tutorial is written only after the page is frozen, so it describes a page that will not move. |");
	L.push("");
	L.push("**Measured** means every state works and the evidence is recorded in the entry's `measurements`: loading, empty, error, every filter and its URL state (a reload and a shared link restore the same view), and the page's performance figures.", "");
	L.push("**Frozen** means measured, with every parity gap closed or waived. A waiver is the founder's decision that the gap is a deliberate exception (for example, console-only by design): the gap carries `waived_on` and a `reason`, and the log has a `waived` line on that date. A waived gap is not an open gap; the status (`pnpm page-ledger:status`) counts waivers separately.", "");
	L.push("**Beta is ready** when every page is frozen and every parity gap is closed or waived. The back end alone is not enough: each page's CLI and MCP counterpart is part of done.", "");
	L.push("## Pages", "");
	for (const p of pages) {
		L.push(`<a id="${p.id}"></a>`, "", `### ${p.title}`, "");
		L.push(`- Route: \`${p.route}\`${p.covers.length ? `; also ${p.covers.map((c) => `\`${c}\``).join(", ")}` : ""}`);
		L.push(`- Section: ${p.section} · Plan: ${p.plan} · Stage: \`${p.stage}\``);
		const w = p.web;
		L.push(`- Web: list standard ${w.list_standard}${w.filter_stores.length ? ` (${w.filter_stores.map((s) => `\`${s}\``).join(", ")})` : ""}; URL state: ${w.url_state}; loading ${w.loading}, empty ${w.empty}, error ${w.error}`);
		if (w.list_decisions.length) L.push(`- List-standard decisions: ${w.list_decisions.map((d) => `\`${d}\``).join(", ")}`);
		if (w.overlays.length) L.push(`- Overlays: ${w.overlays.join(", ")}`);
		for (const n of w.notes) L.push(`- Note: ${n}`);
		L.push(`- CLI: ${p.cli.length ? p.cli.map((c) => `\`${c}\``).join(", ") : "none"}`);
		L.push(`- MCP (remote): ${p.mcp.remote.length ? p.mcp.remote.map((t) => `\`${t}\``).join(", ") : "none"}`);
		L.push(`- MCP (local): ${p.mcp.local.length ? p.mcp.local.map((t) => `\`${t}\``).join(", ") : "none"}`);
		L.push(`- Design: ${p.design ?? "none yet"} · Measurements: ${p.measurements ?? "not measured"} · Tutorial: ${p.tutorial ?? "not written"}`);
		if (p.issues.length || p.prs.length) L.push(`- Issues: ${p.issues.map((i) => `#${i}`).join(", ") || "none"} · PRs: ${p.prs.map((i) => `#${i}`).join(", ") || "none"}`);
		if (p.parity_gaps.length) {
			L.push("", "Parity gaps:", "");
			for (const g of p.parity_gaps) L.push(`- [${g.status === "open" ? " " : "x"}] ${g.gap}${g.status === "open" ? "" : ` (${g.status}${g.waived_on ? ` ${g.waived_on}` : ""})`}${g.status === "waived" ? ` — ${g.reason}` : ""}`);
		}
		L.push("", "Log:", "");
		for (const l of p.log) L.push(`- ${l.date} · ${l.event} — ${l.note}`);
		L.push("");
	}
	L.push("## CLI surfaces with no console page", "");
	L.push("Parity is tracked in both directions. These CLI commands have no console counterpart.", "");
	L.push("| Surface | CLI | MCP (local) | Note |", "|---|---|---|---|");
	for (const c of ledger.cli_only ?? []) L.push(`| ${cell(c.title)} | ${c.cli.map((x) => `\`${x}\``).join(", ")} | ${c.mcp.local.map((x) => `\`${x}\``).join(", ") || "none"} | ${cell(c.note)} |`);
	L.push("");
	return `${L.join("\n").trimEnd()}\n`;
}

/**
 * Renders the cross-page status as Markdown: whether beta is ready, the count per stage, one row per
 * page, and the CLI commands no page names. Printed by `--status` and written to CI's job summary;
 * never committed (see "WHY THE STATUS IS NOT IN README.md" at the top).
 * @param {object} ledger
 * @param {ReturnType<typeof loadContext>} ctx
 * @returns {string}
 */
export function renderStatus(ledger, ctx) {
	const pages = ledger.pages;
	const frozen = pages.filter((p) => stageIndex(p.stage) >= stageIndex("frozen")).length;
	const gaps = pages.reduce((n, p) => n + openGaps(p).length, 0);
	const waived = pages.reduce((n, p) => n + waivedGaps(p).length, 0);
	const ready = frozen === pages.length && gaps === 0;
	const byStage = STAGES.map((s) => `${s} ${pages.filter((p) => p.stage === s).length}`).join(" · ");
	const mapped = new Set([...pages.flatMap((p) => p.cli), ...(ledger.cli_only ?? []).flatMap((c) => c.cli)]);
	const unmapped = [...ctx.cli].filter((c) => !mapped.has(c) && ![...mapped].some((m) => m.startsWith(`${c} `))).sort();
	const L = [];
	L.push("# The beta page ledger — status", "");
	L.push(`Beta ready: **${ready ? "yes" : "no"}**. ${frozen} of ${pages.length} pages frozen; ${gaps} open parity gaps; ${waived} waived by founder ruling (deliberate exceptions, not gaps).`, "");
	L.push(`By stage: ${byStage}.`, "");
	L.push("| Page | Route | Plan | Stage | List standard | CLI | MCP | Open gaps |", "|---|---|---|---|---|---|---|---|");
	for (const p of pages) {
		const mcp = [...(p.mcp?.remote ?? []), ...(p.mcp?.local ?? [])];
		L.push(`| ${cell(p.title)} | \`${p.route}\` | ${p.plan} | \`${p.stage}\` | ${p.web.list_standard} | ${surfaceCell(p.cli)} | ${surfaceCell(mcp)} | ${openGaps(p).length} |`);
	}
	L.push("", "CLI and MCP give the number of commands and tools (remote plus local) that cover the page.", "");
	L.push("## CLI commands not yet placed", "");
	L.push(`Runnable or parent CLI commands in \`docs/exercise/inventory.json\` that no page and no CLI-only surface names (${unmapped.length}). This list is for information; it does not fail the check.`, "");
	L.push(unmapped.length ? unmapped.map((c) => `\`${c}\``).join(", ") : "None.", "");
	return `${L.join("\n").trimEnd()}\n`;
}

/** Runs the validator over hand-made mutations and fails if any goes undetected. */
function selfTest() {
	const ctx = loadContext();
	const base = JSON.parse(read(LEDGER));
	const clean = validate(base, ctx);
	if (clean.length) {
		console.error("self-test: the committed ledger is not clean, so the fixtures cannot be judged:\n" + clean.join("\n"));
		process.exit(1);
	}
	/** One mutation: a description, a mutator and the text the error must contain. */
	const cases = [
		["unknown stage", (l) => { l.pages[0].stage = "done"; l.pages[0].log.push({ date: "2026-12-27", event: "x", stage: "done", note: "x" }); }, 'unknown stage "done"'],
		["frozen with null measurements", (l) => { const p = l.pages.find((x) => x.parity_gaps.length === 0); p.stage = "frozen"; p.design = "x"; p.log.push({ date: "2026-12-27", event: "frozen", stage: "frozen", note: "x" }); }, "frozen with null measurements"],
		["frozen with an open gap", (l) => { const p = l.pages.find((x) => x.parity_gaps.length > 0); p.stage = "frozen"; p.design = "x"; p.measurements = "x"; p.log.push({ date: "2026-12-27", event: "frozen", stage: "frozen", note: "x" }); }, "open parity gap"],
		["waiver without a log line", (l) => { const p = l.pages.find((x) => x.parity_gaps.some((g) => g.status === "open")); const g = p.parity_gaps.find((x) => x.status === "open"); g.status = "waived"; g.waived_on = "2027-01-02"; g.reason = "x"; }, "waived without a waived_on date"],
		["waiver without a reason", (l) => { const p = l.pages.find((x) => x.parity_gaps.some((g) => g.status === "waived")); delete p.parity_gaps.find((g) => g.status === "waived").reason; }, "waived without a reason"],
		["waiver with a blank reason", (l) => { const p = l.pages.find((x) => x.parity_gaps.some((g) => g.status === "waived")); p.parity_gaps.find((g) => g.status === "waived").reason = " "; }, "waived without a reason"],
		["reason on an open gap", (l) => { const p = l.pages.find((x) => x.parity_gaps.some((g) => g.status === "open")); p.parity_gaps.find((g) => g.status === "open").reason = "x"; }, "only a waived gap has them"],
		["tutorial-done not frozen-ready", (l) => { const p = l.pages[0]; p.stage = "tutorial-done"; p.design = "x"; p.log.push({ date: "2026-12-27", event: "t", stage: "tutorial-done", note: "x" }); }, "tutorial-done with no tutorial"],
		["tutorial before freeze", (l) => { l.pages[0].tutorial = "x"; }, "a tutorial exists"],
		["stage disagrees with log", (l) => { l.pages[0].stage = "building"; l.pages[0].design = "x"; }, "last stage-carrying log line"],
		["log goes backwards", (l) => { l.pages[0].log.push({ date: "2026-01-01", event: "x", note: "x" }); }, "go backwards"],
		["route with no entry", (l) => { const i = l.pages.findIndex((p) => p.route === "/[org]/~/jobs"); l.pages[i].route = "/nowhere"; }, "/[org]/~/jobs"],
		["route covered twice", (l) => { l.pages[1].covers.push(l.pages[0].route); }, "already covered"],
		["unknown CLI command", (l) => { l.pages[0].cli.push("no-such-command"); }, "no-such-command"],
		["unknown MCP tool", (l) => { l.pages[0].mcp.remote.push("no_such_tool"); }, "no_such_tool"],
		["unclaimed filter store", (l) => { const p = l.pages.find((x) => x.web.filter_stores.length); p.web.filter_stores = []; }, "claimed by no page"],
		["unknown list standard", (l) => { l.pages[0].web.list_standard = "fine"; }, "list_standard"],
	];
	let failed = 0;
	for (const [name, mutate, needle] of cases) {
		const l = structuredClone(base);
		mutate(l);
		const errs = validate(l, ctx);
		if (!errs.some((e) => e.includes(needle))) {
			failed++;
			console.error(`self-test FAIL: ${name} went undetected (wanted "${needle}"; got ${JSON.stringify(errs)})`);
		}
	}
	const nav = navRoutes(read(NAV_CONFIG), read(SETTINGS_NAV));
	for (const must of ["/[org]", "/[org]/~/clusters", "/[org]/~/alerts", "/[org]/~/settings/general", "/[org]/[project]/settings/preview"]) {
		if (!nav.includes(must)) { failed++; console.error(`self-test FAIL: the sidebar scan missed ${must}`); }
	}
	if (failed) process.exit(1);
	console.log(`self-test: ${cases.length} mutations detected; sidebar scan reads ${nav.length} routes.`);
}

/** Entry point. */
function main() {
	const args = process.argv.slice(2);
	if (args.includes("--self-test")) return selfTest();
	const ctx = loadContext();
	const ledger = JSON.parse(read(LEDGER));
	const errs = validate(ledger, ctx);
	if (errs.length) {
		console.error(`${LEDGER}: ${errs.length} problem(s):\n- ${errs.join("\n- ")}`);
		process.exit(1);
	}
	if (args.includes("--status")) {
		process.stdout.write(renderStatus(ledger, ctx));
		return;
	}
	const out = render(ledger);
	if (args.includes("--check")) {
		const current = existsSync(join(ROOT, README)) ? read(README) : "";
		if (current !== out) {
			console.error(`${README} is stale. Run \`pnpm gen:page-ledger\` and commit the result.`);
			process.exit(1);
		}
		console.log(`page ledger: ${ledger.pages.length} pages, README current.`);
		return;
	}
	writeFileSync(join(ROOT, README), out);
	console.log(`wrote ${README} (${ledger.pages.length} pages).`);
}

main();
