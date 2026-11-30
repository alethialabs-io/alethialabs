// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// A recording fake of the drizzle handle, for the Enterprise plan's tests (#8227). It answers every
// read of a table with that table's rows as the test set them (it does not evaluate WHERE clauses:
// each test holds just the rows its question is about), applies every update to them, and records
// every write in order. Enough of the query-builder surface is implemented for lib/enterprise-plan/**.

/** One recorded write. */
export interface FakeWrite {
	op: "insert" | "update";
	table: unknown;
	row: Record<string, unknown>;
}

/** Whether `value` is a plain object row. */
function isRow(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The fake database: rows by table, and the writes made. */
export interface FakeDb {
	rows: Map<unknown, Record<string, unknown>[]>;
	writes: FakeWrite[];
	handle(): Record<string, unknown>;
}

/** A promise that also offers the builder's terminal methods. */
function settled<T>(value: T, extra: Record<string, unknown> = {}): Promise<T> & Record<string, unknown> {
	return Object.assign(Promise.resolve(value), extra);
}

/** Builds a fake with no rows. */
export function createFakeDb(): FakeDb {
	const fake: FakeDb = {
		rows: new Map(),
		writes: [],
		handle: () => handleFor(fake),
	};
	return fake;
}

/** The rows of `table`. */
function rowsOf(fake: FakeDb, table: unknown): Record<string, unknown>[] {
	return fake.rows.get(table) ?? [];
}

/** A select chain over one table. */
function selectChain(fake: FakeDb): Record<string, unknown> {
	let table: unknown;
	const answer = () => rowsOf(fake, table).map((r) => ({ ...r }));
	const chain: Record<string, unknown> = {
		from(t: unknown) {
			table = t;
			return chain;
		},
		innerJoin: () => chain,
		leftJoin: () => chain,
		where: () => chain,
		orderBy: () => chain,
		limit: async () => answer(),
		for: async () => answer(),
		then(resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) {
			return Promise.resolve(answer()).then(resolve, reject);
		},
	};
	return chain;
}

/** The handle: select, insert, update, transaction. */
function handleFor(fake: FakeDb): Record<string, unknown> {
	return {
		select: () => selectChain(fake),
		insert: (table: unknown) => ({
			values: (value: unknown) => {
				const list: unknown[] = Array.isArray(value) ? value : [value];
				const stored = list.filter(isRow).map((v, i) => ({ id: `id-${fake.writes.length + i + 1}`, ...v }));
				for (const row of stored) fake.writes.push({ op: "insert", table, row });
				fake.rows.set(table, [...rowsOf(fake, table), ...stored]);
				const returning = async () => stored;
				return settled(undefined, {
					returning,
					onConflictDoNothing: () => settled(undefined, { returning }),
				});
			},
		}),
		update: (table: unknown) => ({
			set: (patch: Record<string, unknown>) => ({
				where: () => {
					fake.writes.push({ op: "update", table, row: patch });
					const next = rowsOf(fake, table).map((r) => ({ ...r, ...patch }));
					fake.rows.set(table, next);
					return settled(undefined, { returning: async () => next.map((r) => ({ ...r })) });
				},
			}),
		}),
		transaction: async (cb: (tx: unknown) => Promise<unknown>) => cb(handleFor(fake)),
	};
}

/** The rows written to `table`, in order. */
export function inserted(fake: FakeDb, table: unknown): Record<string, unknown>[] {
	return fake.writes.filter((w) => w.op === "insert" && w.table === table).map((w) => w.row);
}
