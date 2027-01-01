// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The estimate's NAT gateway, database, cache and load-balancer lines. Each is priced from the rate of ITS OWN
// cloud in the catalog (`service_rates`), for the SKU that cloud's template deploys. AWS's rates
// once priced all three on every cloud. A rate the catalog does not have gives a line without a
// cost, so a caller can say "not estimated" instead of showing a figure nobody read.

import {
	CATALOG,
	type CloudProviderSlug,
	type LoadBalancerRate,
	nearestCacheTier,
} from "@/lib/cloud-providers/generated/catalog";
import type { RegionPrices } from "@/lib/pricing/region-prices";
import type { CostItem } from "./compute-cost-items";

export const HOURS_PER_MONTH = 730;

/** The parts of a database the estimate reads. A sizing field a cloud's template ignores is ignored here too. */
export interface DatabaseRow {
	name?: string | null;
	min_capacity?: number | null;
	max_capacity?: number | null;
	instance_class?: string | null;
	storage_gb?: number | null;
	replicas?: number | null;
}

/** The parts of a cache the estimate reads. */
export interface CacheRow {
	name?: string | null;
	engine?: string | null;
	node_type?: string | null;
	num_cache_nodes?: number | null;
	memory_gb?: number | null;
	storage_gb?: number | null;
	multi_az?: boolean | null;
}

/** A line the estimate has no price for; `what` names the thing that was not priced. */
function notEstimated(label: string, what: string): CostItem {
	return { label, cost: null, detail: `${what} · not estimated` };
}

/** The live AWS price table when the line is on AWS, and nothing on any other cloud. */
function livePrices(provider: CloudProviderSlug, prices: RegionPrices | null): RegionPrices | null {
	return provider === "aws" ? prices : null;
}

/** `2x sku`, or just the SKU for a single instance. */
function counted(nodes: number, what: string): string {
	return nodes === 1 ? what : `${nodes}x ${what}`;
}

/** The monthly cost of `count` volumes of `gb`, at least the smallest size the cloud sells. */
function volumeCost(gb: number, minGb: number, count: number, gbMonthUsd: number): { cost: number; size: number } {
	const size = Math.max(gb, minGb);
	return { cost: size * count * gbMonthUsd, size };
}

/** The NAT gateway line of a network on `provider`; null when its template creates no gateway. */
export function natCostItem(
	provider: CloudProviderSlug,
	network: { singleNatGateway: boolean; nodeDesiredSize: number },
	prices: RegionPrices | null,
): CostItem | null {
	const rate = CATALOG.service_rates[provider].nat;
	const label = "NAT Gateway";
	if (rate.model === "none") return null;
	if (rate.model === "not_estimated") return notEstimated(label, rate.label);
	if (rate.count === "single_only" && !network.singleNatGateway) return null;
	const perZone = rate.count === "per_zone" && !network.singleNatGateway;
	const gatewayHourly = livePrices(provider, prices)?.natGateway ?? rate.hourly_usd;
	const nodeHourly = Math.min(
		rate.node_hourly_usd * network.nodeDesiredSize,
		rate.node_fee_max_hourly_usd ?? Number.POSITIVE_INFINITY,
	);
	return {
		label,
		cost: (gatewayHourly + nodeHourly + rate.address_hourly_usd) * (perZone ? 3 : 1) * HOURS_PER_MONTH,
		detail: perZone ? "per-AZ" : "single",
	};
}

/** The line of one database on `provider`. */
export function databaseCostItem(
	provider: CloudProviderSlug,
	db: DatabaseRow,
	prices: RegionPrices | null,
): CostItem {
	const rate = CATALOG.service_rates[provider].database;
	const label = `DB: ${db.name || "unnamed"}`;
	switch (rate.model) {
		case "not_estimated":
			return notEstimated(label, rate.label);
		case "capacity": {
			if (db.instance_class && db.instance_class !== rate.instance_class) return notEstimated(label, db.instance_class);
			const min = db.min_capacity ?? 0.5;
			return {
				label,
				cost: min * (livePrices(provider, prices)?.auroraACU ?? rate.hourly_usd) * HOURS_PER_MONTH,
				detail: `${min}-${db.max_capacity ?? 4} ACU`,
			};
		}
		case "instance": {
			const sku = db.instance_class || rate.default_sku;
			const hourly = rate.skus.find((s) => s.sku === sku)?.hourly_usd;
			if (hourly === undefined) return notEstimated(label, sku);
			return {
				label,
				cost: rate.nodes * (hourly * HOURS_PER_MONTH + rate.storage_gb * rate.storage_gb_month_usd),
				detail: `${counted(rate.nodes, sku)} · ${rate.storage_gb} GB`,
			};
		}
		case "volume": {
			const instances = db.replicas ?? 1;
			const { cost, size } = volumeCost(db.storage_gb ?? rate.default_gb, rate.min_gb, instances, rate.gb_month_usd);
			return { label, cost, detail: `${counted(instances, `${size} GB volume`)} · runs in the cluster` };
		}
	}
}

/** The line of one cache on `provider`. */
export function cacheCostItem(
	provider: CloudProviderSlug,
	cache: CacheRow,
	prices: RegionPrices | null,
): CostItem {
	const rate = CATALOG.service_rates[provider].cache;
	const label = `Cache: ${cache.name || "unnamed"}`;
	if (rate.model === "not_estimated") return notEstimated(label, rate.label);
	if (cache.engine && rate.engines && !rate.engines.includes(cache.engine)) return notEstimated(label, cache.engine);
	const nodes = cache.num_cache_nodes ?? 1;
	switch (rate.model) {
		case "instance": {
			const sized = cache.memory_gb ? nearestCacheTier(provider, cache.memory_gb)?.value : undefined;
			const sku = sized || cache.node_type || rate.default_sku;
			const hourly =
				livePrices(provider, prices)?.cache[sku] ?? rate.skus.find((s) => s.sku === sku)?.hourly_usd;
			if (hourly === undefined) return notEstimated(label, sku);
			if (rate.single_node_only && cache.multi_az) return notEstimated(label, `${sku}, high availability`);
			return {
				label,
				cost: hourly * rate.nodes * HOURS_PER_MONTH,
				detail: counted(rate.nodes, sku.replace("cache.", "")),
			};
		}
		case "memory": {
			const gb = Math.max(1, Math.round(cache.memory_gb || rate.default_gb));
			const replicated = nodes > 1 || cache.multi_az === true;
			const tier = rate.tiers.find((t) => t.max_gb === null || gb <= t.max_gb);
			if (!tier) return notEstimated(label, `${gb} GB`);
			return {
				label,
				cost: gb * (replicated ? tier.ha_hourly_usd : tier.hourly_usd) * HOURS_PER_MONTH,
				detail: `${gb} GB ${replicated ? "Standard" : "Basic"}`,
			};
		}
		case "volume": {
			const { cost, size } = volumeCost(
				cache.storage_gb ?? cache.memory_gb ?? rate.default_gb,
				rate.min_gb,
				nodes,
				rate.gb_month_usd,
			);
			return { label, cost, detail: `${counted(nodes, `${size} GB volume`)} · runs in the cluster` };
		}
	}
}

/** The parts of a service that decide whether it answers on the internet. */
export interface ServiceExposureRow {
	type?: string | null;
	ports?: readonly unknown[] | null;
	/** Absent or null means "not stated", which is public exactly when the environment has a domain. */
	public?: boolean | null;
}

/**
 * How many services get an Ingress, by the renderer's rule (#10685): a long-running workload
 * (deployment or statefulset) with a port, public when it says so and, when it says nothing, public
 * exactly when the environment has a domain. Without a domain no service gets one.
 */
export function countPublicServices(
	services: readonly ServiceExposureRow[],
	domainName: string | null | undefined,
): number {
	if (!domainName?.trim()) return 0;
	return services.filter((s) => {
		const longRunning = !s.type || s.type === "deployment" || s.type === "statefulset";
		return longRunning && (s.ports?.length ?? 0) > 0 && (s.public ?? true);
	}).length;
}

/** The monthly cost of a load-balancer rate: its hourly fee (capped where the cloud caps it), units and addresses. */
function loadBalancerMonthly(rate: LoadBalancerRate): number {
	const fee = Math.min(rate.hourly_usd * HOURS_PER_MONTH, rate.monthly_cap_usd ?? Number.POSITIVE_INFINITY);
	const units = (rate.capacity_units ?? 0) * (rate.capacity_unit_hourly_usd ?? 0);
	const addresses = (rate.addresses ?? 0) * (rate.address_hourly_usd ?? 0);
	return fee + (units + addresses) * HOURS_PER_MONTH;
}

/**
 * The line of the one load balancer that carries every public service of an environment on
 * `provider` (#10685): AWS's shared Application Load Balancer, the platform Traefik's LoadBalancer
 * Service on Azure and Hetzner. Null when no service is public, and when an Application Gateway
 * already carries them (Azure with the WAF switch, priced by {@link applicationGatewayCostItem}).
 */
export function loadBalancerCostItem(
	provider: CloudProviderSlug,
	publicServices: number,
	gatewayCarriesIngress: boolean,
): CostItem | null {
	if (publicServices < 1 || gatewayCarriesIngress) return null;
	const rate = CATALOG.service_rates[provider].load_balancer;
	const label = "Load balancer";
	if (rate.model === "none") return null;
	if (rate.model === "not_estimated") return notEstimated(label, rate.label);
	const carried = `${publicServices} public service${publicServices > 1 ? "s" : ""}`;
	return { label, cost: loadBalancerMonthly(rate), detail: `${rate.label} · ${carried}` };
}

/**
 * The line of an Application Gateway on `provider`, which its template creates with the WAF switch
 * and bills for as long as it exists, whether or not a service is public. Null where the template
 * creates none.
 */
export function applicationGatewayCostItem(provider: CloudProviderSlug, wafEnabled: boolean): CostItem | null {
	if (!wafEnabled) return null;
	const rate = CATALOG.service_rates[provider].application_gateway;
	const label = "Application Gateway";
	if (rate.model === "none") return null;
	if (rate.model === "not_estimated") return notEstimated(label, rate.label);
	return { label, cost: loadBalancerMonthly(rate), detail: `${rate.label} · includes the WAF` };
}
