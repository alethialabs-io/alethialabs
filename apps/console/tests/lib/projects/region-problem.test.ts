// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The region rule's source is the project templates' own region tables (lib/projects/region-problem.ts).
// The first block reads infra/templates/project/{aws,gcp}/locals.tf and fails when TEMPLATE_REGIONS and
// a table differ in either direction, so a region added to a template is creatable at once, and one
// removed is refused before a plan would fail on it.

import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { creatableRegions, regionProblem, TEMPLATE_REGIONS } from "@/lib/projects/region-problem";

const TEMPLATES = path.resolve(__dirname, "../../../../../infra/templates/project");

/** The keys of the `<name> = { "<region>" = "<code>" … }` table in `<cloud>/locals.tf`. */
function templateTable(cloud: string, name: string): string[] {
	const source = readFileSync(path.join(TEMPLATES, cloud, "locals.tf"), "utf8");
	const block = new RegExp(`${name}\\s*=\\s*\\{([\\s\\S]*?)\\n\\s*\\}`).exec(source)?.[1];
	if (block === undefined) throw new Error(`${cloud}/locals.tf has no ${name} table`);
	return [...block.matchAll(/"([a-z0-9-]+)"\s*=\s*"[a-z0-9]+"/g)].map((m) => m[1] ?? "").sort();
}

describe("the region tables are the templates' own", () => {
	it.each([
		["aws", "aws_regions_short"],
		["gcp", "gcp_regions_short"],
	] as const)("%s: TEMPLATE_REGIONS equals %s in locals.tf", (cloud, name) => {
		const table = templateTable(cloud, name);
		expect(table.length).toBeGreaterThan(10);
		expect([...TEMPLATE_REGIONS[cloud]].sort()).toEqual(table);
	});
});

describe("regionProblem", () => {
	it.each(["af-south-1", "ap-east-1", "ap-northeast-3", "ca-central-1", "me-south-1", "eu-central-1"])(
		"accepts %s on AWS, which the AWS template plans",
		(region) => {
			expect(regionProblem(region, "aws")).toBeNull();
		},
	);

	it("refuses an AWS region the template cannot plan, listing the ones it can", () => {
		const refusal = regionProblem("eu-central-2", "aws");
		expect(refusal?.valid).toContain("ca-central-1");
		expect(refusal?.message).toContain("eu-central-2");
		expect(regionProblem("europe-west1", "aws")).not.toBeNull();
	});

	it("takes a GCP zone as its region, as the template does", () => {
		expect(regionProblem("europe-west3-a", "gcp")).toBeNull();
		expect(regionProblem("europe-west99", "gcp")).not.toBeNull();
	});

	it("refuses nothing on a cloud whose template names no regions, offered or hidden", () => {
		for (const cloud of ["azure", "hetzner", "alibaba", "digitalocean", "civo"]) {
			expect(creatableRegions(cloud)).toBeNull();
			expect(regionProblem("anywhere-1", cloud)).toBeNull();
		}
	});

	it("without an account, takes a region some cloud has, and refuses one no cloud has", () => {
		expect(regionProblem("ca-central-1", null)).toBeNull();
		expect(regionProblem("europe-west1", null)).toBeNull();
		expect(regionProblem("nowhere-1", null)).not.toBeNull();
	});
});
