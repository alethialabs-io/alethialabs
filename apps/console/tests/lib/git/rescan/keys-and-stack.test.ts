// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// GIT-G12 (#6887): the re-scan key and the stack comparison.
//   - The stored key is the hash `scanRepo` stores for a keyed scan (app/server/actions/scanner.ts
//     `scanKeyHash`: SHA-256 over `scan:<org>:<user>:<key>`), recomputed here from that formula — a
//     change to either side alone fails this test.
//   - The key is per project, per source and per commit.
//   - Only a need's kind and engine family count as a change; confidence, name and rationale do not.

import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { rescanScanKey, rescanScanStoredKey } from "@/lib/git/rescan/keys";
import { addedNeeds, needKey, signaturesDiffer, stackSignature } from "@/lib/git/rescan/stack";
import type { InferredNeed } from "@/lib/scanner/schema";

const ORG = "0b6c7f5e-1f4a-4c55-9a51-6f5b2c0e9d11";
const USER = "1c6c7f5e-1f4a-4c55-9a51-6f5b2c0e9d12";
const PROJECT = "5e0c7f5e-1f4a-4c55-9a51-6f5b2c0e9d13";
const SOURCE = "6e0c7f5e-1f4a-4c55-9a51-6f5b2c0e9d14";
const SHA = "a".repeat(40);

/** One need, as a model answers it. */
function need(kind: InferredNeed["kind"], engine?: string, extra: Partial<InferredNeed> = {}): InferredNeed {
	return { kind, engine, confidence: 0.8, rationale: "seen", ...extra };
}

describe("rescanScanStoredKey", () => {
	it("is the hash scanRepo stores for the re-scan key", () => {
		const expected = createHash("sha256").update(`scan:${ORG}:${USER}:git-rescan-scan:${PROJECT}:${SOURCE}:${SHA}`).digest("hex");
		expect(rescanScanKey(PROJECT, SOURCE, SHA)).toBe(`git-rescan-scan:${PROJECT}:${SOURCE}:${SHA}`);
		expect(rescanScanStoredKey(ORG, USER, PROJECT, SOURCE, SHA)).toBe(expected);
	});

	it("differs per commit, per source, per project and per person", () => {
		const base = rescanScanStoredKey(ORG, USER, PROJECT, SOURCE, SHA);
		expect(rescanScanStoredKey(ORG, USER, PROJECT, SOURCE, "b".repeat(40))).not.toBe(base);
		expect(rescanScanStoredKey(ORG, USER, PROJECT, PROJECT, SHA)).not.toBe(base);
		expect(rescanScanStoredKey(ORG, USER, SOURCE, SOURCE, SHA)).not.toBe(base);
		expect(rescanScanStoredKey(ORG, ORG, PROJECT, SOURCE, SHA)).not.toBe(base);
	});
});

describe("the stack signature", () => {
	it("keeps kind and engine family, sorted and without repeats", () => {
		const stack = { needs: [need("cache", "Redis"), need("database", "postgresql"), need("database", "postgresql", { name: "other" })] };
		expect(stackSignature(stack)).toEqual(["cache:redis", "database:postgresql"]);
		expect(needKey(need("secret"))).toBe("secret:");
	});

	it("ignores what moves between two runs of a model on the same code", () => {
		const a = stackSignature({ needs: [need("database", "postgresql", { confidence: 0.9, name: "db", sizeHint: "small" })] });
		const b = stackSignature({ needs: [need("database", "postgresql", { confidence: 0.4, name: "orders", rationale: "x" })] });
		expect(signaturesDiffer(a, b)).toBe(false);
		expect(signaturesDiffer(a, ["cache:redis"])).toBe(true);
		expect(signaturesDiffer(a, [...a, "cache:redis"])).toBe(true);
	});

	it("names only the needs the previous signature did not have, once each", () => {
		const next = { needs: [need("database", "postgresql"), need("cache", "redis"), need("cache", "redis", { name: "b" }), need("queue", "sqs")] };
		expect(addedNeeds(["database:postgresql"], next).map(needKey)).toEqual(["cache:redis", "queue:sqs"]);
		expect(addedNeeds(["database:postgresql", "cache:redis", "queue:sqs"], next)).toEqual([]);
	});
});
