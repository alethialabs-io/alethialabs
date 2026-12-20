// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
//
// THE CANVAS EXERCISE: SEEDED SEQUENCES ON 10-, 50- AND 200-CARD BOARDS (spec §4.1, PX-L2 #9380).
//
// One test per size. Each creates its own empty project, seeds the board to the size
// (`e2e/helpers/seed-canvas.ts`), then drives a sequence of add / drag / connect / delete / undo /
// redo / reload steps drawn from ONE seeded generator, and after every step holds the store, the
// render and the autosave to each other and to the model (`e2e/exercise/canvas.ts` says exactly what
// "agree" means). It ends by undoing every step the model holds, redoing them all, and reloading.
//
// THE SEED IS PRINTED, and it is the whole replay: the same seed builds the same board and walks the
// same sequence. The default seed is FIXED per size (`e2e/exercise/rng.ts` says why a gate wants
// that); `PX_SEED=random` draws a fresh one.
//
// FAILURES LAND AS FINDINGS. A broken invariant fails the test AND is written to
// `test-results/exercise-findings/canvas-sequences-<size>.jsonl` in the ledger schema, with the seed
// and the steps as its repro, ready for `scripts/exercise/file-findings.mjs`.
//
// THE A11Y HALF. With a card selected, axe scans the canvas region; a serious or critical violation
// is a finding (sev:3) rather than a red test — `architecture-canvas.spec.ts` already gates the shell
// at a handful of cards, and this asks only what changes when the board is large.
//
// Nothing here can put the design on the wire: the same `deploy-guard` watch as the canvas journeys
// fails any test whose page sent it.

import { expect, test } from "@playwright/test";

import { requireAxe, scanA11y } from "../helpers/a11y";
import { breachMessage, watchPage } from "../helpers/deploy-guard";
import { SEED_KINDS, seedCanvasDesign } from "../helpers/seed-canvas";
import { addCard, cardById, closeInspector, INVARIANT, keyboardFocus, landOrg, openBlankBoard, runSequence, type Violation } from "./canvas";
import { toLedgerLines, writeLedger, type FindingDraft } from "./findings";
import { createRng, SEED_ENV, seedFor } from "./rng";

/** The canvas route in the inventory (`docs/exercise/inventory.json`) every finding here names. */
const CANVAS_ROUTE = "/[org]/[project]/architecture";

/** The three board sizes §4.1 names, and how many steps each walks (fewer on the big board: every step re-reads 200 cards). */
const SIZES: readonly { cards: number; steps: number }[] = [
	{ cards: 10, steps: 18 },
	{ cards: 50, steps: 14 },
	{ cards: 200, steps: 10 },
];

/** The command that replays one size with one seed. */
function replay(cards: number, seed: number): string {
	return `${SEED_ENV}=${seed} pnpm --filter console exec playwright test --project=canvas e2e/exercise/canvas-sequences.spec.ts -g "${cards} cards"`;
}

/** One finding per (invariant, gesture): the same break at another step or size is the same symptom. */
function findingsOf(cards: number, seed: number, violations: readonly Violation[], steps: readonly { index: number; detail: string }[]): FindingDraft[] {
	const byKey = new Map<string, Violation[]>();
	for (const v of violations) {
		const key = `${v.invariant}\u0000${v.stepKind}`;
		byKey.set(key, [...(byKey.get(key) ?? []), v]);
	}
	return [...byKey.values()].map((group): FindingDraft => {
		const v = group[0];
		const when = v.stepKind === "seed" ? "on the seeded board" : v.stepKind === "final" ? "after the closing undo and redo" : `after a ${v.stepKind} step`;
		return {
			title: `Canvas exercise, ${cards} cards: ${when}, ${INVARIANT[v.invariant]}`,
			ref: CANVAS_ROUTE,
			severity: "sev:2",
			repro: [
				`seed ${seed}: ${replay(cards, seed)}`,
				...steps.filter((s) => s.index <= v.step).slice(-8).map((s) => `step ${s.index}: ${s.detail}`),
			],
			evidence: group.slice(0, 4).map((g) => `step ${g.step}: ${g.detail}`),
		};
	});
}

test.describe("canvas exercise — seeded sequences", () => {
	for (const size of SIZES) {
		test(`${size.cards} cards: store, render and autosave agree after every step`, async ({ page }, testInfo) => {
			test.setTimeout(size.cards >= 200 ? 900_000 : 480_000);
			const seed = seedFor(`canvas-sequences:${size.cards}`);
			const rng = createRng(seed);
			const line = `PX-L2 canvas seed ${seed} (${size.cards} cards) — replay: ${replay(size.cards, seed)}`;
			console.log(line);
			testInfo.annotations.push({ type: "seed", description: line });

			const orgSlug = await landOrg(page);
			await openBlankBoard(page, orgSlug, `px-canvas-${size.cards}-${testInfo.workerIndex}-${Date.now()}`);
			// Armed after the create, which legitimately posts the project form (as in the canvas journeys).
			const guard = watchPage(page);

			for (const kind of SEED_KINDS) await addCard(page, kind);
			const seeded = await seedCanvasDesign(page, size.cards, rng);
			testInfo.annotations.push({ type: "board", description: `${seeded.ids.length} cards: ${JSON.stringify(seeded.byKind)}` });

			const result = await runSequence(page, rng, size.steps);
			const report = {
				seed,
				cards: size.cards,
				replay: replay(size.cards, seed),
				steps: result.steps,
				violations: result.violations,
				finalCards: result.final.nodes.length,
				finalConnections: result.final.edges.length,
			};
			await testInfo.attach(`canvas-sequence-${size.cards}.json`, { body: JSON.stringify(report, null, 2), contentType: "application/json" });

			// The a11y half: one card selected, axe over the canvas region.
			await requireAxe();
			await closeInspector(page);
			const anyCard = result.final.nodes[0];
			const a11y: FindingDraft[] = [];
			if (anyCard !== undefined) {
				await keyboardFocus(page, cardById(page, anyCard.id));
				const violations = await scanA11y(page, { include: ".react-flow" });
				for (const v of violations) {
					a11y.push({
						title: `Canvas exercise, ${size.cards} cards with one selected: axe ${v.id} (${v.impact ?? "unknown"}) on the board`,
						ref: CANVAS_ROUTE,
						severity: "sev:3",
						repro: [`seed ${seed}: ${replay(size.cards, seed)}`, "focus any card from the keyboard, then run axe over .react-flow"],
						evidence: [`${v.help} — ${v.nodes} node(s), e.g. ${v.target}`],
					});
				}
			}

			const ledger = writeLedger(`canvas-sequences-${size.cards}`, toLedgerLines(`canvas${size.cards}`, [...findingsOf(size.cards, seed, result.violations, result.steps), ...a11y]));
			console.log(`PX-L2 canvas ${size.cards} cards: ${result.steps.length} steps, ${result.violations.length} broken invariant(s), ${a11y.length} a11y finding(s) → ${ledger}`);

			const crossed = guard.stop();
			expect(crossed, breachMessage(crossed)).toHaveLength(0);
			expect(
				result.violations.map((v) => `step ${v.step} (${v.stepKind}): ${INVARIANT[v.invariant]} — ${v.detail}`),
				`the board broke an invariant — replay with: ${replay(size.cards, seed)}`,
			).toEqual([]);
		});
	}
});
