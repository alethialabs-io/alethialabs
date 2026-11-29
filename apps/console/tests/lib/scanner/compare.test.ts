// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// #6872: the scan's cost comparison prices the clouds this deployment OFFERS. Its hand-written list
// priced Alibaba (hidden) and never Hetzner (offered).

import { describe, expect, it, vi } from "vitest";
import type { InferredStack } from "@/lib/scanner/schema";

vi.mock("@/lib/pricing/region-prices", () => ({ getRegionPrices: async () => Promise.reject(new Error("offline")) }));

const { comparedProviders, compareProviders } = await import("@/lib/scanner/compare");
const { withHiddenClouds } = await import("@/lib/cloud-providers/availability");

const STACK: InferredStack = {
	runtime: "node",
	summary: "An app with a database.",
	scale: "small",
	container: { dockerfile: true },
	needs: [{ kind: "database", confidence: 0.9, rationale: "pg" }],
};

describe("compareProviders", () => {
	it("prices every offered cloud — Hetzner among them — and no hidden one", async () => {
		expect(comparedProviders()).toEqual(["aws", "gcp", "azure", "hetzner"]);
		const costs = await compareProviders(STACK);
		expect(costs.map((c) => c.provider).sort()).toEqual(["aws", "azure", "gcp", "hetzner"]);
	});

	it("prices a hidden cloud once the operator setting names it", async () => {
		const providers = await withHiddenClouds(["alibaba"], () => comparedProviders());
		expect(providers).toContain("alibaba");
	});
});
