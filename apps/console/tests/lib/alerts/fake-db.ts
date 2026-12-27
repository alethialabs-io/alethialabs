// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// A stand-in for the service database in the alerts unit tests: every query-builder chain answers
// the next queued result when it is awaited, and every builder call is recorded so a test can read
// what was written. A chain that is never awaited (a subquery handed to `inArray`) takes no result.
// The SQL itself runs against real Postgres in tests/integration/alerts-lifecycle.test.ts.

/** One recorded builder call: `insert`, `values`, `set`, `where`, … with its arguments. */
export interface FakeCall {
	method: string;
	args: unknown[];
}

/** The fake and what it saw. */
export interface FakeDb {
	db: unknown;
	calls: FakeCall[];
	/** The first argument of every call to `method`, in order. */
	argsOf: (method: string) => unknown[];
	/** How many queued results are still unread. */
	pending: () => number;
}

/**
 * A database whose awaited queries answer `results` in order. A result that is an Error rejects;
 * a query past the end of the queue answers an empty row list.
 */
export function fakeDb(results: readonly unknown[]): FakeDb {
	const queue = [...results];
	const calls: FakeCall[] = [];

	/** One builder chain: any method continues it, awaiting it reads the next result. */
	const chain = (awaitable: boolean): unknown =>
		new Proxy(() => undefined, {
			get(_target, prop) {
				if (typeof prop === "symbol") return undefined;
				if (prop === "then") {
					if (!awaitable) return undefined;
					return (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) => {
						const next = queue.length > 0 ? queue.shift() : [];
						return (next instanceof Error ? Promise.reject(next) : Promise.resolve(next)).then(resolve, reject);
					};
				}
				return (...args: unknown[]) => {
					calls.push({ method: prop, args });
					if (prop === "transaction") {
						const fn = args[0];
						return typeof fn === "function" ? fn(chain(false)) : undefined;
					}
					return chain(true);
				};
			},
		});

	return {
		db: chain(false),
		calls,
		argsOf: (method) => calls.filter((c) => c.method === method).map((c) => c.args[0]),
		pending: () => queue.length,
	};
}
