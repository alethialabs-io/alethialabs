// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The region rule a new project is held to, on every surface: the region must be one the region
// catalog lists for the project's cloud (the cloud of its account), or, for a project with no account
// yet, one some offered cloud lists. The page picks from that same catalog (region-select.tsx), so a
// person never meets this; an agent or a script that types a region does, before anything is written,
// instead of at the first plan. One function, called by the one create (lib/projects/create.ts).

import { type CloudProviderSlug, REGION_LABELS } from "@/lib/cloud-providers";
import { CLOUD_PROVIDER_SLUGS, isCloudProviderSlug } from "@/lib/cloud-providers/provider-slug";

/** A region the catalog does not list for the project's cloud. `valid` is what it does list, sorted. */
export class RegionUnknownError extends Error {
	constructor(
		readonly region: string,
		readonly provider: CloudProviderSlug | null,
		readonly valid: readonly string[],
	) {
		super(
			provider
				? `${region} is not a ${provider} region. Use one of: ${valid.join(", ")}.`
				: `${region} is not a region of any cloud. Use a region of the cloud you will connect, for example ${valid.slice(0, 3).join(", ")}.`,
		);
		this.name = "RegionUnknownError";
	}
}

/** The region codes the catalog lists for `provider`, or for every cloud when null. Sorted. */
export function catalogRegions(provider: CloudProviderSlug | null): string[] {
	const clouds = provider ? [provider] : CLOUD_PROVIDER_SLUGS;
	return [...new Set(clouds.flatMap((p) => Object.keys(REGION_LABELS[p] ?? {})))].sort();
}

/** The refusal for a region the catalog does not list for `provider` (any cloud when null), or null. Pure. */
export function regionProblem(region: string, provider: CloudProviderSlug | null): RegionUnknownError | null {
	const valid = catalogRegions(provider);
	return valid.includes(region) ? null : new RegionUnknownError(region, provider, valid);
}

/** {@link regionProblem} for a cloud named as stored (an account row's `provider`), any cloud when unknown. */
export function regionProblemOn(region: string, provider: string | null): RegionUnknownError | null {
	return regionProblem(region, provider !== null && isCloudProviderSlug(provider) ? provider : null);
}
