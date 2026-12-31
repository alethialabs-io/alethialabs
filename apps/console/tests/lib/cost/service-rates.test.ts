// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The NAT, database and cache lines are priced from the rate of their own cloud. AWS's Aurora,
// ElastiCache and NAT rates once priced all three on every cloud. The first block proves the
// isolation: it changes one cloud's rates and requires every OTHER cloud's lines to stay the same,
// and that cloud's lines to move. The second writes the default figures out, so a changed rate has
// to change this file too.

import { afterEach, describe, expect, it } from "vitest";
import { CATALOG, type CloudProviderSlug, type ServiceRates } from "@/lib/cloud-providers/generated/catalog";
import { CLOUD_PROVIDER_SLUGS } from "@/lib/cloud-providers/provider-slug";
import type { CostItem } from "@/lib/cost/compute-cost-items";
import { HOURS_PER_MONTH, cacheCostItem, databaseCostItem, natCostItem } from "@/lib/cost/service-rates";
import type { RegionPrices } from "@/lib/pricing/region-prices";

const NETWORK = { singleNatGateway: true, nodeDesiredSize: 2 };

/** The three lines of a default network, database and cache on `provider`. */
function lines(provider: CloudProviderSlug, prices: RegionPrices | null = null): Array<CostItem | null> {
	return [
		natCostItem(provider, NETWORK, prices),
		databaseCostItem(provider, { name: "main" }, prices),
		cacheCostItem(provider, { name: "main" }, prices),
	];
}

/** `rates` with every number in it multiplied by ten. */
function tenfold(rates: ServiceRates): ServiceRates {
	return JSON.parse(JSON.stringify(rates), (_key, value: unknown) => (typeof value === "number" ? value * 10 : value));
}

describe("a cloud's NAT, database and cache lines come from its own rates", () => {
	const original = { ...CATALOG.service_rates };
	afterEach(() => {
		Object.assign(CATALOG.service_rates, original);
	});

	it.each(CLOUD_PROVIDER_SLUGS)("changing %s's rates moves its lines and no other cloud's", (changed) => {
		const before = new Map(CLOUD_PROVIDER_SLUGS.map((p) => [p, lines(p)]));
		CATALOG.service_rates[changed] = tenfold(original[changed]);
		for (const provider of CLOUD_PROVIDER_SLUGS) {
			const was = before.get(provider) ?? [];
			lines(provider).forEach((line, i) => {
				const old = was[i];
				if (provider !== changed || typeof old?.cost !== "number") expect(line).toEqual(old);
				else expect(line?.cost, `${provider} ${old.label}`).toBeGreaterThan(old.cost);
			});
		}
	});

	it("a rate the catalog lacks is a line without a cost, not a zero", () => {
		const { gcp } = original;
		if (gcp.cache.model !== "memory") throw new Error("Memorystore is priced by size");
		CATALOG.service_rates.gcp = {
			...gcp,
			nat: { model: "not_estimated", label: "Cloud NAT", source: gcp.nat.source, as_of: gcp.nat.as_of },
			cache: { ...gcp.cache, tiers: gcp.cache.tiers.slice(0, 1) },
		};
		expect(natCostItem("gcp", NETWORK, null)).toEqual({
			label: "NAT Gateway",
			cost: null,
			detail: "Cloud NAT · not estimated",
		});
		expect(cacheCostItem("gcp", { memory_gb: 50 }, null).cost).toBeNull();
	});

	it("AWS's live price table moves AWS's lines only", () => {
		const live: RegionPrices = {
			eksControlPlane: 9,
			natGateway: 9,
			auroraACU: 9,
			wafWebACL: 9,
			ec2: {},
			cache: { "cache.t3.medium": 9, "db-f1-micro": 9, Balanced_B1: 9 },
			region: "eu-west-1",
			fetchedAt: "2026-12-30T00:00:00Z",
		};
		for (const provider of CLOUD_PROVIDER_SLUGS) {
			if (provider === "aws") expect(lines(provider, live)).not.toEqual(lines(provider));
			else expect(lines(provider, live)).toEqual(lines(provider));
		}
	});
});

describe("what each template deploys by default, at its own rate", () => {
	it.each([
		["aws", 38.69, 51.1, 105.12],
		["gcp", 5.69, 9.37, 37.23],
		["azure", 36.5, 18.91, 27.74],
		["hetzner", null, 0.57, 0.57],
		["alibaba", 35.77, null, null],
	] as const)("%s", (provider, nat, database, cache) => {
		const cost = (i: CostItem | null) => (i === null || i.cost === null ? null : Math.round(i.cost * 100) / 100);
		expect(lines(provider).map(cost)).toEqual([nat, database, cache]);
	});

	it("Hetzner has no NAT line, and Alibaba's unread prices are lines that say so", () => {
		expect(natCostItem("hetzner", NETWORK, null)).toBeNull();
		expect(databaseCostItem("alibaba", { name: "main" }, null)).toEqual({
			label: "DB: main",
			cost: null,
			detail: "ApsaraDB RDS for PostgreSQL · not estimated",
		});
	});
});

describe("sizing the templates honour", () => {
	it("gives no figure for a SKU, engine or topology without a rate", () => {
		expect(databaseCostItem("aws", { instance_class: "db.r6g.large" }, null).cost).toBeNull();
		expect(databaseCostItem("azure", { instance_class: "GP_Standard_D2s_v3" }, null).cost).toBeNull();
		expect(cacheCostItem("aws", { engine: "valkey" }, null).cost).toBeNull();
		expect(cacheCostItem("gcp", { engine: "valkey" }, null).cost).toBeNull();
		expect(cacheCostItem("aws", { node_type: "cache.m7g.large" }, null).cost).toBeNull();
		expect(cacheCostItem("azure", { multi_az: true }, null).cost).toBeNull();
	});

	it("bills Hetzner volumes per instance, at Hetzner's 10 GB minimum", () => {
		expect(databaseCostItem("hetzner", { storage_gb: 50, replicas: 3 }, null).cost).toBeCloseTo(50 * 3 * 0.0572, 5);
		expect(cacheCostItem("hetzner", { engine: "valkey", storage_gb: 1, num_cache_nodes: 2 }, null).cost).toBeCloseTo(
			10 * 2 * 0.0572,
			5,
		);
	});

	it("prices Memorystore by size, and at the Standard rate once it has a replica", () => {
		expect(cacheCostItem("gcp", { memory_gb: 5 }, null).cost).toBeCloseTo(5 * 0.032 * HOURS_PER_MONTH, 5);
		expect(cacheCostItem("gcp", { num_cache_nodes: 2 }, null).cost).toBeCloseTo(0.086 * HOURS_PER_MONTH, 5);
	});

	it("follows each template's NAT count", () => {
		const perZone = { ...NETWORK, singleNatGateway: false };
		expect(natCostItem("aws", perZone, null)?.cost).toBeCloseTo(3 * 0.053 * HOURS_PER_MONTH, 5);
		expect(natCostItem("gcp", perZone, null)).toEqual(natCostItem("gcp", NETWORK, null));
		expect(natCostItem("azure", perZone, null)).toBeNull();
		expect(natCostItem("alibaba", perZone, null)).toBeNull();
	});

	it("caps Cloud NAT's per-node fee", () => {
		expect(natCostItem("gcp", { singleNatGateway: true, nodeDesiredSize: 500 }, null)?.cost).toBeCloseTo(
			0.049 * HOURS_PER_MONTH,
			5,
		);
	});
});
