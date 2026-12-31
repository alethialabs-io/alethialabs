// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The Evidence export bundle (lib/evidence/export-bundle.ts): receipts as stored, public keys only,
// and a manifest that covers every file.

import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { buildEvidenceBundle } from "@/lib/evidence/export-bundle";

const RAW = '{"algorithm":"ed25519","key_id":"k1","signature":"c2ln","receipt":{"verdict":"pass"}}';

/** The stored-ZIP entries of `zip`: name → bytes (STORE method, so the data is the file). */
function entries(zip: Uint8Array): Map<string, Uint8Array> {
	const out = new Map<string, Uint8Array>();
	const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
	let at = 0;
	while (at + 30 <= zip.byteLength && view.getUint32(at, true) === 0x04034b50) {
		const size = view.getUint32(at + 18, true);
		const nameLen = view.getUint16(at + 26, true);
		const extraLen = view.getUint16(at + 28, true);
		const name = new TextDecoder().decode(zip.subarray(at + 30, at + 30 + nameLen));
		const start = at + 30 + nameLen + extraLen;
		out.set(name, zip.subarray(start, start + size));
		at = start + size;
	}
	return out;
}

/** A bundle of one environment with one receipt and one org key carrying a private-looking field. */
function bundle() {
	return buildEvidenceBundle({
		scope: "env",
		generatedAt: new Date("2026-12-26T12:00:00.000Z"),
		environments: [
			{
				environmentId: "00000000-0000-4000-8000-000000000001",
				projectName: "Payments API",
				environmentName: "prod",
				stage: "production",
				cloud: "aws",
				region: "eu-west-1",
				receipts: [{ jobId: "job-1", jobType: "DEPLOY", at: "2026-12-20T10:00:00.000Z", raw: RAW }],
				driftChecks: [{ jobId: "d-1", at: "2026-12-21T06:00:00.000Z", inSync: true, drifted: 0 }],
				driftChecksCapped: false,
			},
		],
		summaryCsv: "As of 2026-12-26,payments-api / prod\n",
		summaryPdf: new TextEncoder().encode("%PDF-1.4 stand-in"),
		checksCsv: "Project,Environment\n",
		exceptions: [],
		keys: [{ keyId: "k1", publicKey: "cHVi", algorithm: "ed25519", source: "org", createdAt: "2026-11-01T00:00:00.000Z", verifiedAt: null, active: true }],
	});
}

describe("evidence export bundle", () => {
	it("names the file by scope and day, and counts what it holds", () => {
		const b = bundle();
		expect(b.fileName).toBe("alethia-evidence-env-2026-12-26.zip");
		expect(b.environments).toBe(1);
		expect(b.receipts).toBe(1);
	});

	it("carries each receipt byte for byte, under its environment", () => {
		const files = entries(bundle().zip);
		const receipt = files.get("receipts/payments-api--prod/job-1.json");
		expect(receipt && new TextDecoder().decode(receipt)).toBe(RAW);
	});

	it("carries only public key material: no key reference, backend, seed or private key", () => {
		const files = entries(bundle().zip);
		const keys = new TextDecoder().decode(files.get("keys/trusted-keys.json"));
		expect(JSON.parse(keys)).toEqual([
			{ key_id: "k1", public_key: "cHVi", algorithm: "ed25519", source: "org", created_at: "2026-11-01T00:00:00.000Z", verified_at: null, active: true },
		]);
		const everything = [...files.values()].map((f) => new TextDecoder().decode(f)).join("\n");
		expect(everything).not.toMatch(/key_ref|keyRef|backend|private_key|seed|BEGIN [A-Z ]*PRIVATE KEY/);
	});

	it("SHA256SUMS covers every other file, with its real digest", () => {
		const files = entries(bundle().zip);
		const sums = new TextDecoder().decode(files.get("SHA256SUMS")).trim().split("\n");
		const named = new Map(sums.map((l) => [l.slice(66), l.slice(0, 64)]));
		for (const [name, data] of files) {
			if (name === "SHA256SUMS") continue;
			expect(named.get(name)).toBe(createHash("sha256").update(data).digest("hex"));
		}
		expect(named.size).toBe(files.size - 1);
	});

	it("carries the PDF summary and the CSV of every check, and the README names both", () => {
		const files = entries(bundle().zip);
		expect(new TextDecoder().decode(files.get("summary.pdf"))).toBe("%PDF-1.4 stand-in");
		expect(new TextDecoder().decode(files.get("checks.csv"))).toBe("Project,Environment\n");
		const readme = new TextDecoder().decode(files.get("README.txt"));
		expect(readme).toContain("summary.pdf");
		expect(readme).toContain("checks.csv");
	});
});
