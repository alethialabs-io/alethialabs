// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// #6872: the scan's cost comparison prices the clouds this deployment OFFERS. Its hand-written list
// once priced Alibaba while it was hidden and never Hetzner (offered).

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { InferredStack } from "@/lib/scanner/schema";

const askedRegions: string[] = vi.hoisted(() => []);
vi.mock("@/lib/pricing/region-prices", () => ({
	getRegionPrices: async (region: string) => {
		askedRegions.push(region);
		throw new Error("offline");
	},
}));

const { comparedProviders, compareProviders } = await import("@/lib/scanner/compare");
const { withHiddenClouds } = await import("@/lib/cloud-providers/availability");
const { hideCloudInCatalog } = await import("@/tests/support/hidden-provisionable-cloud");

const STACK: InferredStack = {
	runtime: "node",
	summary: "An app with a database.",
	scale: "small",
	container: { dockerfile: true },
	needs: [{ kind: "database", confidence: 0.9, rationale: "pg" }],
};

describe("compareProviders", () => {
	beforeEach(() => {
		askedRegions.length = 0;
	});

	it("prices every offered cloud — Hetzner and Alibaba among them — and no hidden one", async () => {
		expect(comparedProviders()).toEqual(["aws", "gcp", "azure", "alibaba", "hetzner"]);
		const { ranked, notEstimated } = await compareProviders(STACK);
		expect([...ranked, ...notEstimated].map((c) => c.provider).sort()).toEqual([
			"alibaba",
			"aws",
			"azure",
			"gcp",
			"hetzner",
		]);
	});

	// The figures are written out, not recomputed: Hetzner's database was once priced as 10 Aurora
	// capacity units, which put this stack at $1,114 there.
	it("prices an app with one database at each cloud's own rates", async () => {
		const { ranked, notEstimated } = await compareProviders(STACK);
		expect(ranked.map((c) => [c.provider, c.monthly])).toEqual([
			["hetzner", 58],
			["gcp", 186],
			["azure", 195],
			["aws", 296],
		]);
		expect(notEstimated).toEqual([
			{
				provider: "alibaba",
				region: "ap-southeast-1",
				missing: ["ApsaraDB RDS for PostgreSQL · not estimated"],
			},
		]);
	});

	it("ranks every cloud when nothing in the stack lacks a price", async () => {
		const { ranked, notEstimated } = await compareProviders({ ...STACK, needs: [] });
		expect(ranked).toHaveLength(5);
		expect(notEstimated).toEqual([]);
	});

	it("asks the AWS price API about AWS only", async () => {
		await compareProviders(STACK);
		expect(askedRegions).toEqual(["eu-west-1"]);
	});

	describe("with a provisioning cloud hidden", () => {
		// No provisioning cloud is hidden in the real catalog since 2026-12-10, so Alibaba is marked
		// hidden for this block (tests/support/hidden-provisionable-cloud.ts).
		hideCloudInCatalog("alibaba");

		it("does not price it, and prices it once the operator setting names it", async () => {
			expect(comparedProviders()).not.toContain("alibaba");
			const providers = await withHiddenClouds(["alibaba"], () => comparedProviders());
			expect(providers).toContain("alibaba");
		});
	});
});
