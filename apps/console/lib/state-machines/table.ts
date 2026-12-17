// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// THE SHARED TRANSITION-TABLE TYPE (PX-L5, #9383; spec §4.4 step 1).
//
// Every state machine Alethia declares is written in one shape, the shape `ENV_TRANSITIONS`
// (lib/db/env-status.ts) already had: a table keyed by a NAMED EVENT, each event carrying the set of
// states it may fire FROM and the one state it moves TO. An event outside its from-set is refused —
// which is exactly what a compare-and-set on `status = ANY(from)` does in the database, so the same
// table drives the write and the test.
//
// A machine is the table plus the facts a table alone does not say: its states (from the pgEnum),
// where a row starts (`initial`) and where it ends (`terminal`). `machineProblems` holds a machine to
// those facts — a terminal state with a way out, a state nothing reaches, a state with no way out
// that is not called terminal — so a declaration cannot drift from its own enum without failing.
//
// The model-test half (`runModel`) is the seeded-loop property test the spec names as the fallback
// when no property library is added (the Elench-drafts precedent): a seeded PRNG generates sequences
// of legal and illegal events, a caller's world model follows each step, and the caller's invariants
// are checked after every step. A failure carries its seed and a SHRUNK sequence, so it replays
// exactly. No dependency is added for this: the generator is forty lines and its output is
// reproducible from one integer.

/** A legal transition: the states an event may fire FROM, and the one state it moves TO. */
export interface Transition<S extends string> {
	readonly from: readonly S[];
	readonly to: S;
}

/** A transition table: one entry per named event. */
export type TransitionTable<S extends string, E extends string> = { readonly [K in E]: Transition<S> };

/** A declared state machine: its table plus the facts the table does not carry. */
export interface StateMachine<S extends string, E extends string> {
	/** The machine's name, as the inventory names it. */
	readonly name: string;
	/** Every state, in the enum's order. */
	readonly states: readonly S[];
	/** The states a row may be created in. */
	readonly initial: readonly S[];
	/** The states no event leaves (a self-transition is allowed: an idempotent re-write). */
	readonly terminal: readonly S[];
	/** The events. */
	readonly table: TransitionTable<S, E>;
}

/** What one event did to one state. */
export type StepResult<S extends string, E extends string> =
	| { readonly ok: true; readonly event: E; readonly from: S; readonly to: S }
	| { readonly ok: false; readonly event: E; readonly from: S };

/** The events of `machine`, in declaration order. */
export function eventsOf<S extends string, E extends string>(machine: StateMachine<S, E>): E[] {
	return Object.keys(machine.table).filter((k): k is E => Object.hasOwn(machine.table, k));
}

/** Applies `event` to `state`: the table's `to` when `state` is in its from-set, else a refusal. */
export function step<S extends string, E extends string>(
	machine: StateMachine<S, E>,
	state: S,
	event: E,
): StepResult<S, E> {
	const t = machine.table[event];
	return t.from.includes(state) ? { ok: true, event, from: state, to: t.to } : { ok: false, event, from: state };
}

/** The events that may fire from `state`. */
export function enabledEvents<S extends string, E extends string>(machine: StateMachine<S, E>, state: S): E[] {
	return eventsOf(machine).filter((e) => machine.table[e].from.includes(state));
}

/** Every state reachable from the initial states, in the machine's state order. */
export function reachableStates<S extends string, E extends string>(machine: StateMachine<S, E>): S[] {
	const seen = new Set<S>(machine.initial);
	const queue = [...machine.initial];
	for (let s = queue.shift(); s !== undefined; s = queue.shift()) {
		for (const e of enabledEvents(machine, s)) {
			const to = machine.table[e].to;
			if (!seen.has(to)) {
				seen.add(to);
				queue.push(to);
			}
		}
	}
	return machine.states.filter((s) => seen.has(s));
}

/**
 * What is wrong with a declaration, as sentences; [] when nothing is. Checks that every state the
 * table names is a state, that a terminal state has no way out but itself, that every state is
 * reachable from an initial state, and that a state with no way out is declared terminal.
 */
export function machineProblems<S extends string, E extends string>(machine: StateMachine<S, E>): string[] {
	const problems: string[] = [];
	const known = (s: string) => machine.states.some((x) => x === s);
	for (const s of [...machine.initial, ...machine.terminal]) {
		if (!known(s)) problems.push(`${machine.name}: ${s} is not a state`);
	}
	if (machine.initial.length === 0) problems.push(`${machine.name}: no initial state`);
	const events = eventsOf(machine);
	if (events.length === 0) problems.push(`${machine.name}: no events`);
	for (const e of events) {
		const t = machine.table[e];
		if (t.from.length === 0) problems.push(`${machine.name}: event ${e} has an empty from-set`);
		for (const s of [...t.from, t.to]) if (!known(s)) problems.push(`${machine.name}: event ${e} names ${s}, which is not a state`);
		for (const s of t.from) {
			if (machine.terminal.includes(s) && t.to !== s) {
				problems.push(`${machine.name}: event ${e} leaves the terminal state ${s}`);
			}
		}
	}
	const reach = reachableStates(machine);
	for (const s of machine.states) {
		if (!reach.includes(s)) problems.push(`${machine.name}: ${s} is unreachable from ${machine.initial.join("|")}`);
		const out = enabledEvents(machine, s).filter((e) => machine.table[e].to !== s);
		if (out.length === 0 && !machine.terminal.includes(s)) {
			problems.push(`${machine.name}: ${s} has no way out and is not declared terminal`);
		}
	}
	return problems;
}

/** Builds a machine and refuses one with a problem, so a broken declaration fails where it is made. */
export function defineMachine<S extends string, E extends string>(machine: StateMachine<S, E>): StateMachine<S, E> {
	const problems = machineProblems(machine);
	if (problems.length > 0) throw new Error(`invalid state machine:\n${problems.join("\n")}`);
	return machine;
}

// ── seeded model runs ───────────────────────────────────────────────────────────────────────────

/** A seeded PRNG (mulberry32): the same seed yields the same stream on every machine. */
export function seededRandom(seed: number): () => number {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = a;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

/** One element of `items`, chosen by `rng`. */
export function pick<T>(rng: () => number, items: readonly T[]): T {
	if (items.length === 0) throw new Error("pick from an empty list");
	const i = Math.min(items.length - 1, Math.floor(rng() * items.length));
	return items[i];
}

/** How a model run generates and judges sequences. */
export interface ModelRunOptions<S extends string, E extends string, W> {
	readonly machine: StateMachine<S, E>;
	/** How many sequences. */
	readonly sequences: number;
	/** The longest sequence; each is 1..maxLength events. */
	readonly maxLength: number;
	/** The first seed; sequence i uses seed + i. */
	readonly seed: number;
	/** The share of steps that pick ANY event (often illegal) rather than an enabled one. */
	readonly illegalShare?: number;
	/** The world at the start of a sequence, from its seeded stream. */
	readonly start: (rng: () => number) => W;
	/** The machine state a world is in. */
	readonly stateOf: (world: W) => S;
	/** The world after `event` was attempted; `result` is the table's verdict. */
	readonly apply: (world: W, result: StepResult<S, E>) => W;
	/** Every invariant violated by `world` after `result`, as sentences. */
	readonly invariants: (world: W, result: StepResult<S, E>) => string[];
}

/** A violation, replayable from its seed, with the shortest sequence found that still violates. */
export interface ModelFailure<E extends string> {
	readonly seed: number;
	readonly sequence: readonly E[];
	readonly shrunk: readonly E[];
	readonly violations: readonly string[];
}

/** What a model run saw. */
export interface ModelReport<E extends string> {
	readonly sequences: number;
	readonly steps: number;
	readonly refused: number;
	/** Each event's count of applied steps: an event never applied was never really tested. */
	readonly applied: Readonly<Record<string, number>>;
	readonly failures: readonly ModelFailure<E>[];
	/** Every violation sentence seen, with how often: for expected (tracked) violations. */
	readonly seen: Readonly<Record<string, number>>;
}

/** Generates one sequence of `length` events from `rng`, starting in `state` under `opts`. */
function generate<S extends string, E extends string, W>(
	opts: ModelRunOptions<S, E, W>,
	rng: () => number,
	world: W,
	length: number,
): E[] {
	const all = eventsOf(opts.machine);
	const share = opts.illegalShare ?? 0.25;
	const out: E[] = [];
	let w = world;
	for (let i = 0; i < length; i++) {
		const enabled = enabledEvents(opts.machine, opts.stateOf(w));
		const e = enabled.length === 0 || rng() < share ? pick(rng, all) : pick(rng, enabled);
		out.push(e);
		w = opts.apply(w, step(opts.machine, opts.stateOf(w), e));
	}
	return out;
}

/** Replays `sequence` from `world`; the violations of the first step that has any, or []. */
function replay<S extends string, E extends string, W>(opts: ModelRunOptions<S, E, W>, world: W, sequence: readonly E[]): string[] {
	let w = world;
	for (const e of sequence) {
		const r = step(opts.machine, opts.stateOf(w), e);
		w = opts.apply(w, r);
		const v = opts.invariants(w, r);
		if (v.length > 0) return v;
	}
	return [];
}

/** The shortest prefix that still violates, then single deletions while it still does. */
function shrink<S extends string, E extends string, W>(opts: ModelRunOptions<S, E, W>, seed: number, sequence: readonly E[]): E[] {
	const fresh = () => opts.start(seededRandom(seed));
	let best = [...sequence];
	for (let n = 1; n <= best.length; n++) {
		if (replay(opts, fresh(), best.slice(0, n)).length > 0) {
			best = best.slice(0, n);
			break;
		}
	}
	// Single deletions, repeated until a whole pass removes nothing: removing one event can make an
	// earlier one removable.
	for (let changed = true; changed; ) {
		changed = false;
		for (let i = best.length - 1; i >= 0; i--) {
			const candidate = [...best.slice(0, i), ...best.slice(i + 1)];
			if (candidate.length > 0 && replay(opts, fresh(), candidate).length > 0) {
				best = candidate;
				changed = true;
			}
		}
	}
	return best;
}

/**
 * Runs `opts.sequences` seeded sequences against the machine and the caller's world model, checking
 * the invariants after every step. Never throws on a violation: it reports each failing sequence with
 * its seed and a shrunk replay, and counts what it applied, so a caller can assert both "no
 * violation" and "every event was exercised".
 */
export function runModel<S extends string, E extends string, W>(opts: ModelRunOptions<S, E, W>): ModelReport<E> {
	const applied: Record<string, number> = {};
	for (const e of eventsOf(opts.machine)) applied[e] = 0;
	const seen: Record<string, number> = {};
	const failures: ModelFailure<E>[] = [];
	let steps = 0;
	let refused = 0;
	for (let i = 0; i < opts.sequences; i++) {
		const seed = opts.seed + i;
		const rng = seededRandom(seed);
		const world = opts.start(rng);
		const length = 1 + Math.floor(rng() * opts.maxLength);
		const sequence = generate(opts, rng, world, length);
		let w = opts.start(seededRandom(seed));
		let failed: string[] = [];
		for (const e of sequence) {
			const r = step(opts.machine, opts.stateOf(w), e);
			steps++;
			if (r.ok) applied[e] += 1;
			else refused++;
			w = opts.apply(w, r);
			const v = opts.invariants(w, r);
			for (const s of v) seen[s] = (seen[s] ?? 0) + 1;
			if (v.length > 0 && failed.length === 0) failed = v;
		}
		if (failed.length > 0) failures.push({ seed, sequence, shrunk: shrink(opts, seed, sequence), violations: failed });
	}
	return { sequences: opts.sequences, steps, refused, applied, failures, seen };
}

/** A failure as the lines a test prints: seed, shrunk sequence, violations. */
export function describeFailure<E extends string>(f: ModelFailure<E>): string {
	return [`seed ${f.seed}`, `full: ${f.sequence.join(" → ")}`, `shrunk: ${f.shrunk.join(" → ")}`, ...f.violations.map((v) => `  ${v}`)].join("\n");
}
