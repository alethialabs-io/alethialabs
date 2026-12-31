// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// platformSigningKey() reads a PRIVATE key from the environment to derive a PUBLIC one. The tests
// that matter here are the ones asserting the seed never escapes: everything else is arithmetic.

import { createHash, generateKeyPairSync } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { platformKeyEntries, platformSigningKey } from "@/lib/evidence/platform-key";

const ENV = "ALETHIA_RECEIPT_SIGNING_KEY";
const RETIRED_ENV = "ALETHIA_RECEIPT_RETIRED_PUBLIC_KEYS";

/** Builds a raw 64-byte ed25519 private key (seed || public), as the env var carries it. */
function rawPrivateKey(): { raw: Buffer; seed: Buffer; publicKey: Buffer } {
	const { privateKey, publicKey } = generateKeyPairSync("ed25519");
	// DER pkcs8 for ed25519 ends with the 32-byte seed; spki ends with the 32-byte public key.
	const seed = privateKey.export({ format: "der", type: "pkcs8" }).subarray(-32);
	const pub = publicKey.export({ format: "der", type: "spki" }).subarray(-32);
	return { raw: Buffer.concat([seed, pub]), seed, publicKey: pub };
}

afterEach(() => {
	delete process.env[ENV];
	delete process.env[RETIRED_ENV];
});

describe("platformSigningKey", () => {
	it("derives the public half and a key_id matching verify.KeyID", () => {
		const { raw, publicKey } = rawPrivateKey();
		process.env[ENV] = raw.toString("base64");

		const got = platformSigningKey();
		expect(got).not.toBeNull();
		expect(got?.publicKey).toBe(publicKey.toString("base64"));
		expect(got?.algorithm).toBe("ed25519");
		// hex(sha256(pub)[:8]) — the same derivation as KeyID() in packages/core/verify/receipt.go,
		// which is what joins a SignedReceipt.key_id back to a key.
		expect(got?.keyId).toBe(
			createHash("sha256").update(publicKey).digest("hex").slice(0, 16),
		);
	});

	// The one that would matter if it ever broke: no part of the private seed may appear in
	// anything this function returns.
	it("never surfaces the private seed", () => {
		const { raw, seed } = rawPrivateKey();
		process.env[ENV] = raw.toString("base64");

		const got = platformSigningKey();
		const emitted = JSON.stringify(got);
		expect(emitted).not.toContain(seed.toString("base64"));
		expect(emitted).not.toContain(seed.toString("hex"));
		expect(emitted).not.toContain(raw.toString("base64"));
	});

	it("returns null when no key is configured", () => {
		expect(platformSigningKey()).toBeNull();
		process.env[ENV] = "   ";
		expect(platformSigningKey()).toBeNull();
	});

	it("returns null for a value that is not a 64-byte ed25519 private key", () => {
		process.env[ENV] = Buffer.from("too short").toString("base64");
		expect(platformSigningKey()).toBeNull();

		// A 32-byte value is a PUBLIC key, not a private one — refuse it rather than treat the
		// tail 32 bytes of something else as a public key.
		process.env[ENV] = Buffer.alloc(32, 7).toString("base64");
		expect(platformSigningKey()).toBeNull();
	});

	// A 64-byte value whose second half is NOT the public key of its first half is not an ed25519
	// private key — it may be some other secret. None of it is published.
	it("returns null when the second half is not the seed's public key", () => {
		const a = rawPrivateKey();
		const b = rawPrivateKey();
		process.env[ENV] = Buffer.concat([a.seed, b.publicKey]).toString("base64");
		expect(platformSigningKey()).toBeNull();
		process.env[ENV] = Buffer.alloc(64, 9).toString("base64");
		expect(platformSigningKey()).toBeNull();
	});
});

describe("platformKeyEntries", () => {
	it("lists the current key as active, then the retired ones, deduplicated", () => {
		const current = rawPrivateKey();
		const retired = rawPrivateKey();
		process.env[ENV] = current.raw.toString("base64");
		// The current key listed as retired too must not appear twice.
		process.env[RETIRED_ENV] = [
			retired.publicKey.toString("base64"),
			current.publicKey.toString("base64"),
		].join(" , ");

		const entries = platformKeyEntries();
		expect(entries.map((e) => [e.public_key, e.active])).toEqual([
			[current.publicKey.toString("base64"), true],
			[retired.publicKey.toString("base64"), false],
		]);
		for (const e of entries) {
			expect(e).toMatchObject({ source: "platform", provider: null, status: null, algorithm: "ed25519" });
			expect(e.key_id).toBe(createHash("sha256").update(Buffer.from(e.public_key, "base64")).digest("hex").slice(0, 16));
		}
	});

	it("serves retired keys after the signing key is gone, and nothing when neither is set", () => {
		expect(platformKeyEntries()).toEqual([]);
		const retired = rawPrivateKey();
		process.env[RETIRED_ENV] = retired.publicKey.toString("base64");
		expect(platformKeyEntries()).toHaveLength(1);
		expect(platformKeyEntries()[0]?.active).toBe(false);
	});

	// A retired entry that is not a 32-byte base64(std) public key is skipped and never echoed: a
	// 64-byte PRIVATE key pasted into the wrong variable must not be published.
	it("skips malformed retired entries, including a private key", () => {
		const leaked = rawPrivateKey();
		process.env[RETIRED_ENV] = [
			leaked.raw.toString("base64"),
			"not base64!",
			Buffer.alloc(16, 1).toString("base64"),
			Buffer.alloc(32, 0xfb).toString("base64url"),
		].join(",");
		const emitted = JSON.stringify(platformKeyEntries());
		expect(platformKeyEntries()).toEqual([]);
		expect(emitted).not.toContain(leaked.seed.toString("base64"));
	});

	it("never surfaces the private seed of the current key", () => {
		const { raw, seed } = rawPrivateKey();
		process.env[ENV] = raw.toString("base64");
		const emitted = JSON.stringify(platformKeyEntries());
		expect(emitted).not.toContain(seed.toString("base64"));
		expect(emitted).not.toContain(raw.toString("base64"));
	});
});
