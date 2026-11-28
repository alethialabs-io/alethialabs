// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The one-time codes behind staff gifts and guest passes (#7984), and the person key that makes a
// guest pass once per person.
//
// A CODE is a kind prefix and 20 Crockford base32 characters — 100 bits from the CSPRNG — in groups
// of five: `GIFT-7K3QD-…` or `PASS-…`. A person can read it aloud and type it back: the alphabet has
// no I, L, O or U, and the normaliser maps the look-alikes back (O→0, I/L→1) and drops spaces and
// hyphens. 100 bits is past guessing at any rate the redemption limiter admits.
//
// ONLY A HASH IS STORED: HMAC-SHA256 under the deployment's auth secret, domain-separated per kind.
// A leaked table cannot be turned back into codes, and a code cannot be checked offline without the
// secret. The cost is that rotating the auth secret invalidates every outstanding code — bounded by
// the code TTL, and the honest failure (the code reads as unknown) rather than a silent one.
//
// THE PERSON KEY is the trial ceiling's construction (lib/billing/trial/ceilings.ts): the normalised
// email (lower-cased, `+suffix` dropped), keyed and truncated, under its own purpose prefix.

import { createHmac, randomBytes } from "node:crypto";
import { normaliseTrialEmail } from "@/lib/billing/trial/ceilings";

/** The Crockford base32 alphabet: no I, L, O or U. */
const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** Characters of randomness in a code body (5 bits each). */
const BODY_CHARS = 20;

/** The kinds of code, and the prefix each is written with. */
export const CODE_PREFIXES = { gift: "GIFT", pass: "PASS" } as const;

/** One kind of code. */
export type CodeKind = keyof typeof CODE_PREFIXES;

/** A code that has been read: its kind and its normalised body. */
export interface ParsedCode {
	kind: CodeKind;
	body: string;
}

/** Encodes `bytes` as Crockford base32, `length` characters long. */
function base32(bytes: Buffer, length: number): string {
	let bits = 0;
	let value = 0;
	let out = "";
	for (const byte of bytes) {
		value = (value << 8) | byte;
		bits += 8;
		while (bits >= 5 && out.length < length) {
			out += ALPHABET[(value >>> (bits - 5)) & 31];
			bits -= 5;
		}
		value &= (1 << bits) - 1;
	}
	return out;
}

/** A fresh code of `kind`, as shown to the person once. */
export function generateCode(kind: CodeKind): string {
	const body = base32(randomBytes(13), BODY_CHARS);
	const groups = body.match(/.{1,5}/g) ?? [body];
	return `${CODE_PREFIXES[kind]}-${groups.join("-")}`;
}

/**
 * Reads a code as a person typed it: case, spaces and hyphens ignored, look-alikes mapped back.
 * Null for anything that is not a known prefix followed by exactly a code body.
 */
export function parseCode(input: string): ParsedCode | null {
	const compact = input.toUpperCase().replace(/[\s-]/g, "");
	for (const kind of ["gift", "pass"] as const) {
		const prefix = CODE_PREFIXES[kind];
		if (!compact.startsWith(prefix)) continue;
		// Look-alikes are mapped in the BODY only: the prefix itself spells "GIFT".
		const body = compact.slice(prefix.length).replace(/O/g, "0").replace(/[IL]/g, "1");
		if (body.length !== BODY_CHARS) return null;
		for (const ch of body) if (!ALPHABET.includes(ch)) return null;
		return { kind, body };
	}
	return null;
}

/** The stored hash of a parsed code. The prefix is part of the purpose, so kinds never collide. */
export function codeHash(code: ParsedCode, secret: string): string {
	return createHmac("sha256", secret).update(`plan-gift-code|${code.kind}|${code.body}`).digest("hex");
}

/**
 * The once-per-person key for a guest pass: a keyed, truncated hash of the normalised email. Null
 * when the address is not `local@domain` (a caller refuses: no key, no pass).
 */
export function personKey(email: string | null | undefined, secret: string): string | null {
	const normalised = normaliseTrialEmail(email);
	if (normalised === null) return null;
	return createHmac("sha256", secret).update(`guest-pass-person|${normalised}`).digest("hex").slice(0, 32);
}
