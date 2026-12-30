// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The region rule a new project is held to, on every surface (the page, the CLI and MCP all reach it
// through the one create, lib/projects/create.ts). Its source is what a plan needs, not the list the
// region picker shows:
//
//   - a cloud whose project template names its regions (AWS and GCP put a short region code into
//     every resource name, `aws_regions_short` / `gcp_regions_short` in infra/templates/project/*/
//     locals.tf) takes exactly the regions of that table. The table is copied into
//     `TEMPLATE_REGIONS` below, and tests/lib/projects/region-problem.test.ts reads the two
//     locals.tf files and fails when the copy and the templates differ, in either direction;
//   - any other cloud, offered or hidden, has no such table, so its template plans whatever region
//     the cloud itself accepts and nothing is refused here;
//   - a project with no account yet takes a region some cloud is known to have: the two tables, plus
//     every region the catalog lists for any cloud.
//
// A GCP region may also be written as one of its zones (`europe-west3-a`): the template strips the
// zone letter before it looks the region up, and so does this rule.

import { REGION_LABELS } from "@/lib/cloud-providers";
import { CLOUD_PROVIDER_SLUGS } from "@/lib/cloud-providers/provider-slug";

/**
 * The regions each region-coded project template plans, as its locals.tf table lists them. A copy,
 * held equal to the templates by a test; see the file header.
 */
export const TEMPLATE_REGIONS = {
	aws: [
		"af-south-1", "ap-east-1", "ap-northeast-1", "ap-northeast-2", "ap-northeast-3", "ap-south-1",
		"ap-southeast-1", "ap-southeast-2", "ca-central-1", "eu-central-1", "eu-north-1", "eu-south-1",
		"eu-west-1", "eu-west-2", "eu-west-3", "me-south-1", "sa-east-1", "us-east-1", "us-east-2",
		"us-west-1", "us-west-2",
	],
	gcp: [
		"us-central1", "us-east1", "us-east4", "us-east5", "us-south1", "us-west1", "us-west2", "us-west3",
		"us-west4", "northamerica-northeast1", "northamerica-northeast2", "southamerica-east1",
		"southamerica-west1", "europe-west1", "europe-west2", "europe-west3", "europe-west4", "europe-west6",
		"europe-west8", "europe-west9", "europe-west10", "europe-west12", "europe-north1", "europe-central2",
		"europe-southwest1", "asia-east1", "asia-east2", "asia-northeast1", "asia-northeast2",
		"asia-northeast3", "asia-south1", "asia-south2", "asia-southeast1", "asia-southeast2",
		"australia-southeast1", "australia-southeast2", "me-west1", "me-central1", "africa-south1",
	],
} as const satisfies Record<string, readonly string[]>;

/** A cloud whose project template names its regions. */
type RegionCodedCloud = keyof typeof TEMPLATE_REGIONS;

/** True for a cloud with a template region table. */
function isRegionCoded(provider: string): provider is RegionCodedCloud {
	return Object.hasOwn(TEMPLATE_REGIONS, provider);
}

/** A region the project's cloud cannot plan. `valid` is what it can, sorted; empty when the list is too broad to name. */
export class RegionUnknownError extends Error {
	constructor(
		readonly region: string,
		readonly provider: string | null,
		readonly valid: readonly string[],
	) {
		super(
			provider
				? `${region} is not a ${provider} region a project can be created in. Use one of: ${valid.join(", ")}.`
				: `${region} is not a region of any cloud. Use a region of the cloud you will connect, for example eu-central-1.`,
		);
		this.name = "RegionUnknownError";
	}
}

/**
 * The regions a project on `provider` can be created in, sorted: its template's table for a
 * region-coded cloud, every known region of every cloud when `provider` is null, and null (anything)
 * for a cloud whose template names no regions. Pure.
 */
export function creatableRegions(provider: string | null): string[] | null {
	if (provider === null) {
		const catalog = CLOUD_PROVIDER_SLUGS.flatMap((p) => Object.keys(REGION_LABELS[p] ?? {}));
		return [...new Set([...TEMPLATE_REGIONS.aws, ...TEMPLATE_REGIONS.gcp, ...catalog])].sort();
	}
	return isRegionCoded(provider) ? [...TEMPLATE_REGIONS[provider]].sort() : null;
}

/** The region a template looks up for `region` on `provider`: a GCP zone's region, else itself. Pure. */
function regionKey(region: string, provider: string | null): string {
	return provider === "gcp" || provider === null ? region.replace(/-[a-z]$/, "") : region;
}

/** The refusal for a region `provider`'s projects cannot be created in (any cloud's when null), or null. Pure. */
export function regionProblem(region: string, provider: string | null): RegionUnknownError | null {
	const valid = creatableRegions(provider);
	if (valid === null) return null;
	return valid.includes(region) || valid.includes(regionKey(region, provider))
		? null
		: new RegionUnknownError(region, provider, provider === null ? [] : valid);
}
