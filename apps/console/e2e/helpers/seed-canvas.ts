// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Seeded designs of N cards for the canvas exercise (product-exercise spec §4.1, PX-L2 #9380).
//
// HOW A 200-CARD BOARD IS MADE WITHOUT 200 CLICKS. The board keeps its draft in the tab's
// sessionStorage (`lib/canvas/store/draft-persist.ts`, one slot per project:environment, format
// version 2) and RESTORES it on load when the slot was seeded for the same scope — that is the
// autosave, and "a reload restores the last step" is one of the invariants under test. So the seeder:
//
//   1. lets a person's gestures put ONE card of each seeded kind on the board (the caller adds a
//      service, a queue and a bucket through the Add palette), so every template is a node the
//      product itself built, with the config defaults it really writes;
//   2. reads the draft slot those gestures wrote, and clones the templates up to N cards — exactly
//      what ⌘D does (`duplicateNodes` in `lib/canvas/store/document-store.ts`): a structured clone, a
//      fresh `<kind>-<8 hex>` id and a unique name — laid out on a grid;
//   3. writes the result back through an INIT SCRIPT and reloads.
//
// WHY AN INIT SCRIPT, AND NOT `sessionStorage.setItem` BEFORE `reload()`. The workbench flushes the
// in-memory draft on `pagehide` (`design-project-workbench.tsx`), so a slot written while the old
// page is alive is overwritten by the three-card draft on the way out. An init script runs in the NEW
// document before any of its scripts, after the old one is gone, and a one-shot token in the same
// storage keeps it from re-seeding on every later reload — which would turn "a reload restores the
// last step" into "a reload restores the seed" and pass a broken autosave.
//
// Every clone is drawn from the run's seeded generator (ids, which template, names), so the same
// seed builds the same board.

import { expect, type Page } from "@playwright/test";

import type { Rng } from "../exercise/rng";

/** The kinds the exercise seeds and adds: no variant step in the palette, and none of them collapses into a collection card. */
export const SEED_KINDS = ["service", "queue", "bucket"] as const;

/** One of {@link SEED_KINDS}. */
export type SeedKind = (typeof SEED_KINDS)[number];

/** The palette label that adds each kind (`addService` in `architecture-canvas.spec.ts` uses the same). */
export const PALETTE_LABEL: Readonly<Record<SeedKind, string>> = { service: "Service", queue: "Queue", bucket: "Bucket" };

/** Prefix of every draft slot — `DRAFT_STORAGE_PREFIX` in `lib/canvas/store/draft-persist.ts`. */
export const DRAFT_PREFIX = "design-project-canvas-draft:";

/** The draft format this seeder writes — `DRAFT_VERSION` there. A different one is refused, not guessed at. */
const DRAFT_VERSION = 2;

/** The one-shot marker the init script leaves, so it seeds exactly one load. */
const SEED_TOKEN_KEY = "px-l2-canvas-seed-token";

/** Grid spacing, wide enough that no two cards overlap and every handle is hittable. */
const GRID = { x: 340, y: 220 };

/** What a seeding pass built. */
export interface SeededCanvas {
	/** The sessionStorage key of the draft slot. */
	key: string;
	/** Every drawn design card's id, templates included. */
	ids: string[];
	/** How many cards of each seeded kind. */
	byKind: Record<SeedKind, number>;
}

/** A plain JSON object. The draft is read as data, narrowed field by field — never cast. */
export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** True for one of the seeded kinds. */
export function isSeedKind(value: unknown): value is SeedKind {
	return value === "service" || value === "queue" || value === "bucket";
}

/** A node's kind, or null when the stored node does not carry one. */
function kindOf(node: unknown): string | null {
	if (!isRecord(node) || !isRecord(node.data)) return null;
	return typeof node.data.kind === "string" ? node.data.kind : null;
}

/** Every draft slot in this tab's sessionStorage, as [key, raw]. */
async function draftSlots(page: Page): Promise<[string, string][]> {
	return page.evaluate((prefix) => {
		const out: [string, string][] = [];
		for (let i = 0; i < sessionStorage.length; i += 1) {
			const key = sessionStorage.key(i);
			if (key === null || !key.startsWith(prefix)) continue;
			const raw = sessionStorage.getItem(key);
			if (raw !== null) out.push([key, raw]);
		}
		return out;
	}, DRAFT_PREFIX);
}

/**
 * The draft slot of the board on screen: the one slot whose state was seeded for a scope. Raises when
 * there is none or more than one — a seed written into the wrong slot would be silently ignored by
 * the board, and the "200-node" run would measure three cards.
 */
export async function readDraftSlot(page: Page): Promise<{ key: string; envelope: Record<string, unknown>; state: Record<string, unknown> }> {
	const slots: { key: string; envelope: Record<string, unknown>; state: Record<string, unknown> }[] = [];
	for (const [key, raw] of await draftSlots(page)) {
		const envelope: unknown = JSON.parse(raw);
		if (!isRecord(envelope) || !isRecord(envelope.state)) continue;
		const seed = envelope.state.seed;
		if (!isRecord(seed) || typeof seed.scope !== "string" || key !== `${DRAFT_PREFIX}${seed.scope}`) continue;
		slots.push({ key, envelope, state: envelope.state });
	}
	if (slots.length !== 1) {
		throw new Error(`expected exactly one scoped canvas draft in sessionStorage, found ${slots.length} — the seeder cannot tell which board is on screen`);
	}
	const [slot] = slots;
	if (slot.envelope.version !== DRAFT_VERSION) {
		throw new Error(`the canvas draft is format ${String(slot.envelope.version)}, and this seeder writes ${DRAFT_VERSION} — read lib/canvas/store/draft-persist.ts before teaching it the new one`);
	}
	return slot;
}

/**
 * Grow the board on screen to `size` drawn cards of the seeded kinds, then reload onto it.
 *
 * Precondition: the caller has added at least one card of every {@link SEED_KINDS} kind through the
 * UI (the templates). Postcondition: the board shows exactly `size` design cards, laid out on a grid,
 * restored from the draft — asserted here, so a seed the board declined never reaches a measurement.
 */
export async function seedCanvasDesign(page: Page, size: number, rng: Rng): Promise<SeededCanvas> {
	const { key, envelope, state } = await readDraftSlot(page);
	const nodes = state.designNodes;
	if (!Array.isArray(nodes)) throw new Error("the canvas draft has no designNodes array");

	const templates = new Map<SeedKind, Record<string, unknown>>();
	for (const n of nodes) {
		const kind = kindOf(n);
		if (isSeedKind(kind) && isRecord(n) && !templates.has(kind)) templates.set(kind, n);
	}
	for (const kind of SEED_KINDS) {
		if (!templates.has(kind)) throw new Error(`no ${kind} card on the board to clone — add one through the palette before seeding`);
	}
	const drawn = nodes.filter((n) => isSeedKind(kindOf(n)));
	if (drawn.length > size) throw new Error(`the board already has ${drawn.length} seeded cards, more than the ${size} asked for`);

	const taken = new Set<string>();
	for (const n of drawn) {
		if (isRecord(n) && isRecord(n.data) && isRecord(n.data.config) && typeof n.data.config.name === "string") taken.add(n.data.config.name);
	}
	const clones: Record<string, unknown>[] = [];
	for (let i = drawn.length; i < size; i += 1) {
		const kind = rng.pick(SEED_KINDS);
		const template = templates.get(kind);
		if (template === undefined) throw new Error(`no ${kind} template`);
		const clone: unknown = structuredClone(template);
		if (!isRecord(clone)) throw new Error(`the ${kind} template is not a node`);
		const data = clone.data;
		if (!isRecord(data)) throw new Error(`the ${kind} template has no data`);
		const config = data.config;
		if (!isRecord(config)) throw new Error(`the ${kind} template has no config`);
		const base = typeof config.name === "string" && config.name !== "" ? config.name : kind;
		let name = `${base}-px${i}`;
		while (taken.has(name)) name = `${name}x`;
		taken.add(name);
		clone.id = `${kind}-${rng.hex8()}`;
		config.name = name;
		// A cloned service starts with no connections: the sequence draws its own, and a binding copied
		// from the template would name a target by name only and point every clone at the same queue.
		if (kind === "service") config.bindings = [];
		clones.push(clone);
	}

	const all = [...drawn, ...clones];
	const cols = Math.max(1, Math.ceil(Math.sqrt(all.length * 1.6)));
	const positions: Record<string, { x: number; y: number }> = isRecord(state.positions) ? { ...readPositions(state.positions) } : {};
	const ids: string[] = [];
	const byKind: Record<SeedKind, number> = { service: 0, queue: 0, bucket: 0 };
	all.forEach((n, i) => {
		if (!isRecord(n) || typeof n.id !== "string") return;
		ids.push(n.id);
		const kind = kindOf(n);
		if (isSeedKind(kind)) byKind[kind] += 1;
		positions[n.id] = { x: (i % cols) * GRID.x, y: Math.floor(i / cols) * GRID.y };
	});
	const nextState = { ...state, designNodes: [...nodes, ...clones], positions, arranged: true };
	const value = JSON.stringify({ ...envelope, state: nextState });
	const token = `seed-${rng.seed}-${size}-${Date.now()}`;

	await page.addInitScript(
		({ slot, draft, marker, tokenKey }) => {
			if (sessionStorage.getItem(tokenKey) === marker) return;
			sessionStorage.setItem(slot, draft);
			sessionStorage.setItem(tokenKey, marker);
		},
		{ slot: key, draft: value, marker: token, tokenKey: SEED_TOKEN_KEY },
	);
	await page.reload();
	await expect(page.getByRole("button", { name: "Add", exact: true }).first()).toBeVisible({ timeout: 60_000 });
	await expect
		.poll(() => page.locator(".react-flow__node").count(), {
			message: `the board restored the seeded ${size}-card draft`,
			timeout: 60_000,
		})
		.toBe(size);
	return { key, ids, byKind };
}

/** A stored positions map, keeping only entries that are real points. */
function readPositions(value: Record<string, unknown>): Record<string, { x: number; y: number }> {
	const out: Record<string, { x: number; y: number }> = {};
	for (const [id, p] of Object.entries(value)) {
		if (isRecord(p) && typeof p.x === "number" && typeof p.y === "number") out[id] = { x: p.x, y: p.y };
	}
	return out;
}
