// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// `db:reencrypt` (scripts/reencrypt-secrets.ts) re-seals the self-hosted GitHub App's stored
// credentials — `git_app_registrations.secrets`, one envelope over the App's private key, webhook
// secret and client secret (#8738) — so a key rotation does not strand the instance's App under a
// retired key. The database is an in-memory stand-in for `postgres` that answers the script's
// keyset-paginated selects and updates on that one table; every other table is empty. The script
// itself runs for real, to its process.exit.

import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { decryptSecret, encryptSecret, resetKeyringCache } from "@/lib/crypto/secrets";
import type { EncryptedSecret } from "@/types/jsonb.types";

/** One stored `git_app_registrations` row, as the stand-in database holds it. */
interface RegistrationRow {
	id: string;
	secrets: EncryptedSecret;
}

/** The stand-in `git_app_registrations` table, keyed by id. */
const registrations = new Map<string, RegistrationRow>();
/** Every registration update the script issued, by row id. */
const registrationUpdates: string[] = [];

/** Whether a query parameter is a string (identifier, keyset cursor or row id). */
function str(value: unknown): string | null {
	return typeof value === "string" ? value : null;
}

/** Narrows a parameter to an EncryptedSecret envelope, unwrapping the script's `toJSON` wrapper. */
function envelopeOf(value: unknown): EncryptedSecret | null {
	const unwrapped =
		typeof value === "object" && value !== null && "toJSON" in value && typeof value.toJSON === "function"
			? value.toJSON()
			: value;
	if (
		typeof unwrapped === "object" &&
		unwrapped !== null &&
		"v" in unwrapped &&
		typeof unwrapped.v === "number" &&
		"iv" in unwrapped &&
		typeof unwrapped.iv === "string" &&
		"tag" in unwrapped &&
		typeof unwrapped.tag === "string" &&
		"data" in unwrapped &&
		typeof unwrapped.data === "string"
	) {
		const kid = "kid" in unwrapped && typeof unwrapped.kid === "string" ? unwrapped.kid : undefined;
		return { v: unwrapped.v, kid, iv: unwrapped.iv, tag: unwrapped.tag, data: unwrapped.data };
	}
	return null;
}

vi.mock("postgres", () => {
	/**
	 * A stand-in for the postgres tag. `sql(identifier)` returns the identifier, so table and column
	 * names arrive as parameters. Selects naming `git_app_registrations` page by id over the `secrets`
	 * column; updates to it record the row and store the new envelope; every other table is empty.
	 */
	function fakeSql(strings: TemplateStringsArray | string, ...values: unknown[]): unknown {
		if (typeof strings === "string") return strings;
		const text = strings.join("?");
		if (!values.includes("git_app_registrations")) return Promise.resolve([]);
		if (/^\s*select\b/.test(text)) {
			// The script must read the `secrets` column; a pass reading `secret` would find nothing.
			if (!values.includes("secrets")) return Promise.resolve([]);
			const cursor = values.map(str).find((v) => v !== null && /^[0-9a-f-]{36}$/.test(v)) ?? "";
			const limit = values.find((v): v is number => typeof v === "number") ?? 500;
			const page = [...registrations.values()]
				.filter((r) => r.id > cursor)
				.sort((a, b) => (a.id < b.id ? -1 : 1))
				.slice(0, limit)
				.map((r) => ({ id: r.id, secret: r.secrets }));
			return Promise.resolve(page);
		}
		if (/^\s*update\b/.test(text) && values.includes("secrets")) {
			const rowId = str(values[values.length - 1]) ?? "";
			const next = values.map(envelopeOf).find((v) => v !== null);
			registrationUpdates.push(rowId);
			if (next && registrations.has(rowId)) registrations.set(rowId, { id: rowId, secrets: next });
			return Promise.resolve(Object.assign([], { count: 1 }));
		}
		return Promise.resolve([]);
	}
	fakeSql.json = (value: unknown) => value;
	fakeSql.end = () => Promise.resolve();
	return { default: () => fakeSql };
});

const ENV_KEYS = [
	"ALETHIA_DATABASE_URL",
	"ALETHIA_CRED_ENCRYPTION_KEY",
	"ALETHIA_CRED_ENCRYPTION_KID",
	"ALETHIA_CRED_ENCRYPTION_KEY_1",
	"REENCRYPT_BATCH",
];
const savedEnv = new Map(ENV_KEYS.map((k) => [k, process.env[k]]));
const savedArgv = process.argv;

/** A fresh random 32-byte key, base64. */
const newKey = (): string => randomBytes(32).toString("base64");

/** Installs `key` as the active key under `kid`, with an optional retired key for kid "1". */
function useKey(key: string, kid: string, retiredKid1?: string): void {
	process.env.ALETHIA_CRED_ENCRYPTION_KEY = key;
	process.env.ALETHIA_CRED_ENCRYPTION_KID = kid;
	if (retiredKid1 === undefined) delete process.env.ALETHIA_CRED_ENCRYPTION_KEY_1;
	else process.env.ALETHIA_CRED_ENCRYPTION_KEY_1 = retiredKid1;
	resetKeyringCache();
}

/** Everything the script printed, joined, so a test can assert no credential reached the output. */
let printed = "";

/** Runs `db:reencrypt` once against the stand-in database, returning the first exit code it asked for. */
async function runReencrypt(): Promise<number | undefined> {
	vi.resetModules();
	registrationUpdates.length = 0;
	process.argv = ["node", ""];
	let code: number | undefined;
	// Records the FIRST exit code and returns, so the script's own try/catch never sees a throw.
	vi.spyOn(process, "exit").mockImplementation((c) => {
		code ??= typeof c === "number" ? c : 0;
		return undefined as never;
	});
	// The script runs its DB pass only when it is the entry point, so make it the entry point.
	process.argv[1] = fileURLToPath(new URL("../../scripts/reencrypt-secrets.ts", import.meta.url));
	await import("@/scripts/reencrypt-secrets");
	await vi.waitFor(() => expect(code).toBeDefined());
	return code;
}

beforeEach(() => {
	registrations.clear();
	printed = "";
	process.env.ALETHIA_DATABASE_URL = "postgres://stand-in/db";
	delete process.env.REENCRYPT_BATCH;
	useKey(newKey(), "1");
	const record = (...args: unknown[]) => {
		printed += `${args.map(String).join(" ")}\n`;
	};
	vi.spyOn(console, "log").mockImplementation(record);
	vi.spyOn(console, "warn").mockImplementation(record);
	vi.spyOn(console, "error").mockImplementation(record);
});

afterEach(() => {
	vi.restoreAllMocks();
});

afterAll(() => {
	process.argv = savedArgv;
	for (const [k, v] of savedEnv) {
		if (v === undefined) delete process.env[k];
		else process.env[k] = v;
	}
	resetKeyringCache();
});

const ID_A = "11111111-1111-1111-1111-111111111111";
const ID_B = "22222222-2222-2222-2222-222222222222";

/** The App credentials a registration row seals, as lib/git/app-registration/store.ts writes them. */
const APP_SECRETS = {
	private_key: "-----BEGIN RSA PRIVATE KEY-----\nstand-in\n-----END RSA PRIVATE KEY-----",
	webhook_secret: "whsec-stand-in",
	client_secret: "client-secret-stand-in",
};

describe("db:reencrypt over git_app_registrations.secrets", () => {
	it("re-seals a row written under the old key so it reads back under the new key alone, and a second run changes nothing", async () => {
		const oldKey = newKey();
		useKey(oldKey, "1");
		registrations.set(ID_A, { id: ID_A, secrets: encryptSecret(APP_SECRETS) });
		// Rotate: kid "1" moves to the retired slot, kid "2" is active.
		const activeKey = newKey();
		useKey(activeKey, "2", oldKey);
		registrations.set(ID_B, { id: ID_B, secrets: encryptSecret(APP_SECRETS) });

		expect(await runReencrypt()).toBe(0);
		expect(registrationUpdates).toEqual([ID_A]);
		expect(registrations.get(ID_A)?.secrets.kid).toBe("2");
		expect(printed).toMatch(/git_app_registrations\s+scanned=2 changed=1 skipped=1 failed=0/);

		// With the retired key dropped from the ring, every row still opens: nothing was left behind.
		useKey(activeKey, "2");
		const a = registrations.get(ID_A);
		const b = registrations.get(ID_B);
		expect(a && decryptSecret(a.secrets)).toEqual(APP_SECRETS);
		expect(b && decryptSecret(b.secrets)).toEqual(APP_SECRETS);

		expect(await runReencrypt()).toBe(0);
		expect(registrationUpdates).toEqual([]);
		for (const value of Object.values(APP_SECRETS)) expect(printed).not.toContain(value);
	});

	it("leaves a row whose key is gone from the ring untouched and exits non-zero", async () => {
		useKey(newKey(), "1");
		const lost = encryptSecret(APP_SECRETS);
		registrations.set(ID_A, { id: ID_A, secrets: lost });
		useKey(newKey(), "2");

		expect(await runReencrypt()).toBe(1);
		expect(registrationUpdates).toEqual([]);
		expect(registrations.get(ID_A)?.secrets).toBe(lost);
		expect(printed).toContain(ID_A);
		for (const value of Object.values(APP_SECRETS)) expect(printed).not.toContain(value);
	});
});
