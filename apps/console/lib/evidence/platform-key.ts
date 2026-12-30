// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The PUBLIC half of the platform receipt-signing key (#2331).
//
// Receipts are signed by the runner from `ALETHIA_RECEIPT_SIGNING_KEY`
// (packages/core/verify SigningKeyFromEnv → provisioner/deploy.go attachReceipt), NOT from an
// `org_signing_key` row — customer-KMS custody is registered but not yet the signing path. So a
// verifier handed only the org's recorded keys would fail closed on every receipt that exists
// today. `alethia verify receipt` needs the platform key in its trusted set to bind a real
// receipt's key_id to anything at all, and a public key is not secret material.
//
// This module reads a private key from the environment and MUST only ever surface the public
// half. A 64-byte ed25519 private key is seed(32) || public(32) — bytes 32..64 are exactly the
// public key. The seed is read only to prove that those bytes are its public key (a different
// 64-byte secret set here by mistake must not have half of it published), and is never returned
// or logged; the failure paths return null rather than an error carrying any part of the input.

import { createHash, createPrivateKey, createPublicKey } from "node:crypto";

/** The env var holding the base64(std) 64-byte ed25519 receipt-signing key. Mirrors `verify.SigningKeyEnv`. */
const SIGNING_KEY_ENV = "ALETHIA_RECEIPT_SIGNING_KEY";

/**
 * The env var listing platform PUBLIC keys that signed receipts before a rotation: comma-separated
 * base64(std) 32-byte ed25519 public keys. Public material only, never a private key. Empty until a
 * key is rotated; after one, the old public key goes here so the receipts it signed still verify.
 */
const RETIRED_PUBLIC_KEYS_ENV = "ALETHIA_RECEIPT_RETIRED_PUBLIC_KEYS";

/** A raw ed25519 public key is 32 bytes. */
const ED25519_PUBLIC_KEY_BYTES = 32;

/** A 64-byte ed25519 private key is seed(32) || public(32) — RFC 8032. */
const ED25519_PRIVATE_KEY_BYTES = 64;
const ED25519_SEED_BYTES = 32;

/** The platform signing key as a verifier may see it — public material only. */
export interface PlatformSigningKeyView {
	keyId: string;
	publicKey: string;
	algorithm: string;
}

/**
 * Derives the public half of the platform receipt-signing key, or null when no key is configured
 * or the configured value is not a 64-byte ed25519 private key. Null is the honest answer for a
 * deployment that signs nothing — its receipts carry `algorithm:"none"` and there is no key to
 * vouch for.
 *
 * `keyId` is `hex(sha256(pub)[:8])`, matching `KeyID()` in packages/core/verify/receipt.go, so it
 * joins directly to a `SignedReceipt.key_id`.
 */
export function platformSigningKey(): PlatformSigningKeyView | null {
	const raw = process.env[SIGNING_KEY_ENV]?.trim();
	if (!raw) return null;

	const keyBytes = Buffer.from(raw, "base64");
	if (keyBytes.length !== ED25519_PRIVATE_KEY_BYTES) return null;

	// Bytes 32..64 are published, but only once they are proven to BE the public key of the seed
	// in bytes 0..32. Without the check, a different 64-byte secret set here by mistake would have
	// its second half served on a public route. The seed is used for that derivation and nothing
	// else: it is never returned, logged or put in an error.
	const publicKey = keyBytes.subarray(ED25519_SEED_BYTES, ED25519_PRIVATE_KEY_BYTES);
	if (!publicKey.equals(derivePublicKey(keyBytes.subarray(0, ED25519_SEED_BYTES)))) return null;
	return publicKeyView(publicKey);
}

/** DER PKCS#8 prefix of a raw 32-byte ed25519 seed (RFC 8410). */
const PKCS8_ED25519_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

/** The raw 32-byte public key of an ed25519 seed, or an empty buffer when it cannot be derived. */
function derivePublicKey(seed: Buffer): Buffer {
	try {
		const priv = createPrivateKey({ key: Buffer.concat([PKCS8_ED25519_PREFIX, seed]), format: "der", type: "pkcs8" });
		return createPublicKey(priv).export({ format: "der", type: "spki" }).subarray(-ED25519_PUBLIC_KEY_BYTES);
	} catch {
		return Buffer.alloc(0);
	}
}

/** The view of a raw 32-byte public key: its key id (`hex(sha256(pub)[:8])`) and base64 form. */
function publicKeyView(publicKey: Buffer): PlatformSigningKeyView {
	return {
		keyId: createHash("sha256").update(publicKey).digest("hex").slice(0, 16),
		publicKey: publicKey.toString("base64"),
		algorithm: "ed25519",
	};
}

/** Standard padded base64 only, as Go's `base64.StdEncoding` reads it. */
const STD_BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

/**
 * The retired platform public keys from `ALETHIA_RECEIPT_RETIRED_PUBLIC_KEYS`. An entry that is not
 * a 32-byte base64(std) key is skipped, never echoed: this list is configuration, and a typo in it
 * must not reach a response.
 */
function retiredPlatformKeys(): PlatformSigningKeyView[] {
	const raw = process.env[RETIRED_PUBLIC_KEYS_ENV]?.trim();
	if (!raw) return [];
	const views: PlatformSigningKeyView[] = [];
	for (const entry of raw.split(",")) {
		const value = entry.trim();
		if (!STD_BASE64.test(value)) continue;
		const bytes = Buffer.from(value, "base64");
		if (bytes.length !== ED25519_PUBLIC_KEY_BYTES) continue;
		views.push(publicKeyView(bytes));
	}
	return views;
}

/** One platform key as both key routes put it on the wire. */
export interface PlatformKeyEntry {
	key_id: string;
	public_key: string;
	algorithm: string;
	source: "platform";
	provider: null;
	status: null;
	/** True for the key the runner signs with now; false for a retired one kept for old receipts. */
	active: boolean;
}

/**
 * Every platform key a receipt may have been signed with: the current one (active) and the retired
 * ones, deduplicated by key id, current first. The ONE source for the platform entries of both the
 * signed-in trusted-key set (`/api/cli/signing-keys`, MCP `get_evidence`) and the public document
 * (`/.well-known/alethia-receipt-keys.json`), so the two cannot disagree. Public material only.
 */
export function platformKeyEntries(): PlatformKeyEntry[] {
	const current = platformSigningKey();
	const entries: PlatformKeyEntry[] = [];
	const seen = new Set<string>();
	const add = (view: PlatformSigningKeyView, active: boolean) => {
		if (seen.has(view.keyId)) return;
		seen.add(view.keyId);
		entries.push({
			key_id: view.keyId,
			public_key: view.publicKey,
			algorithm: view.algorithm,
			source: "platform",
			provider: null,
			status: null,
			active,
		});
	};
	if (current) add(current, true);
	for (const view of retiredPlatformKeys()) add(view, false);
	return entries;
}
