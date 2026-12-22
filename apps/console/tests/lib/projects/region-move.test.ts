// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Moving an environment to another region (lib/projects/region-move.ts). The rules the server
// enforces on every design write and the board shows before it: which clouds may move an environment
// that holds resources, what a move writes, and which move the review warns about.

import { describe, expect, it } from "vitest";
import {
	canMoveWithResources,
	footprintOfStatus,
	MOVE_REGION_PARAM,
	moveRegionHref,
	pendingRegionMove,
	planRegionWrite,
	regionMoveRefusal,
	reviewRegionMove,
	widestFootprint,
} from "@/lib/projects/region-move";

describe("regionMoveRefusal", () => {
	it("lets Azure, GCP and Hetzner move an environment that holds resources: the plan replaces them", () => {
		for (const provider of ["azure", "gcp", "hetzner"]) {
			expect(regionMoveRefusal({ provider, footprint: "deployed", from: "a", to: "b" })).toBeNull();
			expect(regionMoveRefusal({ provider, footprint: "partial", from: "a", to: "b" })).toBeNull();
		}
	});

	it("refuses AWS and Alibaba while resources may exist, because their plan cannot see the old region", () => {
		for (const provider of ["aws", "alibaba"]) {
			expect(canMoveWithResources(provider)).toBe(false);
			const refusal = regionMoveRefusal({ provider, footprint: "partial", from: "eu-north-1", to: "eu-west-1" });
			expect(refusal).toMatch(/resources in eu-north-1/);
			expect(refusal).toMatch(/Destroy the environment first/);
		}
	});

	it("allows any cloud to move an environment with nothing applied, and a same-region write is no move", () => {
		expect(regionMoveRefusal({ provider: "aws", footprint: "none", from: "a", to: "b" })).toBeNull();
		expect(regionMoveRefusal({ provider: "aws", footprint: "deployed", from: "a", to: "a" })).toBeNull();
	});

	it("refuses when the cloud is not known and resources may exist: unknown is not permission", () => {
		expect(regionMoveRefusal({ provider: null, footprint: "deployed", from: "a", to: "b" })).not.toBeNull();
	});
});

describe("planRegionWrite", () => {
	it("is null when the region does not change, inherited or explicit", () => {
		expect(planRegionWrite({ isDefault: true, environmentRegion: null, projectRegion: "x", next: "x" })).toBeNull();
		expect(planRegionWrite({ isDefault: false, environmentRegion: "y", projectRegion: "x", next: "y" })).toBeNull();
	});

	it("moves the project's region with its default environment, pinning the environments that inherit it", () => {
		expect(planRegionWrite({ isDefault: true, environmentRegion: "x", projectRegion: "x", next: "y" })).toEqual({
			projectRegion: "y",
			pinInheritingOthersTo: "x",
		});
	});

	it("leaves the project's region alone when another environment moves", () => {
		expect(planRegionWrite({ isDefault: false, environmentRegion: null, projectRegion: "x", next: "y" })).toEqual({
			projectRegion: null,
			pinInheritingOthersTo: null,
		});
	});
});

describe("footprints", () => {
	it("a group holds the most any one of its environments holds", () => {
		expect(widestFootprint([])).toBe("none");
		expect(widestFootprint(["none", "partial"])).toBe("partial");
		expect(widestFootprint(["partial", "deployed", "none"])).toBe("deployed");
	});

	it("reads the board's status the way the server reads the environment", () => {
		expect(footprintOfStatus({ deployState: "in-sync", partialDeploy: null, destroyed: false })).toBe("deployed");
		expect(footprintOfStatus({ deployState: "never", partialDeploy: { jobId: null, outcome: "failed" }, destroyed: false })).toBe(
			"partial",
		);
		expect(footprintOfStatus({ deployState: "never", partialDeploy: null, destroyed: false })).toBe("none");
		expect(footprintOfStatus({ deployState: "never", partialDeploy: null, destroyed: true })).toBe("none");
	});
});

describe("the move the review warns about", () => {
	it("is the saved move when the resources are elsewhere than the design", () => {
		expect(pendingRegionMove({ footprint: "partial", deployedRegion: "swedencentral", designRegion: "northeurope" })).toEqual({
			from: "swedencentral",
			to: "northeurope",
		});
		expect(pendingRegionMove({ footprint: "none", deployedRegion: "swedencentral", designRegion: "northeurope" })).toBeNull();
		expect(pendingRegionMove({ footprint: "deployed", deployedRegion: "a", designRegion: "a" })).toBeNull();
		expect(pendingRegionMove({ footprint: "deployed", deployedRegion: null, designRegion: "a" })).toBeNull();
	});

	it("a drafted change wins, from where the resources are", () => {
		const saved = { from: "swedencentral", to: "northeurope" };
		expect(reviewRegionMove({ saved, draft: { from: "northeurope", to: "norwayeast" }, footprint: "partial" })).toEqual({
			from: "swedencentral",
			to: "norwayeast",
		});
		// Drafting back to where the resources are is no move at all.
		expect(reviewRegionMove({ saved, draft: { from: "northeurope", to: "swedencentral" }, footprint: "partial" })).toBeNull();
		// Nothing applied: a draft change recreates nothing.
		expect(reviewRegionMove({ saved: null, draft: { from: "a", to: "b" }, footprint: "none" })).toBeNull();
		expect(reviewRegionMove({ saved: null, draft: { from: "a", to: "b" }, footprint: "deployed" })).toEqual({ from: "a", to: "b" });
		expect(reviewRegionMove({ saved, draft: null, footprint: "deployed" })).toBe(saved);
	});
});

describe("moveRegionHref", () => {
	it("opens the environment's board with the region to draft", () => {
		const href = moveRegionHref({ org: "o", projectSlug: "p", environmentId: "e", region: "northeurope" });
		expect(href).toBe(`/o/p/architecture?environment_id=e&${MOVE_REGION_PARAM}=northeurope`);
		expect(moveRegionHref({ org: "o", projectSlug: "p", environmentId: null, region: "x" })).toBe(
			`/o/p/architecture?${MOVE_REGION_PARAM}=x`,
		);
	});
});
