// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The signature verdict of an evidence receipt, decided on the server: the TS twin of
// `verifyReceipt` in apps/cli/cmd/verify_receipt.go (`alethia verify receipt`), without the CLI's
// operator flags (`--key`, `--allow-unsigned`, `--allow-untrusted`), which only a person at a
// terminal can pass. Same order, same outcomes:
//
//   1. an unsigned receipt (`algorithm` other than `ed25519`) is not a failure, but it is not
//      evidence either: verified false, trust `none`;
//   2. the signature must match the receipt under the receipt's OWN embedded public key. A mismatch
//      means the document was altered after it was signed: verified false, trust `none`;
//   3. the `key_id` must then resolve in the trusted-key set (lib/evidence/trusted-keys.ts) and the
//      signature verify under THAT key. Only this earns trust `org` or `platform`. A self-consistent
//      receipt whose key nobody vouches for is what a forged receipt also looks like: verified true,
//      trust `self`, and `ok` false;
//   4. a set that could not be read degrades to `self` and says so; it is never presented as trusted.
//
// `ok` is the CLI's exit status: true only for a signature verified against a key the control plane
// vouches for. The signed bytes are `canonicalReceiptJson` (receipt-canonical.ts), the byte-identical
// twin of Go's `canonicalBytes`.

import { type KeyObject, createPublicKey, verify as edVerify } from "node:crypto";
import { canonicalReceiptJson } from "@/lib/evidence/receipt-canonical";
import type { SignedReceipt } from "@/types/jsonb.types";

/** DER SubjectPublicKeyInfo prefix of a raw 32-byte ed25519 public key (RFC 8410). */
const SPKI_ED25519_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

/** The length of a raw ed25519 public key. */
const ED25519_PUBLIC_KEY_BYTES = 32;

/** One key the control plane vouches for: the fields verification reads. */
export interface VouchedKey {
	key_id: string;
	public_key: string;
	/** Who vouches for it: `org` or `platform` today; any other value is reported verbatim. */
	source: string;
}

/** The answer to "is this receipt signed, by whom, and did it check out". */
export interface ReceiptSignatureVerdict {
	algorithm: string;
	key_id: string | null;
	/** The signature matched the receipt under some key; `trust` says whose. */
	verified: boolean;
	/**
	 * Who the signature is bound to, as `alethia verify receipt` names it: `org`, `platform`, `self`
	 * (intact, but nobody vouches for the key) or `none`; another source the set names, verbatim.
	 */
	trust: string;
	reason: string;
	/** True only when the signature verified against a key the control plane vouches for. */
	ok: boolean;
}

/**
 * Standard, padded base64, as Go's `base64.StdEncoding` reads it. Node's `Buffer.from(…, "base64")`
 * skips characters it does not know and also reads the URL-safe alphabet, so without this check a
 * value the CLI refuses could verify here.
 */
const STD_BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

/** The bytes of standard base64 `b64`, or null when it is not that (as the CLI decodes it). */
function decodeStdBase64(b64: string): Buffer | null {
	return STD_BASE64.test(b64) ? Buffer.from(b64, "base64") : null;
}

/** The ed25519 key `b64` (base64 of 32 raw bytes) names, or an error naming what is wrong with it. */
function publicKeyFrom(b64: string): { key: KeyObject } | { error: string } {
	// The CLI trims a key before decoding it (decodePublicKey, apps/cli/cmd/verify.go).
	const raw = decodeStdBase64(b64.trim());
	if (raw === null) return { error: "the public key is not valid base64" };
	if (raw.length !== ED25519_PUBLIC_KEY_BYTES) return { error: `invalid ed25519 public key length ${raw.length}` };
	try {
		return { key: createPublicKey({ key: Buffer.concat([SPKI_ED25519_PREFIX, raw]), format: "der", type: "spki" }) };
	} catch {
		return { error: "the public key does not parse as ed25519" };
	}
}

/** Null when `receipt`'s signature verifies under `publicKeyB64`, else why it does not. */
export function signatureMismatch(receipt: SignedReceipt, publicKeyB64: string): string | null {
	const parsed = publicKeyFrom(publicKeyB64);
	if ("error" in parsed) return parsed.error;
	const signature = decodeStdBase64(receipt.signature ?? "");
	if (signature === null) return "the signature is not valid base64";
	if (signature.length === 0) return "the receipt carries no signature";
	const message = Buffer.from(canonicalReceiptJson(receipt.receipt), "utf8");
	return edVerify(null, message, parsed.key, signature)
		? null
		: "signature does not match receipt (tampered, or wrong key)";
}

/**
 * Why `receipt` does not match its own signature under its OWN embedded public key, or null when it
 * does. Step 2 of {@link verifyReceiptSignature}; an unsigned receipt is not asked (it is unsigned,
 * not altered).
 */
function selfMismatch(receipt: SignedReceipt): string | null {
	return receipt.public_key
		? signatureMismatch(receipt, receipt.public_key)
		: "receipt has no embedded public key to self-verify";
}

/**
 * Whether a signed receipt no longer matches its own signature — the document was altered after it
 * was signed, so it proves nothing. Exactly the receipts {@link verifyReceiptSignature} answers
 * `verified: false` for while `algorithm` is `ed25519`; it needs no trusted-key set, so the list read
 * can rank such an environment before it pages.
 */
export function receiptAltered(receipt: SignedReceipt): boolean {
	return receipt.algorithm === "ed25519" && selfMismatch(receipt) !== null;
}

/** The trust a vouched key's `source` earns; an empty source is no answer, and fails closed. */
function trustOf(source: string): string | null {
	return source === "" ? null : source;
}

/**
 * The signature verdict of `receipt` against the keys the control plane vouches for. `trusted` is
 * the set, or the error that kept it from being read (see the header for the order and outcomes).
 */
export function verifyReceiptSignature(
	receipt: SignedReceipt,
	trusted: readonly VouchedKey[] | Error,
): ReceiptSignatureVerdict {
	const base = { algorithm: receipt.algorithm, key_id: receipt.key_id ?? null };
	if (receipt.algorithm !== "ed25519") {
		return {
			...base,
			verified: false,
			trust: "none",
			reason: "receipt is unsigned: the runner had no ALETHIA_RECEIPT_SIGNING_KEY configured when it ran",
			ok: false,
		};
	}

	// Self-consistency first: a receipt that does not match its own signature was altered.
	const altered = selfMismatch(receipt);
	if (altered !== null) {
		return { ...base, verified: false, trust: "none", reason: altered, ok: false };
	}

	if (trusted instanceof Error) {
		return {
			...base,
			verified: true,
			trust: "self",
			reason: `signature is self-consistent, but the trusted-key set was unavailable: ${trusted.message}`,
			ok: false,
		};
	}

	// A key that does not decode is dropped from the set, as the CLI drops it. When two entries share a
	// key_id the LAST one answers, as the CLI's map keeps the last (newTrustedKeys, apps/cli/cmd/verify.go).
	const vouched = trusted.findLast(
		(k) => k.key_id !== "" && k.key_id === receipt.key_id && !("error" in publicKeyFrom(k.public_key)),
	);
	const trustedMismatch = vouched
		? signatureMismatch(receipt, vouched.public_key)
		: `no trusted public key recorded for key_id "${receipt.key_id ?? ""}"`;
	if (!vouched || trustedMismatch !== null) {
		return { ...base, verified: true, trust: "self", reason: `signature is self-consistent, but ${trustedMismatch}`, ok: false };
	}

	const trust = trustOf(vouched.source);
	if (trust === null) {
		return {
			...base,
			verified: true,
			trust: "self",
			reason: "signature is self-consistent, but the trusted-key set answered inconsistently about who owns this key",
			ok: false,
		};
	}
	const reason =
		trust === "org"
			? "signature verified against your organization's own recorded key"
			: trust === "platform"
				? "signature verified against the Alethia platform key"
				: `signature verified against a key your control plane vouches for (source "${trust}")`;
	return { ...base, verified: true, trust, reason, ok: true };
}
