// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { createPublicKey, verify as edVerify } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { canonicalReceiptJson } from "@/lib/evidence/receipt-canonical";
import type { SignedReceipt } from "@/types/jsonb.types";
import { describe, expect, it } from "vitest";

// The receipt a NEWER runner signs (#9069): receipt-1 plus fields this console does not model, at
// the top level and inside the report, a control and a finding. Generated and locked by
// packages/core/verify/canonical_test.go, so the Go and console verifiers are held to one file.
// Tests run from apps/console (vitest's root), so the repository root is two levels up.
const FORWARD_PATH = resolve(process.cwd(), "..", "..", "packages/core/verify/testdata/forward_receipt.json");
const PROOFS_DIR = resolve(process.cwd(), "..", "..", "demos/proofs");

/** The fixture as written: the envelope text, and the exact receipt bytes Go signed. */
function forwardFixture(): { text: string; signed: string } {
	const text = readFileSync(FORWARD_PATH, "utf8");
	const start = text.indexOf('{"receipt":') + '{"receipt":'.length;
	const end = text.indexOf(',"algorithm":');
	return { text, signed: text.slice(start, end) };
}

/** Parses a signed receipt envelope. */
function parseReceipt(text: string): SignedReceipt {
	const parsed: SignedReceipt = JSON.parse(text);
	return parsed;
}

/** Verifies the ed25519 signature over the console's canonical bytes, under the embedded key. */
function verifiesUnderEmbeddedKey(sr: SignedReceipt): boolean {
	const raw = Buffer.from(sr.public_key ?? "", "base64");
	const key = createPublicKey({
		key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), raw]),
		format: "der",
		type: "spki",
	});
	return edVerify(
		null,
		Buffer.from(canonicalReceiptJson(sr.receipt), "utf8"),
		key,
		Buffer.from(sr.signature ?? "", "base64"),
	);
}

/** Rebuilds a JSON value with every object's keys in reverse order — jsonb keeps no order either. */
function reverseKeys(v: unknown): unknown {
	if (Array.isArray(v)) return v.map(reverseKeys);
	if (typeof v !== "object" || v === null) return v;
	return Object.fromEntries(Object.entries(v).reverse().map(([k, val]) => [k, reverseKeys(val)]));
}

describe("canonicalReceiptJson — forward compatibility (#9069)", () => {
	it("reproduces the exact bytes a newer Go signer signed, unknown fields included", () => {
		const { text, signed } = forwardFixture();
		const sr = parseReceipt(text);
		expect(canonicalReceiptJson(sr.receipt)).toBe(signed);
		expect(verifiesUnderEmbeddedKey(sr)).toBe(true);
	});

	it("still verifies after the receipt loses its key order", () => {
		const sr = parseReceipt(JSON.stringify(reverseKeys(JSON.parse(forwardFixture().text))));
		expect(verifiesUnderEmbeddedKey(sr)).toBe(true);
	});

	it.each([
		["an unknown top-level field changed", (r: Record<string, unknown>) => { r.tofu_version_requested = "1.7.0"; }],
		["an unknown top-level field removed", (r: Record<string, unknown>) => { delete r.tofu_version_requested; }],
		["an unknown field added", (r: Record<string, unknown>) => { r.injected = "x"; }],
	])("breaks the signature when %s", (_name, mutate) => {
		const sr = parseReceipt(forwardFixture().text);
		const receipt: Record<string, unknown> = { ...sr.receipt };
		mutate(receipt);
		const tampered = parseReceipt(JSON.stringify({ ...sr, receipt }));
		expect(verifiesUnderEmbeddedKey(tampered)).toBe(false);
	});

	it("breaks the signature when an unknown NESTED field changes", () => {
		const doc = JSON.parse(forwardFixture().text);
		doc.receipt.report.controls[0].control_extra.a = 2;
		expect(verifiesUnderEmbeddedKey(parseReceipt(JSON.stringify(doc)))).toBe(false);
	});
});

describe("canonicalReceiptJson — committed receipts", () => {
	// Every receipt under demos/proofs was signed by a released Go runner and has been through jsonb.
	// The console's bytes must verify each one: this is the twin lock with the Go signer.
	const paths = readdirSync(PROOFS_DIR, { withFileTypes: true })
		.filter((d) => d.isDirectory())
		.flatMap((cloud) =>
			readdirSync(join(PROOFS_DIR, cloud.name), { withFileTypes: true })
				.filter((d) => d.isDirectory())
				.map((run) => join(cloud.name, run.name, "receipt.json")),
		)
		.filter((rel) => existsSync(join(PROOFS_DIR, rel)));

	it("finds receipts to check", () => {
		expect(paths.length).toBeGreaterThan(0);
	});

	it.each(paths)("verifies %s", (rel) => {
		expect(verifiesUnderEmbeddedKey(parseReceipt(readFileSync(join(PROOFS_DIR, rel), "utf8")))).toBe(true);
	});
});
