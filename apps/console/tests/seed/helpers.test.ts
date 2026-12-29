// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { generateKeyPairSync } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import type { Db } from "@/lib/db";
import { seedConnectors } from "@/lib/seed/builders";
import { costBreakdown, planChanges } from "@/lib/seed/evidence";
import { makeIds, uuidv5 } from "@/lib/seed/ids";
import { PROJECTS } from "@/lib/seed/catalog";
import { parseCostBreakdown } from "@/lib/plan/parse-cost";
import { platformSigningKey } from "@/lib/evidence/platform-key";
import { verifyReceiptSignature } from "@/lib/evidence/receipt-verify";
import { signReceipt } from "@/lib/seed/receipt-sign";
import type { VerifyReceiptBody } from "@/types/jsonb.types";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function sampleBody(): VerifyReceiptBody {
	const report = {
		verdict: "pass" as const,
		catalog_version: "2026.07.1",
		provider: "aws",
		controls: [{ id: "iam-001", title: "No static keys", severity: "high" as const, status: "pass" as const, provider: "aws" }],
		summary: { pass: 1, fail: 0, warn: 0, not_evaluable: 0 },
	};
	return {
		version: "1",
		plan_sha256: "d00afee3a0a1aa46d3814c234df364d0ffee658def91126693e00cea6ab0f0c9",
		provider_versions: { helm: "2.14.0", aws: "5.62.0" },
		catalog_version: "2026.07.1",
		provider: "aws",
		verdict: "pass",
		report,
	};
}

describe("seed ids", () => {
	it("produces valid, deterministic v5 uuids", () => {
		expect(uuidv5("x")).toMatch(UUID_RE);
		expect(uuidv5("x")).toBe(uuidv5("x"));
		expect(uuidv5("x")).not.toBe(uuidv5("y"));
	});

	it("scopes ids by slug so different demo orgs never collide", () => {
		const a = makeIds("demo-acme");
		const b = makeIds("demo-globex");
		expect(a("project:payments")).toBe(a("project:payments"));
		expect(a("project:payments")).not.toBe(b("project:payments"));
	});
});

describe("signReceipt", () => {
	const prev = process.env.ALETHIA_RECEIPT_SIGNING_KEY;
	afterEach(() => {
		if (prev === undefined) delete process.env.ALETHIA_RECEIPT_SIGNING_KEY;
		else process.env.ALETHIA_RECEIPT_SIGNING_KEY = prev;
	});

	it("emits an honestly-unsigned receipt when no key is set", () => {
		delete process.env.ALETHIA_RECEIPT_SIGNING_KEY;
		const r = signReceipt(sampleBody());
		expect(r.algorithm).toBe("none");
		expect(r.signature).toBeUndefined();
		expect(r.receipt.plan_sha256).toBe(sampleBody().plan_sha256);
	});

	it("signs deterministically with a demo ed25519 key", () => {
		const priv = generateKeyPairSync("ed25519").privateKey;
		const jwk = priv.export({ format: "jwk" }) as { d: string; x: string };
		const key64 = Buffer.concat([Buffer.from(jwk.d, "base64url"), Buffer.from(jwk.x, "base64url")]);
		expect(key64.length).toBe(64);
		process.env.ALETHIA_RECEIPT_SIGNING_KEY = key64.toString("base64");

		const r1 = signReceipt(sampleBody());
		const r2 = signReceipt(sampleBody());
		expect(r1.algorithm).toBe("ed25519");
		expect(r1.key_id).toMatch(/^[0-9a-f]{16}$/);
		expect(r1.signature).toBeTruthy();
		// Deterministic — same body + key ⇒ identical signature.
		expect(r1.signature).toBe(r2.signature);
	});

	it("carries its public key, so the Evidence page verifies it as signed with the platform key (EVI-1)", () => {
		const priv = generateKeyPairSync("ed25519").privateKey;
		const jwk = priv.export({ format: "jwk" }) as { d: string; x: string };
		process.env.ALETHIA_RECEIPT_SIGNING_KEY = Buffer.concat([
			Buffer.from(jwk.d, "base64url"),
			Buffer.from(jwk.x, "base64url"),
		]).toString("base64");

		const r = signReceipt(sampleBody());
		const platform = platformSigningKey();
		expect(r.public_key).toBe(platform?.publicKey);
		expect(r.key_id).toBe(platform?.keyId);
		const trusted = platform ? [{ key_id: platform.keyId, public_key: platform.publicKey, source: "platform" }] : [];
		const verdict = verifyReceiptSignature(r, trusted);
		expect(verdict).toMatchObject({ verified: true, trust: "platform" });
		// Without the embedded key the same receipt reads as altered: the verifier is not loosened.
		const { public_key: _dropped, ...stripped } = r;
		expect(verifyReceiptSignature(stripped, trusted).verified).toBe(false);
	});
});

describe("a seeded plan's cost", () => {
	it("prices the creates as the plan's change, gives a changed resource its existing cost, and sums to the total", () => {
		const env = PROJECTS.flatMap((p) => p.environments).find((e) => e.monthlyCost === 96) ?? PROJECTS[0].environments[0];
		const changes = planChanges("aws", env);
		const cost = parseCostBreakdown(costBreakdown(612, changes, 18));
		const byName = new Map(cost.resources.map((r) => [r.name, r.monthlyCost]));
		const creates = changes.filter((c) => c.change.actions.join() === "create").map((c) => c.address);
		// No create in this plan bears cost, so the creates share the change between them.
		expect(creates.reduce((s, a) => s + (byName.get(a) ?? 0), 0)).toBeCloseTo(18);
		// The node group and the cache are updated: each carries what it costs, not a share of the change.
		expect(byName.get("aws_eks_node_group.default")).toBeGreaterThan(18);
		expect(cost.resources.reduce((s, r) => s + (r.monthlyCost ?? 0), 0)).toBeCloseTo(612);
	});

	it("prices a created server alone when the rest of the plan costs nothing", () => {
		const cost = parseCostBreakdown(costBreakdown(96, planChanges("hetzner", PROJECTS[0].environments[0]), 18));
		expect(cost.resources.find((r) => r.name === "hcloud_server.worker[2]")?.monthlyCost).toBe(18);
		expect(cost.resources.find((r) => r.name.startsWith("hcloud_firewall"))).toBeUndefined();
		expect(cost.resources.reduce((s, r) => s + (r.monthlyCost ?? 0), 0)).toBeCloseTo(96);
	});
});

describe("the seeded cloud accounts", () => {
	it("show each verification state: verified, failing since it last passed, failing and never passed, all in the past", async () => {
		const rows: Record<string, unknown>[] = [];
		const db = {
			insert: () => ({
				values: (v: Record<string, unknown>) => {
					rows.push(v);
					return { onConflictDoUpdate: async () => undefined };
				},
			}),
		};
		const now = new Date("2026-12-29T09:00:00Z");
		const id = makeIds("demo-unit");
		// The seed only inserts; the fake answers exactly that call shape (as tests/seed/approvals.test.ts does).
		await seedConnectors({ db: db as unknown as Db, ownerId: id("user:owner"), orgId: id("org"), ownerEmail: "dana@acme.example", slug: "demo-unit", id, now });
		const healthy = rows.filter((r) => r.status === "connected");
		const degraded = rows.filter((r) => r.status === "degraded");
		const failed = rows.filter((r) => r.status === "failed");
		expect(healthy.length).toBeGreaterThanOrEqual(1);
		expect(degraded).toHaveLength(1);
		expect(failed).toHaveLength(1);
		expect(degraded[0]).toMatchObject({ is_verified: true });
		expect(degraded[0].missing_permissions).toEqual(expect.arrayContaining(["iam:PassRole"]));
		expect(String(degraded[0].last_error)).toMatch(/is not authorized to perform: eks:CreateCluster/);
		expect(failed[0]).toMatchObject({ is_verified: false, last_passed_at: null });
		// A healthy account last passed at its last check; the degraded one passed before it began failing.
		for (const r of healthy) expect(r.last_passed_at).toEqual(r.last_tested_at);
		const at = (v: unknown) => (v instanceof Date ? v.getTime() : Number.NaN);
		expect(at(degraded[0].last_passed_at)).toBeLessThan(at(degraded[0].last_tested_at));
		// No time ahead of the reader: the failing accounts were checked minutes ago, the rest verified earlier.
		for (const r of rows) expect(r.last_tested_at instanceof Date && r.last_tested_at.getTime() < now.getTime()).toBe(true);
		for (const r of [...degraded, ...failed]) expect(now.getTime() - at(r.last_tested_at)).toBeLessThan(10 * 60_000);
	});
});
