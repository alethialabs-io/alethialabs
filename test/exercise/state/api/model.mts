// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// THE API TIER'S PURE HALF (PX-L5e, #9427; product-exercise spec §4.4 step 4).
//
// Everything here is deterministic and talks to nothing: the seeded generator, the action vocabulary,
// the shrinker and the shapes the invariant checks report. The driver (driver.mts) runs what this
// generates against a live console; `driver.mts --self-test` runs this file's self-test with no
// console at all, so the generator and the shrinker are proven before a night is spent on them.
//
// A sequence is a list of STEPS. A step is one to four actions issued at the same moment against the
// same environment (spec §4.4: "the API tier under 4" concurrent actors), awaited together, and then
// the invariants are read back. An action names only its KIND and a `pick`, a number the driver uses
// to choose among the candidates that exist when the action runs (which plan, which pending approval,
// which held job). So a sequence replays from its seed alone, and a shrunk sequence stays meaningful
// after steps are removed from it: a `pick` never names an id that a removed step created.

/** Who performs an action: a person through the CLI's HTTP API, the person deciding in the console, or the runner. */
export type Actor = "user" | "person" | "runner";

/** The actions the generator draws from, each with its actor and its weight. */
export const ACTIONS = {
	// The user, through the CLI's HTTP API with an organization service token.
	plan: { actor: "user", weight: 10 },
	planDestroy: { actor: "user", weight: 4 },
	requestDeploy: { actor: "user", weight: 7 },
	requestDestroy: { actor: "user", weight: 4 },
	deploy: { actor: "user", weight: 8 },
	destroy: { actor: "user", weight: 4 },
	cancel: { actor: "user", weight: 3 },
	// The person, deciding a pending approval in the console (the engine the console's action calls).
	approve: { actor: "person", weight: 10 },
	reject: { actor: "person", weight: 2 },
	// The runner: a stub speaking the real runner HTTP API (heartbeat, claim, status).
	claim: { actor: "runner", weight: 12 },
	start: { actor: "runner", weight: 6 },
	succeed: { actor: "runner", weight: 10 },
	fail: { actor: "runner", weight: 3 },
	// The runner process dies while it holds a job: its heartbeat lapses and the console's own
	// recovery loop has to end or requeue the job (I5).
	kill: { actor: "runner", weight: 1 },
} as const satisfies Record<string, { actor: Actor; weight: number }>;

/** One kind of action. */
export type ActionKind = keyof typeof ACTIONS;

/** Every action kind, in declaration order (the order the weights are summed in). */
export const ACTION_KINDS: readonly ActionKind[] = [
	"plan",
	"planDestroy",
	"requestDeploy",
	"requestDestroy",
	"deploy",
	"destroy",
	"cancel",
	"approve",
	"reject",
	"claim",
	"start",
	"succeed",
	"fail",
	"kill",
];

/** One generated action: its kind and the number that chooses among the candidates when it runs. */
export interface Action {
	readonly kind: ActionKind;
	readonly pick: number;
}

/** Actions issued together. */
export type Step = readonly Action[];

/** The spec's ceiling for the API tier: at most four concurrent actors (§4.4). */
export const API_ACTORS = 4;

/** The invariants this tier reads back after every step. */
export type InvariantId = "I1" | "I2" | "I3" | "I4" | "I5" | "I6" | "I8" | "I9" | "I10";

/** One broken invariant, as the driver reports it. */
export interface Violation {
	readonly invariant: InvariantId;
	readonly detail: string;
}

/** mulberry32: a small seeded PRNG, the same one the pure and database tiers use. Returns [0, 1). */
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

/** Draws one action kind by weight. */
export function drawKind(rng: () => number): ActionKind {
	const total = ACTION_KINDS.reduce((sum, k) => sum + ACTIONS[k].weight, 0);
	let roll = rng() * total;
	for (const kind of ACTION_KINDS) {
		roll -= ACTIONS[kind].weight;
		if (roll < 0) return kind;
	}
	return ACTION_KINDS[ACTION_KINDS.length - 1];
}

/**
 * The sequence for `seed`: `length` steps of one to {@link API_ACTORS} actions. A step holds at most
 * one `kill`, because two runner deaths in one instant are the same death.
 */
export function generateSequence(seed: number, length: number): Step[] {
	const rng = seededRandom(seed);
	const steps: Step[] = [];
	for (let s = 0; s < length; s++) {
		const width = 1 + Math.floor(rng() * API_ACTORS);
		const step: Action[] = [];
		for (let a = 0; a < width; a++) {
			let kind = drawKind(rng);
			if (kind === "kill" && step.some((x) => x.kind === "kill")) kind = "claim";
			step.push({ kind, pick: Math.floor(rng() * 1_000_000_000) });
		}
		steps.push(step);
	}
	return steps;
}

/** Chooses one of `items` by an action's pick, or undefined when there are none. */
export function choose<T>(items: readonly T[], pick: number): T | undefined {
	return items.length === 0 ? undefined : items[pick % items.length];
}

/** A sequence in the compact form the driver prints, so a shrunk failure can be read and replayed. */
export function formatSequence(steps: readonly Step[]): string {
	return steps.map((step, i) => `${i + 1}: ${step.map((a) => `${a.kind}#${a.pick % 1000}`).join(" | ")}`).join("\n");
}

/** Narrows an unknown value to a sequence of steps, for a replay read from the environment. */
export function parseSequence(raw: unknown): Step[] | null {
	if (!Array.isArray(raw)) return null;
	const steps: Step[] = [];
	for (const step of raw) {
		if (!Array.isArray(step) || step.length === 0 || step.length > API_ACTORS) return null;
		const actions: Action[] = [];
		for (const a of step) {
			if (typeof a !== "object" || a === null || !("kind" in a) || !("pick" in a)) return null;
			const kind = ACTION_KINDS.find((k) => k === a.kind);
			if (kind === undefined || typeof a.pick !== "number" || !Number.isInteger(a.pick)) return null;
			actions.push({ kind, pick: a.pick });
		}
		steps.push(actions);
	}
	return steps;
}

/**
 * Shrinks a failing sequence: removes whole steps, then single actions from the steps that remain,
 * keeping each removal under which `stillFails` still answers true, until a full pass removes nothing
 * or `budget` re-runs are spent. Greedy and one-at-a-time, because every re-run against the console
 * costs a fresh world; the result is a sequence with no removable step or action within the budget.
 */
export async function shrink(
	steps: readonly Step[],
	stillFails: (candidate: Step[]) => Promise<boolean>,
	budget: number,
): Promise<{ steps: Step[]; runs: number }> {
	let current: Step[] = [...steps];
	let runs = 0;
	let changed = true;
	while (changed && runs < budget) {
		changed = false;
		// Whole steps first, last to first: the tail of a failing sequence is usually after the failure.
		for (let i = current.length - 1; i >= 0 && runs < budget; i--) {
			const candidate = current.filter((_, j) => j !== i);
			if (candidate.length === 0) continue;
			runs++;
			if (await stillFails(candidate)) {
				current = candidate;
				changed = true;
			}
		}
		// Then single actions inside the steps that remain.
		for (let i = current.length - 1; i >= 0 && runs < budget; i--) {
			for (let a = current[i].length - 1; a >= 0 && runs < budget; a--) {
				if (current[i].length === 1) break;
				const candidate = current.map((step, j) => (j === i ? step.filter((_, k) => k !== a) : step));
				runs++;
				if (await stillFails(candidate)) {
					current = candidate;
					changed = true;
				}
			}
		}
	}
	return { steps: current, runs };
}

/**
 * The pure half's own test. Fails loudly (throws) on the first broken property, so the CI step that
 * runs it goes red on the exit code rather than on text nobody reads.
 */
export async function selfTest(): Promise<string[]> {
	const report: string[] = [];
	const check = (ok: boolean, what: string) => {
		if (!ok) throw new Error(`self-test: ${what}`);
		report.push(`ok  ${what}`);
	};

	const a = generateSequence(1234, 30);
	const b = generateSequence(1234, 30);
	const c = generateSequence(1235, 30);
	check(JSON.stringify(a) === JSON.stringify(b), "the same seed generates the same sequence");
	check(JSON.stringify(a) !== JSON.stringify(c), "a different seed generates a different sequence");
	// Spec §4.4: "the API tier under 4". Held here, in the self-test CI runs before the driver, and not
	// in the console's invariants registry: that suite is cached by turbo on apps/console's files, so a
	// read of this file from it would replay green after an edit here.
	check(API_ACTORS === 4, "the API tier runs at the spec's ceiling of 4 concurrent actors");
	check(a.every((s) => s.length >= 1 && s.length <= API_ACTORS), `every step has 1..${API_ACTORS} actions`);
	check(a.every((s) => s.filter((x) => x.kind === "kill").length <= 1), "no step kills the runner twice");

	const many = Array.from({ length: 200 }, (_, i) => generateSequence(i, 40)).flat(2);
	const seen = new Set(many.map((x) => x.kind));
	check(ACTION_KINDS.every((k) => seen.has(k)), "200 sequences reach every action kind");
	check(Array.from({ length: 50 }, (_, i) => generateSequence(i, 40)).some((s) => s.some((step) => step.length === API_ACTORS)), "some step uses the full four actors");

	const roundTrip = parseSequence(JSON.parse(JSON.stringify(a)));
	check(roundTrip !== null && JSON.stringify(roundTrip) === JSON.stringify(a), "a printed sequence parses back to itself");
	check(parseSequence([[{ kind: "nope", pick: 1 }]]) === null, "an unknown action kind does not parse");
	check(parseSequence([[]]) === null, "an empty step does not parse");

	// A planted failure: the sequence "fails" while it still holds a cancel followed, in a later step,
	// by a succeed. The shrinker must reduce a 30-step sequence to exactly those two actions.
	const planted: Step[] = generateSequence(77, 30).map((step, i) =>
		i === 5 ? [...step.slice(0, 2), { kind: "cancel", pick: 1 }] : i === 20 ? [{ kind: "succeed", pick: 2 }, ...step.slice(0, 2)] : step,
	);
	const fails = async (s: Step[]) => {
		const flat = s.flatMap((step, i) => step.map((x) => ({ i, kind: x.kind })));
		const cancelAt = flat.find((x) => x.kind === "cancel")?.i;
		return cancelAt !== undefined && flat.some((x) => x.kind === "succeed" && x.i > cancelAt);
	};
	check(await fails(planted), "the planted sequence fails");
	const shrunk = await shrink(planted, fails, 500);
	const kinds = shrunk.steps.flat().map((x) => x.kind);
	check(await fails(shrunk.steps), "the shrunk sequence still fails");
	check(kinds.length === 2 && kinds[0] === "cancel" && kinds[1] === "succeed", `the shrinker reduces 30 steps to [cancel] [succeed] (got ${kinds.join(",")})`);
	check(choose([], 3) === undefined && choose(["x", "y"], 3) === "y", "choose picks by modulo and answers undefined on none");
	return report;
}
