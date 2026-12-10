// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// #6872: the scan's cost comparison prices the clouds this deployment OFFERS. Its hand-written list
// once priced Alibaba while it was hidden and never Hetzner (offered).

import { describe, expect, it, vi } from "vitest";
import type { InferredStack } from "@/lib/scanner/schema";

vi.mock("@/lib/pricing/region-prices", () => ({ getRegionPrices: async () => Promise.reject(new Error("offline")) }));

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
	it("prices every offered cloud — Hetzner and Alibaba among them — and no hidden one", async () => {
		expect(comparedProviders()).toEqual(["aws", "gcp", "azure", "alibaba", "hetzner"]);
		const costs = await compareProviders(STACK);
		expect(costs.map((c) => c.provider).sort()).toEqual(["alibaba", "aws", "azure", "gcp", "hetzner"]);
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
