// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import "server-only";
import { getRegionPrices } from "@/lib/pricing/region-prices";
import {
	DB_CAPACITY,
	DEFAULT_CACHE_NODE,
	DEFAULT_INSTANCE_TYPE,
	DEFAULT_REGION,
	type CloudProviderSlug,
} from "@/lib/cloud-providers";
import { offeredClouds } from "@/lib/cloud-providers/availability";
import { type CostItem, computeCostItems } from "@/lib/cost/compute-cost-items";
import { clusterCostMeta } from "@/lib/cost/project-cost";
import { isPlacementProvider } from "@/lib/proposals/contract";
import type { InferredStack } from "./schema";

export interface ProviderCost {
	provider: CloudProviderSlug;
	region: string;
	monthly: number;
	items: CostItem[];
}

/**
 * The clouds a comparison prices: the ones this deployment offers (lib/cloud-providers/availability.ts)
 * that a proposal can be placed on. A hand-written list here once priced Alibaba, which is hidden,
 * and left out Hetzner, which is offered.
 */
export function comparedProviders(): CloudProviderSlug[] {
	return offeredClouds().filter(isPlacementProvider);
}

/** A provider-default cost input for the inferred stack (counts → resources). */
function costInputForProvider(stack: InferredStack, provider: CloudProviderSlug) {
	const count = (kind: string) =>
		stack.needs.filter((n) => n.kind === kind).length;
	const cap = DB_CAPACITY[provider];
	return {
		instanceTypes: [DEFAULT_INSTANCE_TYPE[provider]],
		nodeDesiredSize: 2,
		singleNatGateway: true,
		databases: Array.from({ length: count("database") }, () => ({
			min_capacity: cap.defaultMin,
			max_capacity: cap.defaultMax,
		})),
		caches: Array.from({ length: count("cache") }, () => ({
			node_type: DEFAULT_CACHE_NODE[provider],
			num_cache_nodes: 1,
		})),
		cloudfrontWaf: false,
		applicationWaf: false,
		nosqlCount: count("nosql"),
		secretsCount: count("secret"),
	};
}

/**
 * Estimate the inferred stack's monthly cost on each offered cloud ({@link comparedProviders}:
 * cluster + nat + dbs + caches + nosql + secrets), priced with live region prices where available
 * (AWS) and the cost model's fallback rates otherwise. Ranked cheapest-first.
 */
export async function compareProviders(
	stack: InferredStack,
): Promise<ProviderCost[]> {
	const results = await Promise.all(
		comparedProviders().map(async (provider) => {
			const region = DEFAULT_REGION[provider];
			const prices = await getRegionPrices(region).catch(() => null);
			// A hypothetical stack placed wholly on `provider`: the cluster and the project share it.
			const { items, total } = computeCostItems(
				costInputForProvider(stack, provider),
				prices,
				clusterCostMeta(provider, provider),
			);
			return { provider, region, monthly: Math.round(total), items };
		}),
	);
	return results.sort((a, b) => a.monthly - b.monthly);
}
