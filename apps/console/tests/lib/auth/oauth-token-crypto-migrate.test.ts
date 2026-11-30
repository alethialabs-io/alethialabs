// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// The console's migrate step (scripts/migrate.mjs) runs the OAuth token sealing pass before the app
// starts, because the app no longer reads a plaintext token (#7278). The database is a recording
// stand-in for `postgres` that answers the plaintext-row count from a queue; the drizzle migrator and
// the child process that runs the pass are stubbed. The script runs for real, to its process.exit.

import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SEALED_TOKEN_PREFIX } from "@/lib/auth/oauth-token-crypto";

/** Answers for successive plaintext-row counts: the count before the pass, then after it. */
const counts: number[] = [];
/** Every child process the script started, as [command, args]. */
const spawned: [string, string[]][] = [];
/** The exit status the stubbed sealing pass reports. */
let passStatus = 0;

vi.mock("postgres", () => {
	/** A stand-in postgres tag: the plaintext count reads `counts`, every other query returns nothing. */
	function fakeSql(strings: TemplateStringsArray): Promise<{ n: number }[]> {
		const text = strings.join("?");
		if (/from account\b/.test(text) && text.includes("starts_with")) {
			return Promise.resolve([{ n: counts.shift() ?? 0 }]);
		}
		return Promise.resolve([]);
	}
	fakeSql.unsafe = () => Promise.resolve([]);
	fakeSql.end = () => Promise.resolve();
	return { default: () => fakeSql };
});

vi.mock("drizzle-orm/postgres-js", () => ({ drizzle: () => ({}) }));
vi.mock("drizzle-orm/postgres-js/migrator", () => ({ migrate: () => Promise.resolve() }));

vi.mock("node:child_process", () => ({
	spawnSync: (command: string, args: string[]) => {
		spawned.push([command, args]);
		return { status: passStatus, signal: null };
	},
}));

const ENV_KEYS = [
	"ALETHIA_DATABASE_URL",
	"ALETHIA_CRED_ENCRYPTION_KEY",
	"ALETHIA_APP_DB_PASSWORD",
	"NEXT_PUBLIC_POSTHOG_KEY",
];
const savedEnv = new Map(ENV_KEYS.map((k) => [k, process.env[k]]));

/** Everything the script printed, joined. */
let printed = "";

/** Runs migrate.mjs once, returning the first exit code it asked for. */
async function runMigrate(): Promise<number | undefined> {
	vi.resetModules();
	let code: number | undefined;
	// Records the FIRST exit code and returns, so the script's own try/catch never sees a throw.
	vi.spyOn(process, "exit").mockImplementation((c) => {
		code ??= typeof c === "number" ? c : 0;
		return undefined as never;
	});
	await import("../../../scripts/migrate.mjs");
	await vi.waitFor(() => expect(code).toBeDefined());
	return code;
}

beforeEach(() => {
	counts.length = 0;
	spawned.length = 0;
	passStatus = 0;
	printed = "";
	process.env.ALETHIA_DATABASE_URL = "postgres://stand-in/db";
	process.env.ALETHIA_APP_DB_PASSWORD = "stand-in";
	delete process.env.ALETHIA_CRED_ENCRYPTION_KEY;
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

describe("migrate.mjs seals plaintext OAuth tokens before the app starts", () => {
	it("is a no-op, needing no key, when no plaintext token exists", async () => {
		counts.push(0);
		expect(await runMigrate()).toBe(0);
		expect(spawned).toEqual([]);
		expect(printed).toMatch(/nothing to seal/);
	});

	it("runs the sealing pass in plaintext-only mode when plaintext exists and a key is configured", async () => {
		process.env.ALETHIA_CRED_ENCRYPTION_KEY = "configured";
		counts.push(2, 0);
		expect(await runMigrate()).toBe(0);
		expect(spawned).toHaveLength(1);
		const [command, args] = spawned[0] ?? ["", []];
		expect(command).toBe(process.execPath);
		expect(args.some((a) => a.endsWith("encrypt-oauth-tokens.ts"))).toBe(true);
		expect(args).toContain("--plaintext-only");
		expect(printed).toMatch(/✓ database migrated/);
	});

	it("fails the migrate, naming the fix, when plaintext exists and no key is configured", async () => {
		counts.push(3);
		expect(await runMigrate()).toBe(1);
		expect(spawned).toEqual([]);
		expect(printed).toMatch(/oauth-token-sealing/);
		expect(printed).toMatch(/ALETHIA_CRED_ENCRYPTION_KEY is not set for the migrate step/);
		expect(printed).not.toMatch(/✓ database migrated/);
	});

	it("fails the migrate when the sealing pass fails", async () => {
		process.env.ALETHIA_CRED_ENCRYPTION_KEY = "configured";
		passStatus = 1;
		counts.push(1);
		expect(await runMigrate()).toBe(1);
		expect(printed).toMatch(/sealing pass failed/);
	});

	it("fails the migrate when plaintext is still there after the pass", async () => {
		process.env.ALETHIA_CRED_ENCRYPTION_KEY = "configured";
		counts.push(2, 1);
		expect(await runMigrate()).toBe(1);
		expect(printed).toMatch(/Run the migrate step again/);
	});

	it("matches tokens by the same sealed prefix the app writes", () => {
		const source = readFileSync(new URL("../../../scripts/migrate.mjs", import.meta.url), "utf8");
		expect(source).toContain(`const SEALED_TOKEN_PREFIX = "${SEALED_TOKEN_PREFIX}";`);
	});
});
