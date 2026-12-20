// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
//
// THE CANVAS INTERACTION BUDGETS AT 200 CARDS (spec §4.1 and §4.7, PX-L2 #9380).
//
// Three rows of `apps/console/perf-budgets.yaml`, all consumed by this unit:
//
//   canvas-drag-frame         p95 frame time while a card is dragged          target 16 ms
//   canvas-connect-to-render  p95 from choosing a target to the line drawn    target 100 ms
//   canvas-undo               p95 from ⌘Z to the board redrawn                target 100 ms
//
// ── WHY THIS TEST LAUNCHES ITS OWN BROWSER ──────────────────────────────────────────────────────
//
// A browser paints at most once per vsync, so a frame interval read from `requestAnimationFrame` in an
// ordinary page is 16.7 ms whether the frame took 2 ms of work or 16 — the 16 ms target could never be
// met and a 15 ms regression could never be seen. This test launches Chromium with
// `--disable-frame-rate-limit --disable-gpu-vsync`, under which frames are produced as fast as the
// main thread allows, so the interval between two frames IS the frame's cost. It does not trust the
// flags: an idle board is sampled first, and when its median interval is not well under one vsync the
// cap was not lifted and drag-frame is NOT MEASURED, which fails the test — a column of NOT MEASURED
// is not a pass. The context is signed in with the same `setup` persona the canvas leg uses.
//
// The two latencies are measured IN THE PAGE: a capture-phase listener stamps the gesture
// (`pointerup` on a connect-menu row, `keydown` ⌘Z/Ctrl+Z), a MutationObserver on `.react-flow` sees
// the connection element added or removed, and the sample closes at the next animation frame — the
// frame that paints it. No Playwright round trip is inside the number.
//
// ── THE LAB RULE, AND WHEN A MISS FAILS ─────────────────────────────────────────────────────────
//
// §4.7: "a lab metric is the median of 3 runs". Each metric is measured in three rounds on the same
// board; a round's number is its p95, and the metric's number is the median of the three rounds.
// The comparison follows `e2e/audit/vitals.ts` (R9): the ceiling is the row's committed `ceiling`
// once MEASURED and its `target` while PROPOSED; a miss is always a sev:3 FINDING, and fails the TEST
// only against a MEASURED row — before the first `--record` there is nothing to ratchet against. The
// numbers are printed on one `PX-L2-MEASURED` line for
// `node scripts/exercise/lib/perf-budgets.mjs --record <id> <value>`, and written to
// `test-results/exercise-canvas-budgets.json`.

import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { chromium, expect, test, type Page } from "@playwright/test";

import { effectiveCeiling, loadLabBudgets, median } from "../audit/vitals";
import { STORAGE_STATE } from "../fixtures/auth";
import { breachMessage, watchPage } from "../helpers/deploy-guard";
import { SEED_KINDS, seedCanvasDesign } from "../helpers/seed-canvas";
import { addCard, connectFrom, dragFrom, dragHandle, landOrg, openBlankBoard, readBoard, undo } from "./canvas";
import { toLedgerLines, writeLedger, type FindingDraft } from "./findings";
import { createRng, SEED_ENV, seedFor } from "./rng";

const CANVAS_ROUTE = "/[org]/[project]/architecture";
const CARDS = 200;
const ROUNDS = 3;
const PER_ROUND = 6;

/** An idle board's median frame interval must be under this for the frame cap to count as lifted. */
const UNCAPPED_IDLE_MS = 8;

/** The three budget rows, and what each measures. */
const METRICS = {
	"canvas-drag-frame": "drag frame time",
	"canvas-connect-to-render": "connect to render",
	"canvas-undo": "undo to render",
} as const;

/** One of the three row ids. */
type MetricId = keyof typeof METRICS;

/** Nearest-rank p95 of a non-empty sample. */
function p95(samples: readonly number[]): number {
	const sorted = [...samples].sort((a, b) => a - b);
	return sorted[Math.min(sorted.length - 1, Math.ceil(0.95 * sorted.length) - 1)];
}

/** A number read off an unknown value, or null. */
function num(v: unknown): number | null {
	return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/** Start sampling animation-frame intervals in the page. */
async function startFrames(page: Page): Promise<void> {
	await page.evaluate(() => {
		const rec: { frames: number[]; on: boolean } = { frames: [], on: true };
		let last = -1;
		const loop = (t: number) => {
			if (!rec.on) return;
			if (last >= 0) rec.frames.push(t - last);
			last = t;
			requestAnimationFrame(loop);
		};
		requestAnimationFrame(loop);
		Reflect.set(window, "__pxFrames", rec);
	});
}

/** Stop sampling and return the intervals. */
async function stopFrames(page: Page): Promise<number[]> {
	const raw: unknown = await page.evaluate(() => {
		const rec: unknown = Reflect.get(window, "__pxFrames");
		if (typeof rec !== "object" || rec === null) return [];
		Reflect.set(rec, "on", false);
		return Reflect.get(rec, "frames");
	});
	return Array.isArray(raw) ? raw.map(num).filter((n): n is number => n !== null) : [];
}

/** Install the in-page latency recorder for connect and undo (see the header). */
async function installLatency(page: Page): Promise<void> {
	await page.evaluate(() => {
		const rec: { start: number | null; kind: "connect" | "undo" | null; connect: number[]; undo: number[] } = { start: null, kind: null, connect: [], undo: [] };
		document.addEventListener(
			"pointerup",
			(e) => {
				if (e.target instanceof Element && e.target.closest('[role="menuitem"]') !== null) {
					rec.start = performance.now();
					rec.kind = "connect";
				}
			},
			true,
		);
		document.addEventListener(
			"keydown",
			(e) => {
				if ((e.metaKey || e.ctrlKey) && !e.shiftKey && e.key.toLowerCase() === "z") {
					rec.start = performance.now();
					rec.kind = "undo";
				}
			},
			true,
		);
		const isEdge = (n: Node) => n instanceof Element && (n.matches(".react-flow__edge") || n.querySelector(".react-flow__edge") !== null);
		const observer = new MutationObserver((mutations) => {
			if (rec.start === null || rec.kind === null) return;
			const hit = mutations.some((m) => [...m.addedNodes].some(isEdge) || [...m.removedNodes].some(isEdge));
			if (!hit) return;
			const start = rec.start;
			const kind = rec.kind;
			rec.start = null;
			rec.kind = null;
			requestAnimationFrame(() => rec[kind].push(performance.now() - start));
		});
		const flow = document.querySelector(".react-flow");
		if (flow) observer.observe(flow, { childList: true, subtree: true });
		Reflect.set(window, "__pxLatency", rec);
	});
}

/** How many samples of `kind` the recorder holds, and their values. */
async function latencySamples(page: Page, kind: "connect" | "undo"): Promise<number[]> {
	const raw: unknown = await page.evaluate((k) => {
		const rec: unknown = Reflect.get(window, "__pxLatency");
		return typeof rec === "object" && rec !== null ? Reflect.get(rec, k) : [];
	}, kind);
	return Array.isArray(raw) ? raw.map(num).filter((n): n is number => n !== null) : [];
}

/** Wait (up to 5 s) for the recorder to hold more than `before` samples of `kind`. */
async function nextSample(page: Page, kind: "connect" | "undo", before: number): Promise<boolean> {
	const start = Date.now();
	while (Date.now() - start < 5_000) {
		if ((await latencySamples(page, kind)).length > before) return true;
		await page.waitForTimeout(100);
	}
	return false;
}

test("200 cards: drag frame, connect-to-render and undo measured against perf-budgets.yaml", async ({}, testInfo) => {
	test.setTimeout(900_000);
	const seed = seedFor("canvas-budgets");
	const rng = createRng(seed);
	const replay = `${SEED_ENV}=${seed} pnpm --filter console exec playwright test --project=canvas e2e/exercise/canvas-budgets.spec.ts`;
	console.log(`PX-L2 canvas budgets seed ${seed} — replay: ${replay}`);
	testInfo.annotations.push({ type: "seed", description: `${seed} — ${replay}` });

	const baseURL = testInfo.project.use.baseURL;
	const browser = await chromium.launch({ args: ["--disable-frame-rate-limit", "--disable-gpu-vsync"] });
	try {
		const context = await browser.newContext({ storageState: STORAGE_STATE, baseURL, viewport: { width: 1280, height: 800 } });
		const page = await context.newPage();
		const orgSlug = await landOrg(page);
		await openBlankBoard(page, orgSlug, `px-canvas-budgets-${testInfo.workerIndex}-${Date.now()}`);
		const guard = watchPage(page);
		for (const kind of SEED_KINDS) await addCard(page, kind);
		await seedCanvasDesign(page, CARDS, rng);
		await installLatency(page);

		// Is the frame cap really lifted? An idle board answers.
		await startFrames(page);
		await page.waitForTimeout(1_000);
		const idle = await stopFrames(page);
		const idleMedian = idle.length > 0 ? median(idle) : null;
		const uncapped = idleMedian !== null && idleMedian < UNCAPPED_IDLE_MS;

		const rounds: Record<MetricId, number[]> = { "canvas-drag-frame": [], "canvas-connect-to-render": [], "canvas-undo": [] };
		const missing: string[] = [];
		for (let round = 0; round < ROUNDS; round += 1) {
			// Drag frame time: every frame painted while a card is dragged.
			const frames: number[] = [];
			for (let i = 0; i < PER_ROUND; i += 1) {
				const board = await readBoard(page);
				const ids = (board.store?.nodes ?? []).map((n) => n.id);
				if (ids.length === 0) break;
				const from = await dragHandle(page, rng.pick(ids));
				if (from === null) continue;
				// Sampling starts at the press, so the frames are the drag's and nothing before it.
				await startFrames(page);
				await dragFrom(page, from, 60 + rng.int(120), 40 + rng.int(80), 30);
				await page.waitForTimeout(100);
				frames.push(...(await stopFrames(page)));
			}
			if (uncapped && frames.length > 0) rounds["canvas-drag-frame"].push(p95(frames));

			// Connect to render, then undo each connection: two latencies per pair.
			const connect: number[] = [];
			const undone: number[] = [];
			for (let i = 0; i < PER_ROUND; i += 1) {
				const board = await readBoard(page);
				const services = (board.store?.nodes ?? []).filter((n) => n.kind === "service").map((n) => n.id);
				if (services.length === 0) break;
				const before = (await latencySamples(page, "connect")).length;
				const chosen = await connectFrom(page, rng.pick(services), rng);
				if (chosen === null) continue;
				if (await nextSample(page, "connect", before)) {
					const all = await latencySamples(page, "connect");
					connect.push(all[all.length - 1]);
				} else {
					missing.push(`round ${round + 1}: a connect to ${chosen} drew no line inside 5 s`);
				}
				const beforeUndo = (await latencySamples(page, "undo")).length;
				await undo(page);
				if (await nextSample(page, "undo", beforeUndo)) {
					const all = await latencySamples(page, "undo");
					undone.push(all[all.length - 1]);
				} else {
					missing.push(`round ${round + 1}: undoing the connect to ${chosen} removed no line inside 5 s`);
				}
			}
			if (connect.length > 0) rounds["canvas-connect-to-render"].push(p95(connect));
			if (undone.length > 0) rounds["canvas-undo"].push(p95(undone));
		}

		const budgets = loadLabBudgets();
		const measured: Partial<Record<MetricId, number>> = {};
		const findings: FindingDraft[] = [];
		const problems: string[] = [];
		const lines: string[] = [];
		for (const id of Object.keys(METRICS)) {
			if (id !== "canvas-drag-frame" && id !== "canvas-connect-to-render" && id !== "canvas-undo") continue;
			const row = budgets.rows.get(id);
			if (row === undefined) {
				problems.push(`apps/console/perf-budgets.yaml has no ${id} row — the seam lost a row this unit consumes`);
				continue;
			}
			const values = rounds[id];
			if (values.length < ROUNDS) {
				const why = id === "canvas-drag-frame" && !uncapped ? `the frame cap was not lifted (idle median ${idleMedian ?? "none"} ms, needs < ${UNCAPPED_IDLE_MS})` : `${values.length} of ${ROUNDS} rounds produced a sample`;
				problems.push(`${id} NOT MEASURED: ${why}`);
				lines.push(`${id}: NOT MEASURED — ${why}`);
				continue;
			}
			const value = Math.round(median(values) * 10) / 10;
			measured[id] = value;
			const ceiling = effectiveCeiling(row);
			const over = value > ceiling;
			lines.push(`${id}: ${value} ${row.unit} (rounds ${values.map((v) => v.toFixed(1)).join(", ")}) vs ${row.status === "MEASURED" ? "ceiling" : "target"} ${ceiling} ${row.unit}${over ? " — OVER" : ""}`);
			if (over) {
				findings.push({
					title: `Canvas at 200 cards: ${METRICS[id]} p95 is over its ${row.status === "MEASURED" ? "ceiling" : "target"}`,
					ref: CANVAS_ROUTE,
					severity: "sev:3",
					repro: [`seed ${seed}: ${replay}`, `measure ${METRICS[id]} over ${ROUNDS} rounds of ${PER_ROUND} gestures on a 200-card board`],
					evidence: [`${id}: ${value} ${row.unit} vs ${ceiling} ${row.unit} (${row.status}); rounds ${values.join(", ")}`],
				});
				if (row.status === "MEASURED") problems.push(`${id} ${value} ${row.unit} is over its committed ceiling ${ceiling} ${row.unit}`);
			}
		}

		const out = { seed, cards: CARDS, rounds: ROUNDS, perRound: PER_ROUND, idleMedianMs: idleMedian, uncapped, samples: rounds, measured, missing };
		const dir = path.join(process.cwd(), "test-results");
		mkdirSync(dir, { recursive: true });
		writeFileSync(path.join(dir, "exercise-canvas-budgets.json"), `${JSON.stringify(out, null, 2)}\n`);
		await testInfo.attach("exercise-canvas-budgets.json", { body: JSON.stringify(out, null, 2), contentType: "application/json" });
		writeLedger("canvas-budgets", toLedgerLines("canvasbudget", findings));
		console.log(`PX-L2 canvas budgets at ${CARDS} cards:\n  ${lines.join("\n  ")}${missing.length > 0 ? `\n  missing: ${missing.join("; ")}` : ""}`);
		console.log(`PX-L2-MEASURED ${JSON.stringify(measured)}`);

		const crossed = guard.stop();
		expect(crossed, breachMessage(crossed)).toHaveLength(0);
		await context.close();
		expect(problems, `the 200-card budgets were not all measured, or a MEASURED ceiling was missed:\n  ${lines.join("\n  ")}`).toEqual([]);
	} finally {
		await browser.close();
	}
});
