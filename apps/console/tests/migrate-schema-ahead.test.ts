// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// The console's migrate step (scripts/migrate.mjs) refuses a database whose schema is AHEAD of the
// image: drizzle's migrator would apply nothing and report success, and an older console would then
// start on a newer schema (editions spec H9-F2; deploy/selfhost/README.md, "rollback is restore").
// The database is a stand-in for `postgres` that answers the drizzle journal queries from `applied`;
// the migrator is a spy. The image's own migrations are the REAL folder, read by drizzle's
// readMigrationFiles, so the newest journal time below is the one this image actually ships.

import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** What the stand-in database holds in drizzle.__drizzle_migrations; null means no such table. */
let applied: { hash: string; created_at: string }[] | null = null;
/** Everything the script did that matters here, in order: "migrate" and "exit:<code>". */
const events: string[] = [];

vi.mock("postgres", () => {
	/** A stand-in postgres tag answering the journal queries; every other query returns nothing. */
	function fakeSql(strings: TemplateStringsArray): Promise<object[]> {
		const text = strings.join("?");
		if (text.includes("to_regclass('drizzle.__drizzle_migrations')")) {
			return Promise.resolve([{ name: applied ? "drizzle.__drizzle_migrations" : null }]);
		}
		if (/select hash, created_at from drizzle\.__drizzle_migrations/.test(text)) {
			return Promise.resolve(applied ?? []);
		}
		if (/from account\b/.test(text)) return Promise.resolve([{ n: 0 }]);
		return Promise.resolve([]);
	}
	fakeSql.unsafe = () => Promise.resolve([]);
	fakeSql.end = () => Promise.resolve();
	return { default: () => fakeSql };
});

vi.mock("drizzle-orm/postgres-js", () => ({ drizzle: () => ({}) }));
vi.mock("drizzle-orm/postgres-js/migrator", () => ({
	migrate: () => {
		events.push("migrate");
		return Promise.resolve();
	},
}));

/** The newest journal time this image ships, read straight from the journal. */
function newestShipped(): number {
	const journal: { entries: { when: number }[] } = JSON.parse(
		readFileSync(new URL("../lib/db/migrations/meta/_journal.json", import.meta.url), "utf8"),
	);
	return Math.max(...journal.entries.map((e) => e.when));
}

const ENV_KEYS = ["ALETHIA_DATABASE_URL", "ALETHIA_APP_DB_PASSWORD", "NEXT_PUBLIC_POSTHOG_KEY"];
const savedEnv = new Map(ENV_KEYS.map((k) => [k, process.env[k]]));

/** Everything the script printed, joined. */
let printed = "";

/** Runs migrate.mjs once, returning the first exit code it asked for. */
async function runMigrate(): Promise<number | undefined> {
	vi.resetModules();
	let code: number | undefined;
	// Records every exit and returns, so the script's own try/catch never sees a throw; the FIRST
	// one is what a real process would have exited with.
	vi.spyOn(process, "exit").mockImplementation((c) => {
		const n = typeof c === "number" ? c : 0;
		events.push(`exit:${n}`);
		code ??= n;
		return undefined as never;
	});
	await import("../scripts/migrate.mjs");
	await vi.waitFor(() => expect(code).toBeDefined());
	return code;
}

beforeEach(() => {
	applied = null;
	events.length = 0;
	printed = "";
	process.env.ALETHIA_DATABASE_URL = "postgres://stand-in/db";
	process.env.ALETHIA_APP_DB_PASSWORD = "stand-in";
	delete process.env.NEXT_PUBLIC_POSTHOG_KEY;
	const record = (...args: unknown[]) => {
		printed += `${args.map(String).join(" ")}\n`;
	};
	vi.spyOn(console, "log").mockImplementation(record);
	vi.spyOn(console, "warn").mockImplementation(record);
	vi.spyOn(console, "error").mockImplementation(record);
});

afterEach(() => {
	vi.restoreAllMocks();
	for (const [k, v] of savedEnv) {
		if (v === undefined) delete process.env[k];
		else process.env[k] = v;
	}
});

describe("migrate.mjs refuses a schema ahead of the image", () => {
	it("refuses, before migrating, a database holding a migration newer than the image ships", async () => {
		const newest = newestShipped();
		applied = [
			{ hash: "a".repeat(64), created_at: String(newest) },
			{ hash: "b".repeat(64), created_at: String(newest + 60_000) },
			{ hash: "c".repeat(64), created_at: String(newest + 120_000) },
		];
		expect(await runMigrate()).toBe(1);
		expect(events[0]).toBe("exit:1");
		expect(printed).toMatch(/Refusing to migrate: the database holds 2 migration\(s\) newer than this console image knows/);
		expect(printed).toContain(`newest applied: ${new Date(newest + 120_000).toISOString()}, hash cccccccccccc`);
		expect(printed).toContain(`newest in this image: ${new Date(newest).toISOString()}`);
		expect(printed).toMatch(/rollback is restore/);
		// The stubbed exit returns, so the script runs on afterwards; a real process stops at the
		// first exit, which came before the migrator was ever called (events[0] above).
	});

	it("migrates normally when the database is at the image's newest migration", async () => {
		const newest = newestShipped();
		applied = [
			{ hash: "a".repeat(64), created_at: String(newest - 60_000) },
			{ hash: "b".repeat(64), created_at: String(newest) },
		];
		expect(await runMigrate()).toBe(0);
		expect(events).toEqual(["migrate", "exit:0"]);
		expect(printed).not.toMatch(/Refusing/);
		expect(printed).toMatch(/✓ database migrated/);
	});

	it("migrates normally when the database is behind the image (an upgrade)", async () => {
		applied = [{ hash: "a".repeat(64), created_at: String(newestShipped() - 60_000) }];
		expect(await runMigrate()).toBe(0);
		expect(events).toEqual(["migrate", "exit:0"]);
	});

	it("migrates normally a database that was never migrated", async () => {
		applied = null;
		expect(await runMigrate()).toBe(0);
		expect(events).toEqual(["migrate", "exit:0"]);
		expect(printed).toMatch(/✓ database migrated/);
	});
});
