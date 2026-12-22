// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// Which regions the create screen marks "not available for this subscription". Only evidence marks
// one: a region the subscription's own list leaves out, or one where every synced VM size is
// restricted or has no quota. With nothing synced, nothing is marked.

import { describe, expect, it } from "vitest";
import { alternativeRegions, unavailableRegions } from "@/lib/cloud-providers/region-availability";

const CATALOG = ["westeurope", "swedencentral", "northeurope", "eastus"];

describe("unavailableRegions", () => {
	it("fails open with nothing synced", () => {
		expect(unavailableRegions(CATALOG, [], [{ region: "westeurope", total: 4, launchable: 0 }])).toEqual([]);
	});

	it("marks the regions the subscription's own list does not offer", () => {
		expect(unavailableRegions(CATALOG, ["swedencentral", "northeurope", "westeurope"], [])).toEqual(["eastus"]);
	});

	it("marks a region where every synced size is restricted, and not one still being synced", () => {
		expect(
			unavailableRegions(CATALOG, CATALOG, [
				{ region: "westeurope", total: 120, launchable: 0 },
				{ region: "swedencentral", total: 140, launchable: 98 },
				{ region: "northeurope", total: 0, launchable: 0 },
			]),
		).toEqual(["westeurope"]);
	});
});

describe("alternativeRegions", () => {
	const catalog = [
		{ code: "westeurope", group: "Europe" },
		{ code: "swedencentral", group: "Europe" },
		{ code: "northeurope", group: "Europe" },
		{ code: "eastus", group: "Americas" },
	];

	// AKSCapacityHeavyUsage in swedencentral on a subscription that cannot use westeurope (beta 12-22).
	it("suggests usable regions near the failed one first, never the failed or an unavailable one", () => {
		expect(alternativeRegions("swedencentral", catalog, ["westeurope"])).toEqual(["northeurope", "eastus"]);
		expect(alternativeRegions("swedencentral", catalog, [], 1)).toEqual(["westeurope"]);
	});
});
