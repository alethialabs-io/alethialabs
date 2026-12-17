// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Helpers for the DATABASE tier of the state-machine exercise (PX-L5, #9383; spec §4.4 step 3): the
// integration files tests/integration/exercise-state-*.test.ts import them.
//
// The ceiling the spec sets is 16 CONCURRENT ACTORS. The service pool (lib/db) holds 10 connections,
// so 16 calls through it would queue behind each other and race less than they claim to. Actors
// therefore get their own client with one connection each, and a barrier releases them together.

import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as schema from "@/lib/db/schema";

/** The concurrency ceiling the spec sets for the database tier (§4.4). */
export const DB_ACTORS = 16;

/** A database handle with one connection per actor, and the means to close it. */
export function actorDatabase(max: number = DB_ACTORS) {
	const client = postgres(process.env.ALETHIA_DATABASE_URL ?? "", { max, idle_timeout: 5, connect_timeout: 10 });
	const db = drizzle(client, { schema, casing: "snake_case" });
	return { db, close: () => client.end({ timeout: 5 }) };
}

/** Runs `n` actors at once: each waits on one gate, opened when all have been started. */
export async function race<T>(n: number, actor: (i: number) => Promise<T>): Promise<PromiseSettledResult<T>[]> {
	let open: () => void = () => undefined;
	const gate = new Promise<void>((resolve) => {
		open = resolve;
	});
	const runs = Array.from({ length: n }, (_, i) => gate.then(() => actor(i)));
	open();
	return Promise.allSettled(runs);
}

/** The values of the fulfilled results. */
export function fulfilled<T>(results: PromiseSettledResult<T>[]): T[] {
	return results.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
}

/** The reasons of the rejected results, as text. */
export function rejected<T>(results: PromiseSettledResult<T>[]): string[] {
	return results.flatMap((r) => (r.status === "rejected" ? [String(r.reason)] : []));
}

/** A seeded PRNG for the database tier's sequences, so a failure names a replayable seed. */
export { seededRandom, pick } from "@/lib/state-machines/table";

/** The seed and the sequence count for this run: fixed on a PR, rotated and raised by the nightly. */
export function runSettings(defaultSequences: number): { seed: number; sequences: number } {
	return {
		seed: Number(process.env.EXERCISE_STATE_SEED ?? "20261216"),
		sequences: Number(process.env.EXERCISE_STATE_DB_SEQUENCES ?? String(defaultSequences)),
	};
}
