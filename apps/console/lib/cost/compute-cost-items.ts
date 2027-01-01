// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import {
	CATALOG,
	INSTANCE_TYPES,
	type CloudProviderSlug,
	type ControlPlanePricing,
	type ControlPlaneTier,
} from "@/lib/cloud-providers/generated/catalog";
import { describeNodeShape, resolveInstanceTypes } from "@/lib/cloud-providers/node-sizing";
import type { NodeCapacityType } from "@/lib/db/schema/enums";
import type { RegionPrices } from "@/lib/pricing/region-prices";
import type { NodeSize } from "@/types/jsonb.types";
import {
	type CacheRow,
	type DatabaseRow,
	HOURS_PER_MONTH,
	applicationGatewayCostItem,
	cacheCostItem,
	databaseCostItem,
	loadBalancerCostItem,
	natCostItem,
} from "./service-rates";
import { TEMPLATE_DEFAULT_NODE } from "./template-default-node";

const FALLBACK_EC2: Record<string, number> = {
	"t3.medium": 0.0456, "t3.large": 0.0912, "t3.xlarge": 0.1824,
	"m5a.large": 0.096, "m5a.xlarge": 0.192, "m5a.2xlarge": 0.384, "m5a.4xlarge": 0.768,
	"c5.large": 0.096, "c5.xlarge": 0.192, "r5.large": 0.141, "r5.xlarge": 0.282,
	"g4dn.xlarge": 0.526, "p3.2xlarge": 3.06,
};

/** USD/hour from a catalog cost hint (`~$98/mo`, hetzner's `~€8/mo` taken at par); null without one. */
function catalogHourly(provider: CloudProviderSlug, sku: string): number | null {
	const hint = INSTANCE_TYPES[provider].find((i) => i.value === sku)?.cost;
	const monthly = hint?.match(/(\d+(?:\.\d+)?)/)?.[1];
	return monthly ? Number(monthly) / HOURS_PER_MONTH : null;
}

/**
 * The hourly rate of one machine type on `provider`: the live (AWS) price table first, then the
 * AWS fallback table, then the catalog's own cost hint for that cloud's SKU. The last resort is the
 * estimate's historical flat rate, reached only by an SKU that no table and no catalog entry knows.
 */
function nodeHourly(
	sku: string,
	provider: CloudProviderSlug,
	prices: RegionPrices | null,
): number {
	return prices?.ec2[sku] ?? FALLBACK_EC2[sku] ?? catalogHourly(provider, sku) ?? 0.0456;
}

/**
 * The control-plane tier to price: the named tier when `pricing` lists it, otherwise the tier the
 * provisioning template deploys (`default_tier`). Throws on an entry whose default tier is missing,
 * which gen-catalog.mjs and the Go catalog tests both refuse before it can ship.
 */
export function pickControlPlaneTier(
	pricing: ControlPlanePricing,
	tier?: string | null,
): ControlPlaneTier {
	const pick = (name: string) => pricing.tiers.find((t) => t.tier === name);
	const chosen = (tier ? pick(tier) : undefined) ?? pick(pricing.default_tier);
	if (!chosen) throw new Error(`control-plane default tier ${pricing.default_tier} is not one of its tiers`);
	return chosen;
}

export interface CostItem {
	label: string;
	/** USD per month; null when the provider's price is not known, which is never counted as zero. */
	cost: number | null;
	/** What was priced, or why it was not. */
	detail?: string;
}

/** An estimate: its lines, and the total of the lines that have a price. */
export interface CostEstimate {
	items: CostItem[];
	total: number;
	/** False when a line has no price, so `total` leaves something out and must not be ranked. */
	complete: boolean;
}

/** The slice of project config the estimate needs. */
export interface CostInput {
	/** The cluster's pinned machine types (`instance_types`). A non-empty list wins over `nodeSize`. */
	instanceTypes: string[];
	/**
	 * The cluster's portable size (`node_size`). With no pinned type it is priced at the SKU it
	 * resolves to on `meta.provider` — the same resolution the cluster card shows (#5291).
	 */
	nodeSize?: NodeSize | null;
	/** The node pool's purchase option. The price table is on-demand only, so Spot is noted, not priced. */
	capacityType?: NodeCapacityType | null;
	/**
	 * The control-plane tier (catalog `control_plane.<cloud>.tiers[].tier`). Unset or unknown, the
	 * cluster is priced at the tier its cloud's template deploys.
	 */
	controlPlaneTier?: string | null;
	/**
	 * How many control-plane nodes a self-hosted control plane runs (Hetzner: 1, or 3 behind an API
	 * load balancer, #10725) — the design's `control_plane_nodes`, else `defaultControlPlaneNodes`
	 * for the environment's stage. Unset, the catalog's single-node count is priced. Ignored on a
	 * cloud that runs its own control plane.
	 */
	controlPlaneNodes?: number | null;
	nodeDesiredSize: number;
	singleNatGateway: boolean;
	databases: DatabaseRow[];
	caches: CacheRow[];
	cloudfrontWaf: boolean;
	applicationWaf: boolean;
	nosqlCount: number;
	secretsCount: number;
	/**
	 * How many services answer on the internet (countPublicServices, in service-rates.ts). One or more buys the
	 * one load balancer that carries them all (#10685); 0 buys none.
	 */
	publicServices: number;
}

/** Provider-specific labels, plus the cloud — which decides what an EMPTY instance list buys. */
export interface CostMeta {
	clusterService: string;
	secretsService: string;
	/** The cluster's cloud. An empty `instanceTypes` is priced at THIS cloud's template default. */
	provider: CloudProviderSlug;
	/** The project's cloud, which holds the network, databases and caches. Unset: the cluster's. */
	projectProvider?: CloudProviderSlug;
}

/**
 * The number of servers a self-hosted control plane is priced at: the design's count when the
 * cloud runs a self-hosted control plane at all (catalog count above 0), else the catalog's.
 */
export function selfHostedControlPlaneServers(catalogServers: number, controlPlaneNodes?: number | null): number {
	if (catalogServers <= 0) return catalogServers;
	return controlPlaneNodes != null && controlPlaneNodes > 0 ? controlPlaneNodes : catalogServers;
}

/**
 * Pure monthly-cost estimate, extracted verbatim from CostSidebar so the form and
 * the canvas cost panel share one implementation. `prices` is AWS's live price table and is read
 * for AWS lines only; null, or on another cloud, a line uses that cloud's own catalog rate. A NAT
 * gateway, database or cache with no known rate is a line with a null cost, never another cloud's.
 */
export function computeCostItems(
	input: CostInput,
	prices: RegionPrices | null,
	meta: CostMeta,
): CostEstimate {
	const p = prices;
	const projectProvider = meta.projectProvider ?? meta.provider;
	const result: CostItem[] = [];

	const { nodeDesiredSize } = input;
	// The machine the deploy buys, resolved exactly as the cluster card resolves it (#5291): a pinned
	// type wins, otherwise node_size's nearest catalog SKU on this cloud. Both go through
	// node-sizing.ts, so the estimate and the card cannot name different machines.
	const sizing = { instance_types: input.instanceTypes, node_size: input.nodeSize ?? null };
	const machines = resolveInstanceTypes(meta.provider, sizing);
	// No machine at all means the template's own default, not a cheap guess (#5251). Since #5266 that
	// default equals the catalog's (on AWS a t3.large), so this prices the node that is bought.
	const templateDefault = TEMPLATE_DEFAULT_NODE[meta.provider];
	const defaultHr =
		p?.ec2[templateDefault.instanceType] ??
		FALLBACK_EC2[templateDefault.instanceType] ??
		templateDefault.fallbackHourly;
	const avgHr =
		machines.length > 0
			? machines.reduce((sum, t) => sum + nodeHourly(t, meta.provider, p), 0) /
				machines.length
			: defaultHr;
	const shapeLabel =
		machines.length > 0
			? `${nodeDesiredSize}x ${describeNodeShape(meta.provider, sizing)}${machines.length > 1 ? ` +${machines.length - 1}` : ""}`
			: `${nodeDesiredSize}x ${templateDefault.instanceType} (template default)`;
	// The price table carries on-demand rates only; a Spot pool is said to be priced on-demand
	// rather than given a discount nothing measured.
	const nodeLabel =
		input.capacityType === "spot" ? `${shapeLabel} · Spot, estimated at on-demand rates` : shapeLabel;
	result.push({
		label: `${meta.clusterService} Nodes`,
		cost: avgHr * nodeDesiredSize * HOURS_PER_MONTH,
		detail: nodeLabel,
	});

	// The control plane, from the catalog's entry for the cluster's cloud and tier (#5371). A tier
	// with no fee gets NO line, not a zero one; a note such as GKE's free-tier credit is shown on
	// the line and never deducted from it.
	const cpPricing = CATALOG.control_plane[meta.provider];
	const tier = pickControlPlaneTier(cpPricing, input.controlPlaneTier);
	const controlPlane: CostItem[] = [];
	if (tier.hourly_usd !== null) {
		// AWS's standard rate is also in the live price table, which is read for the region.
		const hourly =
			meta.provider === "aws" && tier.tier === "standard"
				? (p?.eksControlPlane ?? tier.hourly_usd)
				: tier.hourly_usd;
		controlPlane.push({
			label: `${meta.clusterService} Control Plane`,
			cost: hourly * HOURS_PER_MONTH,
			detail: tier.note ? `${tier.label} · ${tier.note}` : tier.label,
		});
	}
	// A self-hosted control plane (Hetzner/Talos) has no fee but runs on ordinary servers that the
	// node line does not count: the template orders them beside the workers, of the worker type.
	// Three nodes also put a load balancer in front of the Kubernetes API (api_lb.tf), its own line.
	const servers = selfHostedControlPlaneServers(cpPricing.self_hosted_servers, input.controlPlaneNodes);
	if (servers > 0) {
		const machine = machines[0];
		const hourly = machine ? nodeHourly(machine, meta.provider, p) : defaultHr;
		controlPlane.push({
			label: `${meta.clusterService} Control Plane`,
			cost: hourly * servers * HOURS_PER_MONTH,
			detail: `${servers}x ${machine ?? templateDefault.instanceType} · ${tier.label}, no managed fee`,
		});
		const lb = cpPricing.api_load_balancer;
		if (servers > 1 && lb) {
			controlPlane.push({
				label: `${meta.clusterService} API Load Balancer`,
				cost: lb.monthly_usd,
				detail: lb.note ? `${lb.label} · ${lb.note}` : lb.label,
			});
		} else if (servers > 1) {
			controlPlane.push({
				label: `${meta.clusterService} API Load Balancer`,
				cost: null,
				detail: "No price is recorded for this cloud's API load balancer.",
			});
		}
	}
	result.unshift(...controlPlane);

	const nat = natCostItem(projectProvider, input, p);
	if (nat) result.push(nat);
	for (const db of input.databases) result.push(databaseCostItem(projectProvider, db, p));
	for (const cache of input.caches) result.push(cacheCostItem(projectProvider, cache, p));

	// Azure's WAF switch creates an Application Gateway (WAF_v2), billed while it exists. Its SKU is
	// the WAF's price there, so no separate web-ACL line is added on top of it. When the cluster is
	// on the same cloud, AGIC puts every public service on that gateway and no other balancer exists.
	const gateway = applicationGatewayCostItem(projectProvider, input.applicationWaf);
	if (gateway) result.push(gateway);
	const gatewayCarriesIngress = gateway !== null && meta.provider === projectProvider;
	const balancer = loadBalancerCostItem(meta.provider, input.publicServices, gatewayCarriesIngress);
	if (balancer) result.push(balancer);

	if (input.cloudfrontWaf)
		result.push({ label: "CDN WAF", cost: p?.wafWebACL ?? 5.0 });
	if (input.applicationWaf && !gateway)
		result.push({ label: "Application WAF", cost: p?.wafWebACL ?? 5.0 });

	if (input.nosqlCount > 0) {
		result.push({
			label: "NoSQL",
			cost: 0,
			detail: `${input.nosqlCount} table${input.nosqlCount > 1 ? "s" : ""} (on-demand)`,
		});
	}

	if (input.secretsCount > 0) {
		result.push({
			label: meta.secretsService,
			cost: input.secretsCount * 0.4,
			detail: `${input.secretsCount} secret${input.secretsCount > 1 ? "s" : ""}`,
		});
	}

	const total = result.reduce((sum, item) => sum + (item.cost ?? 0), 0);
	return { items: result, total, complete: result.every((item) => item.cost !== null) };
}
