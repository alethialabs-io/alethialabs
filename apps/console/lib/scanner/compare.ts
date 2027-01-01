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

/** A cloud the comparison leaves out of the ranking, and the lines it has no price for. */
export interface UnrankedProvider {
	provider: CloudProviderSlug;
	region: string;
	/** What was not priced, e.g. `ApsaraDB for Redis · not estimated`. */
	missing: string[];
}

/**
 * What no comparison counts, whatever the stack: said beside the figures, because the list prices of
 * the main parts are not a bill.
 */
export const COMPARISON_LEAVES_OUT = [
	"data transfer and requests",
	"queues, topics, object storage and NoSQL usage",
	"taxes, discounts and free tiers",
] as const;

/** The clouds with a complete estimate, cheapest first, and the ones without. */
export interface ProviderComparison {
	ranked: ProviderCost[];
	notEstimated: UnrankedProvider[];
}

/**
 * The clouds a comparison prices: the ones this deployment offers (lib/cloud-providers/availability.ts)
 * that a proposal can be placed on. A hand-written list here once priced Alibaba, which is hidden,
 * and left out Hetzner, which is offered.
 */
export function comparedProviders(): CloudProviderSlug[] {
	return offeredClouds().filter(isPlacementProvider);
}

/** What a comparison reads of a scan: its needs. Several scans are compared as all their needs together. */
export type ComparedStack = Pick<InferredStack, "needs">;

/** A provider-default cost input for the inferred stack (counts → resources). */
function costInputForProvider(stack: ComparedStack, provider: CloudProviderSlug) {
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
		// A hypothetical stack has no domain, so no service of it answers on the internet.
		publicServices: 0,
	};
}

/**
 * Estimate the inferred stack's monthly cost on each offered cloud ({@link comparedProviders}:
 * cluster + nat + dbs + caches + nosql + secrets), from that cloud's own rates: AWS's live price
 * table on AWS, the catalog's elsewhere. Ranked cheapest-first. A cloud with a line nobody has a
 * price for is not ranked: its total would look cheap because something is missing from it.
 */
export async function compareProviders(
	stack: ComparedStack,
): Promise<ProviderComparison> {
	const results = await Promise.all(
		comparedProviders().map(async (provider) => {
			const region = DEFAULT_REGION[provider];
			const prices = provider === "aws" ? await getRegionPrices(region).catch(() => null) : null;
			// A hypothetical stack placed wholly on `provider`: the cluster and the project share it.
			const { items, total, complete } = computeCostItems(
				costInputForProvider(stack, provider),
				prices,
				clusterCostMeta(provider, provider),
			);
			return { provider, region, monthly: Math.round(total), items, complete };
		}),
	);
	return {
		ranked: results
			.filter((r) => r.complete)
			.map(({ provider, region, monthly, items }) => ({ provider, region, monthly, items }))
			.sort((a, b) => a.monthly - b.monthly),
		notEstimated: results
			.filter((r) => !r.complete)
			.map(({ provider, region, items }) => ({
				provider,
				region,
				missing: [...new Set(items.filter((i) => i.cost === null).map((i) => i.detail ?? i.label))],
			})),
	};
}
