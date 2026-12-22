// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The Azure regions the console offers and the regions the Azure template can name are ONE list.
// The template names its resources with a short code per location (`azure_locations_short`); the
// pickers (New project, the environment's region in the cluster settings) read the catalog
// (packages/core/catalog/catalog.json → REGION_LABELS). They drifted once: the picker had 20 regions
// and lacked denmarkeast, while #9863 had grown the template's table to every Azure region. A region
// the picker offers that the table lacks used to fail the plan ("Invalid index"); a region the table
// knows that the picker lacks cannot be chosen at all. Both directions are asserted.

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { regionCodes } from "@/components/design-project/canvas/inspector/capability-options";
import { type FieldCtx, NO_CAPABILITIES } from "@/components/design-project/canvas/inspector/config-schema";
import { REGION_LABELS } from "@/lib/cloud-providers";

/** The location keys of the template's `azure_locations_short` map. */
function templateLocations(): string[] {
	const tf = readFileSync(resolve(__dirname, "../../../../../infra/templates/project/azure/locals.tf"), "utf8");
	const start = tf.indexOf("azure_locations_short = {");
	expect(start).toBeGreaterThan(-1);
	const body = tf.slice(start, tf.indexOf("}", start));
	return [...body.matchAll(/^\s*"([a-z0-9]+)"\s*=\s*"[a-z0-9]{3}"\s*$/gm)].map((m) => m[1] ?? "");
}

describe("Azure regions: the picker's catalog and the template's short-name table", () => {
	const table = templateLocations().sort();
	const catalog = Object.keys(REGION_LABELS.azure).sort();

	it("reads a table of real size (a parser that finds nothing would pass the comparison below)", () => {
		expect(table.length).toBeGreaterThanOrEqual(50);
		expect(table).toContain("denmarkeast");
	});

	it("every region the picker offers has a template short name", () => {
		expect(catalog.filter((r) => !table.includes(r))).toEqual([]);
	});

	it("every region the template names is offered by the picker", () => {
		expect(table.filter((r) => !catalog.includes(r))).toEqual([]);
	});

	it("offers only catalog regions from the account's synced locations", () => {
		const ctx: FieldCtx = {
			provider: "azure",
			config: {},
			caps: {
				...NO_CAPABILITIES,
				provider: "azure",
				identityId: "id-1",
				state: "ready",
				regions: ["swedencentral", "denmarkeast", "eastus2euap"],
			},
		};
		expect(regionCodes(ctx)).toEqual(["swedencentral", "denmarkeast"]);
	});
});
