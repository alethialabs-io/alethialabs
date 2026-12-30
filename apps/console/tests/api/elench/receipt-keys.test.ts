// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// GET /.well-known/alethia-receipt-keys.json (app/api/elench/receipt-keys) is public: anyone can
// read it without signing in. What is worth proving is what it may NOT carry — any private key
// material, any organization's key — and that it serves the same platform entries the signed-in
// route does.

import { createHash, generateKeyPairSync } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { GET } from "@/app/api/elench/receipt-keys/route";
import { platformKeyEntries } from "@/lib/evidence/platform-key";

const ENV = "ALETHIA_RECEIPT_SIGNING_KEY";
const RETIRED_ENV = "ALETHIA_RECEIPT_RETIRED_PUBLIC_KEYS";

/** A raw 64-byte ed25519 private key (seed || public), as the env var carries it. */
function rawPrivateKey(): { raw: Buffer; seed: Buffer; publicKey: Buffer } {
	const { privateKey, publicKey } = generateKeyPairSync("ed25519");
	const seed = privateKey.export({ format: "der", type: "pkcs8" }).subarray(-32);
	const pub = publicKey.export({ format: "der", type: "spki" }).subarray(-32);
	return { raw: Buffer.concat([seed, pub]), seed, publicKey: pub };
}

afterEach(() => {
	delete process.env[ENV];
	delete process.env[RETIRED_ENV];
});

describe("GET /.well-known/alethia-receipt-keys.json", () => {
	it("serves the platform public keys with their key ids, and nothing private", async () => {
		const current = rawPrivateKey();
		const retired = rawPrivateKey();
		process.env[ENV] = current.raw.toString("base64");
		process.env[RETIRED_ENV] = retired.publicKey.toString("base64");

		const res = await GET();
		expect(res.status).toBe(200);
		expect(res.headers.get("cache-control")).toBe("public, max-age=300");
		const raw = await res.text();
		const body = JSON.parse(raw);

		expect(body).toEqual({ signing_keys: platformKeyEntries() });
		expect(body.signing_keys).toHaveLength(2);
		expect(body.signing_keys[0]).toEqual({
			key_id: createHash("sha256").update(current.publicKey).digest("hex").slice(0, 16),
			public_key: current.publicKey.toString("base64"),
			algorithm: "ed25519",
			source: "platform",
			provider: null,
			status: null,
			active: true,
		});
		expect(body.signing_keys[1].active).toBe(false);
		expect(raw).not.toContain(current.seed.toString("base64"));
		expect(raw).not.toContain(current.seed.toString("hex"));
		expect(raw).not.toContain(current.raw.toString("base64"));
		// Only the documented fields, so nothing can ride along unnoticed.
		for (const k of body.signing_keys) {
			expect(Object.keys(k).sort()).toEqual(
				["active", "algorithm", "key_id", "provider", "public_key", "source", "status"],
			);
		}
	});

	it("answers 404 when this deployment signs nothing", async () => {
		const res = await GET();
		expect(res.status).toBe(404);
		expect(await res.json()).toEqual({ error: "this deployment does not sign evidence receipts" });
	});
});
