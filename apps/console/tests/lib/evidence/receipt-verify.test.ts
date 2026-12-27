// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// The server-side signature verdict of an evidence receipt (lib/evidence/receipt-verify.ts), the twin
// of `verifyReceipt` in apps/cli/cmd/verify_receipt.go, over REAL ed25519 keys and the canonical bytes
// the runner signs. Each outcome the CLI distinguishes is produced here the way it arises: unsigned,
// altered after signing, intact under a key nobody vouches for, a set that could not be read, and a
// signature bound to the organization's or the platform's key.

import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { describe, expect, it } from "vitest";
import { canonicalReceiptJson } from "@/lib/evidence/receipt-canonical";
import { type VouchedKey, receiptAltered, verifyReceiptSignature } from "@/lib/evidence/receipt-verify";
import type { SignedReceipt, VerifyReceiptBody } from "@/types/jsonb.types";

const BODY: VerifyReceiptBody = {
	version: "1",
	plan_sha256: "d00afee3a0a1aa46d3814c234df364d0ffee658def91126693e00cea6ab0f0c9",
	catalog_version: "elench-controls-0.1.0",
	provider: "aws",
	verdict: "pass",
	report: {
		verdict: "pass",
		catalog_version: "elench-controls-0.1.0",
		provider: "aws",
		controls: [],
		summary: { pass: 0, fail: 0, warn: 0, not_evaluable: 0 },
	},
};

/** A fresh ed25519 key: its raw public half (base64) and its key id, as `verify.KeyID` derives it. */
function keyPair() {
	const { publicKey, privateKey } = generateKeyPairSync("ed25519");
	// The last 32 bytes of the SPKI DER are the raw key.
	const raw = publicKey.export({ type: "spki", format: "der" }).subarray(-32);
	return {
		privateKey,
		publicKey: raw.toString("base64"),
		keyId: createHash("sha256").update(raw).digest("hex").slice(0, 16),
	};
}

/** `body` signed by `key`, carrying its public key as the runner embeds it. */
function signed(key: ReturnType<typeof keyPair>, body: VerifyReceiptBody = BODY): SignedReceipt {
	const signature = sign(null, Buffer.from(canonicalReceiptJson(body), "utf8"), key.privateKey).toString("base64");
	return { receipt: body, algorithm: "ed25519", key_id: key.keyId, signature, public_key: key.publicKey };
}

/** `key` as the trusted-key set lists it under `source`. */
function vouched(key: ReturnType<typeof keyPair>, source: string): VouchedKey {
	return { key_id: key.keyId, public_key: key.publicKey, source };
}

describe("verifyReceiptSignature", () => {
	it("calls an unsigned receipt unverified, with nothing to trust", () => {
		expect(verifyReceiptSignature({ receipt: BODY, algorithm: "none" }, [])).toMatchObject({
			algorithm: "none",
			key_id: null,
			verified: false,
			trust: "none",
			ok: false,
		});
	});

	it("binds a signature to the platform key, and to the organization's own key", () => {
		const key = keyPair();
		expect(verifyReceiptSignature(signed(key), [vouched(key, "platform")])).toEqual({
			algorithm: "ed25519",
			key_id: key.keyId,
			verified: true,
			trust: "platform",
			reason: "signature verified against the Alethia platform key",
			ok: true,
		});
		expect(verifyReceiptSignature(signed(key), [vouched(key, "org")])).toMatchObject({ trust: "org", ok: true });
	});

	it("refuses a receipt altered after it was signed, whatever the set says", () => {
		const key = keyPair();
		const tampered = signed(key);
		tampered.receipt = { ...tampered.receipt, verdict: "fail" };
		expect(verifyReceiptSignature(tampered, [vouched(key, "platform")])).toMatchObject({
			verified: false,
			trust: "none",
			ok: false,
		});
	});

	it("calls an intact receipt under a key nobody vouches for self, never ok: the forged-receipt shape", () => {
		const forger = keyPair();
		const platform = keyPair();
		const verdict = verifyReceiptSignature(signed(forger), [vouched(platform, "platform")]);
		expect(verdict).toMatchObject({ verified: true, trust: "self", ok: false });
		expect(verdict.reason).toContain(forger.keyId);
	});

	it("does not trust a receipt that claims a vouched key_id but was signed by another key", () => {
		const forger = keyPair();
		const platform = keyPair();
		const claimed = { ...signed(forger), key_id: platform.keyId };
		expect(verifyReceiptSignature(claimed, [vouched(platform, "platform")])).toMatchObject({
			verified: true,
			trust: "self",
			ok: false,
		});
	});

	it("degrades to self, and says so, when the trusted-key set could not be read", () => {
		const key = keyPair();
		const verdict = verifyReceiptSignature(signed(key), new Error("forbidden"));
		expect(verdict).toMatchObject({ verified: true, trust: "self", ok: false });
		expect(verdict.reason).toContain("trusted-key set was unavailable: forbidden");
	});

	it("fails closed on a vouched key whose source is empty", () => {
		const key = keyPair();
		expect(verifyReceiptSignature(signed(key), [vouched(key, "")])).toMatchObject({ trust: "self", ok: false });
	});

	it("refuses a signed receipt with no embedded key to check itself against", () => {
		const key = keyPair();
		const { public_key: _dropped, ...withoutKey } = signed(key);
		expect(verifyReceiptSignature(withoutKey, [vouched(key, "platform")])).toMatchObject({
			verified: false,
			trust: "none",
			ok: false,
		});
	});

	it("reads base64 as strictly as the CLI: a signature with stray characters is refused", () => {
		const key = keyPair();
		const receipt = signed(key);
		// Node's lenient decoder would skip the "!" and read the same bytes; Go's StdEncoding refuses it.
		const padded = { ...receipt, signature: `${receipt.signature}!` };
		expect(verifyReceiptSignature(padded, [vouched(key, "platform")])).toMatchObject({
			verified: false,
			trust: "none",
			ok: false,
		});
	});

	it("answers a key_id listed twice from the LAST entry, as the CLI's map does", () => {
		const key = keyPair();
		expect(
			verifyReceiptSignature(signed(key), [vouched(key, "org"), vouched(key, "platform")]),
		).toMatchObject({ trust: "platform", ok: true });
	});
});

describe("receiptAltered", () => {
	it("is true exactly where the verdict says a signed receipt failed to verify, and needs no key set", () => {
		const key = keyPair();
		const intact = signed(key);
		const tampered: SignedReceipt = { ...intact, receipt: { ...BODY, verdict: "fail" } };
		const noKey: SignedReceipt = { ...intact, public_key: undefined };
		const unsigned: SignedReceipt = { receipt: BODY, algorithm: "none" };
		for (const r of [intact, tampered, noKey, unsigned]) {
			const v = verifyReceiptSignature(r, []);
			expect(receiptAltered(r)).toBe(r.algorithm === "ed25519" && !v.verified);
		}
		expect(receiptAltered(intact)).toBe(false);
		expect(receiptAltered(tampered)).toBe(true);
		expect(receiptAltered(noKey)).toBe(true);
		// Unsigned is its own state: not signed, not altered.
		expect(receiptAltered(unsigned)).toBe(false);
	});
});
