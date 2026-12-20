// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
//
// THE CANVAS EXERCISE — THREE READINGS OF ONE BOARD, AND THE GESTURES THAT MOVE IT (spec §4.1, #9380).
//
// After every step of a seeded sequence the board is read THREE ways, in one `page.evaluate`, and the
// three must agree:
//
//   · the STORE — the board's own document store (`lib/canvas/store/document-store.ts`), reached
//     through the React context the workbench publishes it in (`CanvasStoreProvider`). It is what
//     every other surface derives from: the render, the autosave, the pending-changes diff, save.
//   · the RENDER — what React Flow actually drew: one `.react-flow__node[data-id]` per card at the
//     `translate(x, y)` its wrapper carries, one `.react-flow__edge[data-id]` per connection.
//   · the AUTOSAVE — the draft slot in sessionStorage (`lib/canvas/store/draft-persist.ts`), which is
//     what a reload restores. There is no server autosave: the draft IS the autosave.
//
// Agreement is: the same cards (by id); every card drawn where the store places it; the same
// connections, derived from the services' bindings exactly as `deriveEdges` derives them; no drawn
// connection whose end is not a drawn card (an orphan edge); and a draft equal to the store — node
// for node, config for config, position for position.
//
// HOW THE STORE IS REACHED, AND WHAT THAT COSTS. The console exposes no test hook, and this lane adds
// none to product code. React keeps each element's fiber on the DOM node (`__reactFiber$<id>`); the
// probe walks up from `.react-flow` to the first context value carrying a `board` whose `document` has
// `getState`, which is the `CanvasStoreContextValue` shape. That is React-internal: if a React upgrade
// renames the key, the probe finds nothing, and `readBoard` RAISES naming the probe — it never reads a
// missing store as an empty one, which would make every comparison vacuous.
//
// THE MODEL. Each gesture has a stated effect on the document (an add adds one card of its kind and
// moves nothing else; a drag moves one card; a connect adds one binding to one service; a delete
// removes one card). The store's document is compared with the effect after every step, and the
// runner keeps the undo history it EXPECTS (`past`, `future`), so undo must restore the exact document
// before the step it undoes and redo the exact one after — positions included.

import { expect, type Locator, type Page } from "@playwright/test";

import { isSeedKind, PALETTE_LABEL, type SeedKind, SEED_KINDS } from "../helpers/seed-canvas";
import type { Rng } from "./rng";

// ── the three readings ───────────────────────────────────────────────────────────────────────────

/** One design card as the store or the draft holds it. `config` is canonical JSON (sorted keys). */
export interface DocNode {
	id: string;
	kind: string;
	name: string;
	config: string;
	x: number | null;
	y: number | null;
}

/** A design, reduced to what the comparisons read: drawn cards sorted by id, connection ids sorted. */
export interface BoardDoc {
	nodes: DocNode[];
	edges: string[];
}

/** What React Flow drew. */
export interface RenderDoc {
	cards: { id: string; x: number | null; y: number | null }[];
	edges: string[];
}

/** One reading of the board, all three views taken in the same task. */
export interface BoardReading {
	store: BoardDoc | null;
	draft: BoardDoc | null;
	render: RenderDoc;
	/** Why the store or the draft could not be read; null when both were. */
	problem: string | null;
}

/**
 * Read the store, the render and the autosave in ONE task, so no React commit can land between them.
 *
 * Everything inside runs in the page and must be self-contained. The drawn set is the store's design
 * nodes minus the kinds the board never draws as a card (`project`, `cluster`, `network`, as
 * `canvas-flow.tsx` filters them), minus kinds the view hides, minus kinds collapsed into a
 * `collection:<kind>` card (none of the seeded kinds collapse).
 */
export async function readBoard(page: Page): Promise<BoardReading> {
	return page.evaluate((prefix) => {
		/** A plain object. */
		const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
		/** JSON with object keys sorted, so two equal configs serialise identically. */
		const stable = (v: unknown): string => {
			if (Array.isArray(v)) return `[${v.map(stable).join(",")}]`;
			if (isObj(v)) return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stable(v[k])}`).join(",")}}`;
			return JSON.stringify(v) ?? "null";
		};
		const NEVER_DRAWN = new Set(["project", "cluster", "network"]);

		// ── render
		const flow = document.querySelector(".react-flow");
		const parseTransform = (el: Element): { x: number | null; y: number | null } => {
			const t = el instanceof HTMLElement ? el.style.transform : "";
			const m = /translate\(\s*(-?[\d.]+)px\s*,\s*(-?[\d.]+)px\s*\)/.exec(t);
			return m ? { x: Number(m[1]), y: Number(m[2]) } : { x: null, y: null };
		};
		const collections = new Set<string>();
		const cards: { id: string; x: number | null; y: number | null }[] = [];
		for (const el of flow ? [...flow.querySelectorAll(".react-flow__node[data-id]")] : []) {
			const id = el.getAttribute("data-id") ?? "";
			if (id.startsWith("collection:")) {
				collections.add(id.slice("collection:".length));
				continue;
			}
			cards.push({ id, ...parseTransform(el) });
		}
		const renderEdges = flow ? [...flow.querySelectorAll(".react-flow__edge[data-id]")].map((el) => el.getAttribute("data-id") ?? "") : [];

		// ── a design (store or draft) → the comparable doc
		const toDoc = (designNodes: unknown, positions: unknown, hidden: Set<string>): BoardDocShape => {
			const nodes: DocNodeShape[] = [];
			const raw = Array.isArray(designNodes) ? designNodes : [];
			const byKindName = new Map<string, string>();
			for (const n of raw) {
				if (!isObj(n) || typeof n.id !== "string" || !isObj(n.data) || typeof n.data.kind !== "string") continue;
				const kind = n.data.kind;
				if (NEVER_DRAWN.has(kind) || hidden.has(kind) || collections.has(kind)) continue;
				const config = isObj(n.data.config) ? n.data.config : {};
				const name = typeof config.name === "string" ? config.name : "";
				const p = isObj(positions) ? positions[n.id] : undefined;
				nodes.push({
					id: n.id,
					kind,
					name,
					config: stable(config),
					x: isObj(p) && typeof p.x === "number" ? p.x : null,
					y: isObj(p) && typeof p.y === "number" ? p.y : null,
				});
				byKindName.set(`${kind}\u0000${name}`, n.id);
			}
			// The edges `deriveEdges` (lib/canvas/store/derive.ts) draws for a service's bindings:
			// target found by (kind, name), one edge per (service, target).
			const edges = new Set<string>();
			for (const n of raw) {
				if (!isObj(n) || typeof n.id !== "string" || !isObj(n.data) || n.data.kind !== "service") continue;
				if (!nodes.some((d) => d.id === n.id)) continue;
				const config = isObj(n.data.config) ? n.data.config : {};
				const bindings = Array.isArray(config.bindings) ? config.bindings : [];
				for (const b of bindings) {
					if (!isObj(b) || !isObj(b.target) || typeof b.target.kind !== "string" || typeof b.target.name !== "string") continue;
					const target = byKindName.get(`${b.target.kind}\u0000${b.target.name}`);
					if (target !== undefined) edges.add(`bind:${n.id}->${target}`);
				}
			}
			nodes.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
			return { nodes, edges: [...edges].sort() };
		};
		interface DocNodeShape { id: string; kind: string; name: string; config: string; x: number | null; y: number | null }
		interface BoardDocShape { nodes: DocNodeShape[]; edges: string[] }

		// ── store, through the context the workbench publishes it in
		let store: BoardDocShape | null = null;
		let problem: string | null = null;
		let scope: string | null = null;
		const fiberKey = flow ? Object.keys(flow).find((k) => k.startsWith("__reactFiber$")) : undefined;
		let fiber: unknown = flow && fiberKey ? Reflect.get(flow, fiberKey) : null;
		let hops = 0;
		while (isObj(fiber) && hops < 400) {
			hops += 1;
			const props = fiber.memoizedProps;
			const value = isObj(props) ? props.value : undefined;
			if (isObj(value) && isObj(value.board) && "scope" in value) {
				const doc = value.board.document;
				const view = value.board.view;
				const getDoc = isObj(doc) || typeof doc === "function" ? Reflect.get(Object(doc), "getState") : undefined;
				const getView = isObj(view) || typeof view === "function" ? Reflect.get(Object(view), "getState") : undefined;
				if (typeof getDoc === "function") {
					const state: unknown = getDoc();
					const viewState: unknown = typeof getView === "function" ? getView() : null;
					const hidden = new Set<string>(
						isObj(viewState) && Array.isArray(viewState.hiddenKinds) ? viewState.hiddenKinds.filter((k): k is string => typeof k === "string") : [],
					);
					if (isObj(state)) {
						store = toDoc(state.designNodes, state.positions, hidden);
						scope = typeof value.scope === "string" ? value.scope : null;
					}
					break;
				}
			}
			fiber = fiber.return;
		}
		if (store === null) problem = `the store probe found no CanvasStoreProvider value above .react-flow (${fiberKey ? `walked ${hops} fiber(s)` : "no React fiber on the element"})`;

		// ── the autosave: the draft slot of the store's scope
		let draft: BoardDocShape | null = null;
		if (scope !== null) {
			const raw = sessionStorage.getItem(`${prefix}${scope}`);
			if (raw === null) {
				problem = problem ?? `no draft slot ${prefix}${scope} in sessionStorage`;
			} else {
				const parsed: unknown = JSON.parse(raw);
				const state = isObj(parsed) ? parsed.state : undefined;
				if (isObj(state)) draft = toDoc(state.designNodes, state.positions, new Set());
				else problem = problem ?? "the draft slot holds no state";
			}
		}
		return { store, draft, render: { cards, edges: renderEdges.sort() }, problem };
	}, "design-project-canvas-draft:");
}

// ── comparisons ──────────────────────────────────────────────────────────────────────────────────

/** How far a drawn card may sit from the store's position before it is "somewhere else". */
const POSITION_TOLERANCE = 0.5;

/** The invariants, worded as the symptom a finding names. */
export const INVARIANT = {
	cards: "the drawn cards differ from the store's design",
	positions: "a card is drawn somewhere other than where the store places it",
	edges: "the drawn connections differ from the store's bindings",
	orphan: "a connection is drawn to a card that is not on the board",
	autosave: "the autosaved draft differs from the store",
	effect: "the design changed in a way the gesture does not",
	undo: "undo did not restore the exact document before the step",
	redo: "redo did not restore the exact document after the step",
	reload: "a reload did not restore the last step",
} as const;

/** One invariant name. */
export type InvariantKey = keyof typeof INVARIANT;

/** One broken invariant, with what was read. */
export interface Breach {
	invariant: InvariantKey;
	detail: string;
}

/** The symmetric difference of two id lists, as a short sentence. */
function setDiff(label: string, a: readonly string[], b: readonly string[], aName: string, bName: string): string | null {
	const sa = new Set(a);
	const sb = new Set(b);
	const onlyA = a.filter((x) => !sb.has(x));
	const onlyB = b.filter((x) => !sa.has(x));
	if (onlyA.length === 0 && onlyB.length === 0) return null;
	return `${label}: ${onlyA.length} only in the ${aName} (${onlyA.slice(0, 4).join(", ")}), ${onlyB.length} only in the ${bName} (${onlyB.slice(0, 4).join(", ")})`;
}

/** The ends of a connection id the board draws (`bind:<src>-><tgt>`, or `<type>:<src>-><tgt>` when re-pointed). */
function edgeEnds(id: string): [string, string] | null {
	const m = /^[^:]*:(.+)->(.+)$/.exec(id) ?? /^(.+)->(.+)$/.exec(id);
	return m ? [m[1], m[2]] : null;
}

/** Store versus render versus autosave. Empty when the three agree. */
export function agreement(r: BoardReading): Breach[] {
	const out: Breach[] = [];
	if (r.store === null) return out; // the caller raises on an unreadable store; see readBoard
	const storeIds = r.store.nodes.map((n) => n.id);
	const cardIds = r.render.cards.map((c) => c.id);
	const cards = setDiff("cards", storeIds, cardIds, "store", "render");
	if (cards) out.push({ invariant: "cards", detail: cards });

	const byId = new Map(r.store.nodes.map((n) => [n.id, n]));
	const misplaced: string[] = [];
	for (const c of r.render.cards) {
		const n = byId.get(c.id);
		if (n === undefined) continue;
		if (c.x === null || c.y === null || n.x === null || n.y === null || Math.abs(c.x - n.x) > POSITION_TOLERANCE || Math.abs(c.y - n.y) > POSITION_TOLERANCE) {
			misplaced.push(`${c.id} drawn at (${c.x}, ${c.y}), stored at (${n.x}, ${n.y})`);
		}
	}
	if (misplaced.length > 0) out.push({ invariant: "positions", detail: `${misplaced.length} card(s): ${misplaced.slice(0, 3).join("; ")}` });

	const edges = setDiff("connections", r.store.edges, r.render.edges, "store", "render");
	if (edges) out.push({ invariant: "edges", detail: edges });

	const drawn = new Set(cardIds);
	const orphans = r.render.edges.filter((e) => {
		const ends = edgeEnds(e);
		return ends === null || !drawn.has(ends[0]) || !drawn.has(ends[1]);
	});
	if (orphans.length > 0) out.push({ invariant: "orphan", detail: `${orphans.length} edge(s): ${orphans.slice(0, 4).join(", ")}` });

	if (r.draft === null) {
		out.push({ invariant: "autosave", detail: r.problem ?? "no draft could be read" });
	} else {
		const d = docDifference(r.store, r.draft);
		if (d !== null) out.push({ invariant: "autosave", detail: `store vs draft — ${d}` });
	}
	return out;
}

/** Null when two docs are the same design (cards, configs, positions, connections); else what differs. */
export function docDifference(a: BoardDoc, b: BoardDoc): string | null {
	const ids = setDiff("cards", a.nodes.map((n) => n.id), b.nodes.map((n) => n.id), "first", "second");
	if (ids) return ids;
	const bById = new Map(b.nodes.map((n) => [n.id, n]));
	const changed: string[] = [];
	for (const n of a.nodes) {
		const m = bById.get(n.id);
		if (m === undefined) continue;
		if (n.config !== m.config || n.kind !== m.kind) changed.push(`${n.id} config`);
		else if (n.x !== m.x || n.y !== m.y) changed.push(`${n.id} position (${n.x}, ${n.y}) vs (${m.x}, ${m.y})`);
	}
	if (changed.length > 0) return `${changed.length} card(s) differ: ${changed.slice(0, 3).join("; ")}`;
	return setDiff("connections", a.edges, b.edges, "first", "second");
}

/** What a step did to the store's document: cards added, removed, re-configured, moved. */
export interface DocDelta {
	added: DocNode[];
	removed: DocNode[];
	reconfigured: string[];
	moved: string[];
	newEdges: string[];
}

/** The delta from `before` to `after`. */
export function delta(before: BoardDoc, after: BoardDoc): DocDelta {
	const was = new Map(before.nodes.map((n) => [n.id, n]));
	const now = new Map(after.nodes.map((n) => [n.id, n]));
	const old = new Set(before.edges);
	return {
		added: after.nodes.filter((n) => !was.has(n.id)),
		removed: before.nodes.filter((n) => !now.has(n.id)),
		reconfigured: after.nodes.filter((n) => was.has(n.id) && was.get(n.id)?.config !== n.config).map((n) => n.id),
		moved: after.nodes.filter((n) => {
			const p = was.get(n.id);
			return p !== undefined && (p.x !== n.x || p.y !== n.y);
		}).map((n) => n.id),
		newEdges: after.edges.filter((e) => !old.has(e)),
	};
}

/**
 * Read until the render has caught up with the store (or `ms` passes), and return the last reading
 * with whatever still disagrees. React commits asynchronously, so one read straight after a gesture
 * can catch a render one frame behind; a disagreement that outlives the window is the finding.
 * RAISES when the store cannot be read at all — see the header.
 */
export async function settledReading(page: Page, ms = 5_000): Promise<{ reading: BoardReading; breaches: Breach[] }> {
	const start = Date.now();
	let reading = await readBoard(page);
	let breaches = agreement(reading);
	while (breaches.length > 0 && Date.now() - start < ms) {
		await page.waitForTimeout(150);
		reading = await readBoard(page);
		breaches = agreement(reading);
	}
	if (reading.store === null) throw new Error(`the canvas exercise cannot read the board's store, so no step can be checked: ${reading.problem ?? "unknown"}`);
	return { reading, breaches };
}

// ── gestures ─────────────────────────────────────────────────────────────────────────────────────

/** The board — everything React Flow draws. */
export const board = (page: Page): Locator => page.locator(".react-flow");

/** The workspace rail, the one docked card surface. */
export const rail = (page: Page): Locator => page.getByTestId("workspace-rail");

/** One card by its node id. */
export const cardById = (page: Page, id: string): Locator => board(page).locator(`.react-flow__node[data-id="${id}"]`);

/** The canvas is ready once the toolbar's Add is painted (see `architecture-canvas.spec.ts`). */
export async function waitForBoard(page: Page): Promise<void> {
	await expect(page.getByRole("button", { name: "Add", exact: true }).first()).toBeVisible({ timeout: 60_000 });
}

/**
 * The org the stored persona lands in, read off the URL the app redirects `/` to — the same way
 * `architecture-canvas.spec.ts` reads it.
 */
export async function landOrg(page: Page): Promise<string> {
	await page.goto("/");
	await page.waitForURL((url) => /^\/[^/]+/.test(url.pathname), { timeout: 60_000 });
	const slug = new URL(page.url()).pathname.replace(/^\//, "").replace(/\/.*$/, "");
	if (!slug) throw new Error(`no org slug in ${page.url()}`);
	return slug;
}

/**
 * Create an empty project through the one-screen create ("Blank" needs only a name) and land on its
 * board in edit mode. Hermetic: no cloud account, nothing queued.
 */
export async function openBlankBoard(page: Page, orgSlug: string, name: string): Promise<void> {
	await page.goto(`/${orgSlug}/~/new?source=blank`);
	await page.locator("#project_name").fill(name);
	await page.getByRole("button", { name: /create project/i }).click();
	await waitForBoard(page);
}

/** Close the inspector if it is open, so the board has its full width and no field holds the focus. */
export async function closeInspector(page: Page): Promise<void> {
	if ((await rail(page).getAttribute("data-open").catch(() => null)) !== "true") return;
	await rail(page).getByRole("button", { name: "Close" }).first().click();
	await expect(rail(page)).toHaveAttribute("data-open", "false");
}

/** Take the focus out of any field, so a board chord (⌘Z, Delete, C) reaches the board. */
async function blurFields(page: Page): Promise<void> {
	await page.evaluate(() => {
		const active = document.activeElement;
		if (active instanceof HTMLElement && active.matches("input, textarea, [contenteditable=true], select")) active.blur();
	});
}

/**
 * Give a card the focus the way the keyboard does — `keyboardFocus` in `architecture-canvas.spec.ts`:
 * the board treats a keyboard focus as the selection and pans to it, and tells it apart from a press
 * by the last input, so Shift (bound to nothing on the board) is pressed in between.
 */
export async function keyboardFocus(page: Page, target: Locator): Promise<void> {
	await target.focus();
	await page.keyboard.press("Shift");
	await target.blur();
	await target.focus();
}

/** Add one card of `kind` through the Add palette (the two-part contract of #4589), then close the inspector. */
export async function addCard(page: Page, kind: SeedKind): Promise<void> {
	await closeInspector(page);
	await page.getByRole("button", { name: "Add", exact: true }).first().click();
	const search = page.getByPlaceholder(/search services/i);
	await expect(search).toBeVisible();
	await search.fill(PALETTE_LABEL[kind]);
	await page.getByRole("option", { name: new RegExp(PALETTE_LABEL[kind], "i") }).first().click();
	await expect(search).toBeHidden();
	await expect(page.locator("[data-slot=dialog-overlay]")).toHaveCount(0);
	await closeInspector(page);
}

/** The centre of an element once a pointer there would hit it, or null when nothing in the budget did. */
async function hittableCentre(target: Locator, ms = 5_000): Promise<{ x: number; y: number } | null> {
	const start = Date.now();
	while (Date.now() - start < ms) {
		const box = await target.boundingBox();
		if (box) {
			const centre = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
			const hit = await target.evaluate((el, p) => {
				const top = document.elementFromPoint(p.x, p.y);
				return top !== null && (top === el || el.contains(top));
			}, centre);
			if (hit) return centre;
		}
		await target.page().waitForTimeout(100);
	}
	return null;
}

/**
 * Bring a card where a pointer can press it, and return the point to press — or null when no point of
 * it was hittable. A card in view is left exactly as it is: a press on an unselected card selects it
 * ALONE and drags it. Only a card out of view is first focused from the keyboard, which pans the
 * board to it.
 */
export async function dragHandle(page: Page, id: string): Promise<{ x: number; y: number } | null> {
	await closeInspector(page);
	const card = cardById(page, id);
	const inView = await hittableCentre(card, 500);
	if (inView !== null) return inView;
	await keyboardFocus(page, card);
	await page.waitForTimeout(250);
	return hittableCentre(card);
}

/** Press at `from`, move by (dx, dy) in `steps` pointer moves, release. */
export async function dragFrom(page: Page, from: { x: number; y: number }, dx: number, dy: number, steps = 12): Promise<void> {
	await page.mouse.move(from.x, from.y);
	await page.mouse.down();
	await page.mouse.move(from.x + dx, from.y + dy, { steps });
	await page.mouse.up();
}

/** Drag a card by (dx, dy) screen pixels with the mouse. False when it could not be pressed. */
export async function dragCard(page: Page, id: string, dx: number, dy: number, steps = 12): Promise<boolean> {
	const from = await dragHandle(page, id);
	if (from === null) return false;
	await dragFrom(page, from, dx, dy, steps);
	return true;
}

/**
 * Connect a service to one of the cards the connect menu offers (C on a focused service — the
 * keyboard path), choosing the offered target with `rng`. Returns the label chosen, or null when the
 * menu offered no existing card (only "New …" rows).
 */
export async function connectFrom(page: Page, serviceId: string, rng: Rng): Promise<string | null> {
	await closeInspector(page);
	await keyboardFocus(page, cardById(page, serviceId));
	await page.keyboard.press("c");
	const menu = page.getByRole("menu");
	await expect(menu).toBeVisible();
	const items = menu.getByRole("menuitem");
	const labels = (await items.allInnerTexts()).map((t) => t.trim());
	const offered = labels.map((label, index) => ({ label, index })).filter((o) => !/^New\b/.test(o.label));
	if (offered.length === 0) {
		await page.keyboard.press("Escape");
		return null;
	}
	const choice = rng.pick(offered);
	await items.nth(choice.index).click();
	await expect(menu).toBeHidden();
	await closeInspector(page);
	return choice.label;
}

/** Delete a card from the keyboard (focus it, press Delete) — the path `canvas.delete-resource` records. */
export async function deleteCard(page: Page, id: string): Promise<void> {
	await closeInspector(page);
	await keyboardFocus(page, cardById(page, id));
	await page.keyboard.press("Delete");
}

/** ⌘Z with no field focused. */
export async function undo(page: Page): Promise<void> {
	await closeInspector(page);
	await blurFields(page);
	await page.keyboard.press("ControlOrMeta+z");
}

/** ⌘⇧Z with no field focused. */
export async function redo(page: Page): Promise<void> {
	await closeInspector(page);
	await blurFields(page);
	await page.keyboard.press("ControlOrMeta+Shift+z");
}

// ── the sequence ─────────────────────────────────────────────────────────────────────────────────

/** The gestures a sequence is drawn from. */
export type StepKind = "add" | "drag" | "connect" | "delete" | "undo" | "redo" | "reload";

/** How often each gesture is drawn. Reload is rare: it clears the undo history. */
const WEIGHTS: Readonly<Record<StepKind, number>> = { add: 18, drag: 24, connect: 16, delete: 14, undo: 16, redo: 8, reload: 4 };

/** One step as it was driven: printed in the report and in a finding's repro. */
export interface StepRecord {
	index: number;
	kind: StepKind;
	detail: string;
}

/** One broken invariant at one step. */
export interface Violation extends Breach {
	step: number;
	/** The gesture after which it broke; `seed` is the board as seeded, `final` the closing checks. */
	stepKind: StepKind | "seed" | "final";
}

/** A sequence's outcome. */
export interface SequenceResult {
	steps: StepRecord[];
	violations: Violation[];
	/** The document the sequence ended on, as the store held it. */
	final: BoardDoc;
}

/** The most violations one sequence records before it stops: past this, the board is not the one the model describes. */
const VIOLATION_CAP = 20;

/** Ids of the seeded kinds in a doc, optionally of one kind. */
function seededIds(doc: BoardDoc, kind?: SeedKind): string[] {
	return doc.nodes.filter((n) => (kind === undefined ? isSeedKind(n.kind) : n.kind === kind)).map((n) => n.id);
}

/**
 * Drive `count` seeded steps on the board on screen, checking agreement and the model after each,
 * then undo every step the model still holds (each one checked), redo them all, and reload once:
 * "undo after N steps restores the exact document" and "a reload restores the last step".
 */
export async function runSequence(page: Page, rng: Rng, count: number): Promise<SequenceResult> {
	const steps: StepRecord[] = [];
	const violations: Violation[] = [];
	const first = await settledReading(page);
	for (const b of first.breaches) violations.push({ ...b, step: 0, stepKind: "seed" });
	let current: BoardDoc = first.reading.store ?? { nodes: [], edges: [] };
	let past: BoardDoc[] = [];
	let future: BoardDoc[] = [];

	/** Record a breach, capped. */
	const breach = (step: number, stepKind: Violation["stepKind"], b: Breach) => {
		if (violations.length < VIOLATION_CAP) violations.push({ ...b, step, stepKind });
	};

	/** Read after a step, check agreement, and return the store's doc. */
	const observe = async (step: number, kind: Violation["stepKind"]): Promise<BoardDoc> => {
		const { reading, breaches } = await settledReading(page);
		for (const b of breaches) breach(step, kind, b);
		return reading.store ?? current;
	};

	/** One undo, checked against the history the model expects. */
	const doUndo = async (step: number) => {
		await undo(page);
		const after = await observe(step, "undo");
		const expected = past.length > 0 ? past[past.length - 1] : current;
		const diff = docDifference(expected, after);
		if (diff !== null) breach(step, "undo", { invariant: "undo", detail: diff });
		if (past.length > 0) {
			future = [current, ...future];
			past = past.slice(0, -1);
		}
		current = after;
	};

	/** One redo, checked against the history the model expects. */
	const doRedo = async (step: number) => {
		await redo(page);
		const after = await observe(step, "redo");
		const expected = future.length > 0 ? future[0] : current;
		const diff = docDifference(expected, after);
		if (diff !== null) breach(step, "redo", { invariant: "redo", detail: diff });
		if (future.length > 0) {
			past = [...past, current];
			future = future.slice(1);
		}
		current = after;
	};

	/** A gesture that edits the document: on success the model takes a checkpoint, as the store does. */
	const edited = (after: BoardDoc) => {
		past = [...past, current].slice(-50);
		future = [];
		current = after;
	};

	for (let i = 1; i <= count && violations.length < VIOLATION_CAP; i += 1) {
		const seeded = seededIds(current);
		const services = seededIds(current, "service");
		const weights: Record<StepKind, number> = {
			...WEIGHTS,
			drag: seeded.length > 0 ? WEIGHTS.drag : 0,
			delete: seeded.length > 1 ? WEIGHTS.delete : 0,
			connect: services.length > 0 ? WEIGHTS.connect : 0,
			undo: past.length > 0 ? WEIGHTS.undo : 0,
			redo: future.length > 0 ? WEIGHTS.redo : 0,
		};
		const kind = rng.weighted(weights);
		if (kind === "add") {
			const k = rng.pick(SEED_KINDS);
			steps.push({ index: i, kind, detail: `add a ${k}` });
			await addCard(page, k);
			const after = await observe(i, kind);
			const d = delta(current, after);
			if (d.added.length !== 1 || d.added[0].kind !== k || d.removed.length > 0 || d.reconfigured.length > 0 || d.moved.length > 0) {
				breach(i, kind, { invariant: "effect", detail: `expected one new ${k}; got +${d.added.length} (${d.added.map((n) => n.kind).join(",")}) −${d.removed.length}, ${d.reconfigured.length} reconfigured, ${d.moved.length} moved` });
			}
			edited(after);
		} else if (kind === "drag") {
			const id = rng.pick(seeded);
			const dx = 40 + rng.int(160);
			const dy = 30 + rng.int(120);
			steps.push({ index: i, kind, detail: `drag ${id} by (${dx}, ${dy})` });
			if (!(await dragCard(page, id, dx, dy))) {
				steps[steps.length - 1].detail += " — not hittable, skipped";
				continue;
			}
			const after = await observe(i, kind);
			const d = delta(current, after);
			if (d.added.length > 0 || d.removed.length > 0 || d.reconfigured.length > 0 || d.moved.length !== 1 || d.moved[0] !== id) {
				breach(i, kind, { invariant: "effect", detail: `expected only ${id} to move; moved [${d.moved.slice(0, 4).join(", ")}], +${d.added.length} −${d.removed.length}, ${d.reconfigured.length} reconfigured` });
			}
			if (d.moved.length > 0 || d.added.length > 0 || d.removed.length > 0 || d.reconfigured.length > 0) edited(after);
		} else if (kind === "connect") {
			const id = rng.pick(services);
			const chosen = await connectFrom(page, id, rng);
			steps.push({ index: i, kind, detail: `connect ${id} to ${chosen ?? "(nothing offered)"}` });
			if (chosen === null) continue;
			const after = await observe(i, kind);
			const d = delta(current, after);
			const fromHere = d.newEdges.filter((e) => e.startsWith(`bind:${id}->`));
			if (d.added.length > 0 || d.removed.length > 0 || d.moved.length > 0 || d.reconfigured.length !== 1 || d.reconfigured[0] !== id || fromHere.length !== 1) {
				breach(i, kind, { invariant: "effect", detail: `expected one new connection from ${id}; ${fromHere.length} new from it, ${d.reconfigured.length} reconfigured, +${d.added.length} −${d.removed.length}, ${d.moved.length} moved` });
			}
			edited(after);
		} else if (kind === "delete") {
			const id = rng.pick(seeded);
			steps.push({ index: i, kind, detail: `delete ${id}` });
			await deleteCard(page, id);
			const after = await observe(i, kind);
			const d = delta(current, after);
			// Removing a card may also drop the bindings that named it, so only services may be re-configured.
			const services = new Set(seededIds(current, "service"));
			if (d.removed.length !== 1 || d.removed[0].id !== id || d.added.length > 0 || d.moved.length > 0 || d.reconfigured.some((r) => !services.has(r))) {
				breach(i, kind, { invariant: "effect", detail: `expected ${id} removed; −[${d.removed.map((n) => n.id).join(", ")}] +${d.added.length}, ${d.moved.length} moved, reconfigured [${d.reconfigured.slice(0, 4).join(", ")}]` });
			}
			edited(after);
		} else if (kind === "undo") {
			steps.push({ index: i, kind, detail: "undo" });
			await doUndo(i);
		} else if (kind === "redo") {
			steps.push({ index: i, kind, detail: "redo" });
			await doRedo(i);
		} else {
			steps.push({ index: i, kind, detail: "reload" });
			await reloadBoard(page, current.nodes.length);
			const after = await observe(i, kind);
			const diff = docDifference(current, after);
			if (diff !== null) breach(i, kind, { invariant: "reload", detail: diff });
			// The undo history belongs to one page load (`hydrate` starts it empty), and so does the model's.
			past = [];
			future = [];
			current = after;
		}
	}

	// Undo everything the model holds, one step at a time, then redo it all: the board must come back
	// to the exact document it started the run from, and then to the one it ended on.
	const ended = current;
	const unwind = past.length;
	for (let u = 0; u < unwind && violations.length < VIOLATION_CAP; u += 1) {
		steps.push({ index: count + 1 + u, kind: "undo", detail: `unwind ${u + 1}/${unwind}` });
		await doUndo(count + 1 + u);
	}
	for (let u = 0; u < unwind && violations.length < VIOLATION_CAP; u += 1) {
		steps.push({ index: count + 1 + unwind + u, kind: "redo", detail: `rewind ${u + 1}/${unwind}` });
		await doRedo(count + 1 + unwind + u);
	}
	const back = docDifference(ended, current);
	if (back !== null) breach(count + 2 * unwind + 1, "final", { invariant: "redo", detail: `after undoing and redoing all ${unwind} step(s): ${back}` });

	// And a reload restores the last step.
	const last = count + 2 * unwind + 2;
	steps.push({ index: last, kind: "reload", detail: "final reload" });
	await reloadBoard(page, current.nodes.length);
	const reloaded = await observe(last, "reload");
	const diff = docDifference(current, reloaded);
	if (diff !== null) breach(last, "reload", { invariant: "reload", detail: diff });
	return { steps, violations, final: reloaded };
}

/** Reload the board and wait until it has drawn `cards` cards again. */
export async function reloadBoard(page: Page, cards: number): Promise<void> {
	await page.reload();
	await waitForBoard(page);
	await expect.poll(() => page.locator(".react-flow__node").count(), { timeout: 60_000 }).toBe(cards);
}
