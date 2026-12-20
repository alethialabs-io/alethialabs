// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
//
// THE SEED, AND EVERYTHING DRAWN FROM IT (product-exercise spec §4.1, PX-L2 #9380).
//
// Every random choice the exercise makes — which card to drag, which facet to open, which option to
// pick — is drawn from ONE seeded generator, so a run is a pure function of its seed and the board it
// started on. The seed is PRINTED by every spec that draws from it, and the report names the
// environment variable that replays it:
//
//   PX_SEED=<n> pnpm --filter console exec playwright test --project=<leg> <spec>
//
// The DEFAULT is a fixed seed per subject, not a random one. These specs run in the release gate,
// which is green-by-ratchet (`scripts/e2e-ratchet.mjs`): a test that walked a different sequence on
// every run would pass or fail by draw, and a gate that flips on its own is a gate people learn to
// read past. `PX_SEED=random` asks for a fresh draw (the nightly's exploratory use); the drawn seed
// is printed exactly like a fixed one, so a red random run replays the same way.

import { createHash, randomInt } from "node:crypto";

/** The environment variable that pins (or randomises) every seed in the exercise specs. */
export const SEED_ENV = "PX_SEED";

/** A seeded source of choices. Deterministic: the same seed yields the same sequence of draws. */
export interface Rng {
	/** The seed this generator was built from — printed, so a run can be replayed. */
	readonly seed: number;
	/** A float in [0, 1). */
	next(): number;
	/** An integer in [0, n). Raises on an empty range rather than returning a meaningless 0. */
	int(n: number): number;
	/** One element of a non-empty list. */
	pick<T>(list: readonly T[]): T;
	/** One key of `weights`, chosen in proportion to its weight. Zero-weight keys are never chosen. */
	weighted<K extends string>(weights: Readonly<Record<K, number>>): K;
	/** Eight lowercase hex digits, the shape the board's own node ids end in. */
	hex8(): string;
}

/**
 * mulberry32: a 32-bit generator with a full period and good enough mixing for choosing test steps.
 * Not cryptographic, and it does not need to be — it needs to be REPRODUCIBLE on any machine.
 */
export function createRng(seed: number): Rng {
	let state = seed >>> 0;
	const next = (): number => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
	const int = (n: number): number => {
		if (!Number.isInteger(n) || n <= 0) throw new Error(`rng.int(${n}): the range is empty`);
		return Math.floor(next() * n);
	};
	return {
		seed: seed >>> 0,
		next,
		int,
		pick: <T>(list: readonly T[]): T => {
			if (list.length === 0) throw new Error("rng.pick: nothing to pick from");
			return list[int(list.length)];
		},
		weighted: <K extends string>(weights: Readonly<Record<K, number>>): K => {
			const keys: K[] = [];
			let total = 0;
			for (const k in weights) {
				if (weights[k] > 0) {
					keys.push(k);
					total += weights[k];
				}
			}
			if (keys.length === 0) throw new Error("rng.weighted: every weight is zero");
			let roll = next() * total;
			for (const k of keys) {
				roll -= weights[k];
				if (roll < 0) return k;
			}
			return keys[keys.length - 1];
		},
		hex8: () => int(0x100000000).toString(16).padStart(8, "0"),
	};
}

/** A stable 32-bit number for a string — how one run seed fans out to per-subject seeds. */
export function hashSeed(text: string): number {
	return createHash("sha256").update(text).digest().readUInt32BE(0);
}

/**
 * The seed for one subject (a canvas size, a list route).
 *
 *   · `PX_SEED` unset          → a FIXED seed derived from the subject's name: the gate's default.
 *   · `PX_SEED=<integer>`      → exactly that seed. It is NOT mixed with the subject, so the number a
 *                                report printed is the number that replays it (select the one subject
 *                                with `-g`, since every subject in the run takes the same seed).
 *   · `PX_SEED=random`         → a fresh draw, printed like any other.
 *
 * Anything else raises: a typo in a replay command must not silently fall back to the default seed
 * and "reproduce" a run it never reproduced.
 */
export function seedFor(subject: string, env: string | undefined = process.env[SEED_ENV]): number {
	if (env === undefined || env === "") return hashSeed(`px-l2:${subject}`);
	if (env === "random") return randomInt(0, 0x7fffffff);
	if (!/^\d+$/.test(env)) throw new Error(`${SEED_ENV}=${env} is neither an integer nor "random"`);
	return Number(env) >>> 0;
}
