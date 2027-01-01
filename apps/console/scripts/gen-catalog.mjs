// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Generates the typed TS mirror of the cloud catalog from the single source of truth
 * (`packages/core/catalog/catalog.json`). The same JSON is embedded by the Go resolver,
 * so the UI and the provisioner never drift. Run via `pnpm -C apps/console run gen:catalog`;
 * CI re-runs it and fails on drift.
 *
 * It writes two files: the console mirror (`lib/cloud-providers/generated/catalog.ts`) and the
 * data half of `@repo/cloud-catalog` (`packages/cloud-catalog/src/generated.ts`), which carries
 * only which clouds exist and which of them are offered, so apps that must not import the console
 * can read it.
 */
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "../../..");
const srcPath = resolve(repoRoot, "packages/core/catalog/catalog.json");
const outPath = resolve(here, "../lib/cloud-providers/generated/catalog.ts");
const cloudCatalogOutPath = resolve(repoRoot, "packages/cloud-catalog/src/generated.ts");

const raw = readFileSync(srcPath, "utf8");
// Parse to validate it's well-formed before we emit; re-stringify for stable formatting.
const data = JSON.parse(raw);

// Emit a JS value as a TS literal, indented one level so it aligns under `export const ...`.
const emit = (v) => JSON.stringify(v, null, "\t").replace(/\n/g, "\n\t");

// The legacy snake_case `CATALOG` mirror carries ONLY the original core sections — the `live`
// block (Catalog #2, #1126) is emitted separately as its own typed consts below, so keep it out
// of the `Catalog`-typed object.
//
// `availability` is likewise kept out of the two provider consts this file has always emitted
// (`CATALOG.providers`, `PROVIDERS`): it is emitted once, as `CLOUD_AVAILABILITY`, so those consts
// and their interfaces are unchanged by the field's arrival.
/** Returns a provider entry without its `availability` field. */
const withoutAvailability = ({ availability: _availability, ...rest }) => rest;
const { live: _live, ...catalogRest } = data;
const catalogCore = { ...catalogRest, providers: data.providers.map(withoutAvailability) };
const json = emit(catalogCore);

// The `live` block (Catalog #2, #1126): the full 7-provider / native-region / cross-provider /
// WAF-CERT-NOSQL-NETWORK-MESSAGING data, extracted VERBATIM from the hand-maintained constants so
// the generated baseline is a byte-exact SUPERSET the #969 barrel-shim can re-export unchanged.
const live = data.live;
if (!live) throw new Error("catalog.json is missing the `live` block (#1126)");

// Fail-fast shape guard: the `live` block must carry every Catalog #2 section, and every
// provisioning-keyed map must cover the same slug set (so the emitted `Record<CloudProviderSlug, …>`
// consts are total). A malformed catalog.json reds here with a clear message instead of emitting a
// broken catalog.ts (type errors then surface far downstream). check-types is the deeper guard.
const REQUIRED_LIVE_KEYS = [
	"providers", "regionLabels", "defaultRegion", "regionMap", "instanceTypes",
	"k8sVersions", "autoscaler", "defaultInstanceType", "defaultK8sVersion", "instanceTypeMap",
	"dbEngines", "dbCapacity", "engineMap", "cacheNodeTypes", "cacheEngines", "defaultCacheNode",
	"cacheNodeMap", "wafOptions", "certOptions", "nosql", "network", "messaging",
];
for (const k of REQUIRED_LIVE_KEYS) {
	if (!(k in live)) throw new Error(`catalog.json live block is missing '${k}' (#1126)`);
}

// Cloud availability. `availability` on a provider entry decides whether the product offers that
// cloud; every offer list derives from it. Four refusals, so a typo cannot hide a cloud, or all of
// them, without a red run:
//   - an entry with no `availability`, or a value other than the two below;
//   - a `live.providers` key that differs from its entry's slug;
//   - a `providers[]` cloud that `live.providers` does not list, or lists with a different value;
//   - a catalog in which no cloud is available.
// The Go side checks the same in TestAvailabilityIsDeclaredForEveryCloud; each reader fails on its own.
const AVAILABILITY_VALUES = ["available", "hidden"];
/** Throws unless `value` is one of the two availability values. */
const assertAvailability = (where, value) => {
	if (!AVAILABILITY_VALUES.includes(value)) {
		throw new Error(
			`catalog.json ${where} has availability ${JSON.stringify(value)} — it must be one of ${JSON.stringify(AVAILABILITY_VALUES)}`,
		);
	}
};
for (const [key, meta] of Object.entries(live.providers)) {
	if (meta.slug !== key) {
		throw new Error(`catalog.json live.providers.${key} carries slug ${JSON.stringify(meta.slug)}`);
	}
	assertAvailability(`live.providers.${key}`, meta.availability);
}
for (const p of data.providers) {
	assertAvailability(`providers[] entry '${p.slug}'`, p.availability);
	const liveMeta = live.providers[p.slug];
	if (!liveMeta) {
		throw new Error(`catalog.json providers[] lists '${p.slug}' but live.providers does not`);
	}
	if (liveMeta.availability !== p.availability) {
		throw new Error(
			`catalog.json availability drift for '${p.slug}': providers[] says ${JSON.stringify(p.availability)}, live.providers says ${JSON.stringify(liveMeta.availability)}`,
		);
	}
}
// Every connectable cloud, in the order catalog.json lists them. Go decodes the same block in the
// same order (catalog.ConnectableProviders), so both languages list clouds identically.
const allClouds = Object.keys(live.providers);
const availableClouds = allClouds.filter((s) => live.providers[s].availability === "available");
const hiddenClouds = allClouds.filter((s) => live.providers[s].availability === "hidden");
if (availableClouds.length === 0) {
	throw new Error("catalog.json marks no cloud as available — at least one must be");
}
const provisionableSlugs = new Set(data.providers.map((p) => p.slug));
const provisionableClouds = availableClouds.filter((s) => provisionableSlugs.has(s));
const cloudAvailability = Object.fromEntries(allClouds.map((s) => [s, live.providers[s].availability]));
const cloudLabels = Object.fromEntries(allClouds.map((s) => [s, live.providers[s].shortName]));
const liveProviders = Object.fromEntries(
	Object.entries(live.providers).map(([slug, meta]) => [slug, withoutAvailability(meta)]),
);

const provisioningSlugs = Object.keys(live.instanceTypes).sort();
for (const k of ["regionLabels", "defaultRegion", "regionMap", "k8sVersions", "autoscaler",
	"defaultInstanceType", "defaultK8sVersion", "instanceTypeMap", "dbEngines", "dbCapacity",
	"engineMap", "cacheNodeTypes", "cacheEngines", "defaultCacheNode", "cacheNodeMap", "wafOptions",
	"certOptions", "nosql", "network", "messaging"]) {
	const got = Object.keys(live[k]).sort();
	if (got.join(",") !== provisioningSlugs.join(",")) {
		throw new Error(
			`catalog.json live.${k} slug set [${got}] != provisioning set [${provisioningSlugs}] (#1126)`,
		);
	}
}

// The offline engine-version baseline (#1373). These strings are what the picker falls back to when
// an account's capabilities haven't synced, AND what flows into the provider's tofu `engine_version`
// variable — so a malformed list is a bad apply, not a cosmetic UI bug. The same invariants are
// checked in Go (`TestDBEngineVersions`): the two consumers read this JSON by different paths, and
// each must fail on its own rather than relying on the other having run.
const assertVersions = (where, engine, versions, defaultVersion) => {
	if (!Array.isArray(versions) || versions.length === 0) {
		throw new Error(`catalog.json ${where} '${engine}' has no versions[] (#1373)`);
	}
	if (!versions.includes(defaultVersion)) {
		throw new Error(
			`catalog.json ${where} '${engine}' default version '${defaultVersion}' is not in versions ${JSON.stringify(versions)} (#1373)`,
		);
	}
	if (new Set(versions).size !== versions.length) {
		throw new Error(`catalog.json ${where} '${engine}' repeats a version (#1373)`);
	}
};
for (const [provider, dp] of Object.entries(catalogCore.database)) {
	const liveEngines = live.dbEngines[provider];
	if (!liveEngines || liveEngines.length !== dp.engines.length) {
		throw new Error(
			`catalog.json live.dbEngines.${provider} does not mirror database.${provider}.engines (#1373)`,
		);
	}
	dp.engines.forEach((e, i) => {
		assertVersions(`database.${provider}`, e.value, e.versions, e.default_version);
		assertVersions(
			`live.dbEngines.${provider}`,
			liveEngines[i].value,
			liveEngines[i].versions,
			liveEngines[i].defaultVersion,
		);
		// The two surfaces are separate JSON (snake `database`, camel `live.dbEngines`) describing the
		// SAME engine — the canvas picker reads one, the Go resolver the other. They already disagree
		// on Alibaba's engine `value`; the version axis must not be allowed to fork the same way.
		if (JSON.stringify(e.versions) !== JSON.stringify(liveEngines[i].versions)) {
			throw new Error(
				`catalog.json versions drift for ${provider}/${e.value}: database ${JSON.stringify(e.versions)} vs live ${JSON.stringify(liveEngines[i].versions)} (#1373)`,
			);
		}
	});
}

// Cache engines get the same dual-surface mirror check as DB engines. They are a NEW axis (#1420):
// "which cache engines does this cloud offer" used to live hardcoded in the canvas floor and again in
// the cross-cloud converter, so the two could disagree and nothing noticed. Now it is catalog data,
// which means it can fork between the snake and camel surfaces the same way — so it is checked.
for (const [provider, cp] of Object.entries(catalogCore.cache)) {
	const liveEngines = live.cacheEngines[provider];
	const snake = (cp.engines ?? []).map((e) => e.value);
	const camel = (liveEngines ?? []).map((e) => e.value);
	if (snake.length === 0) {
		throw new Error(`catalog.json cache.${provider}.engines is empty — every cloud offers at least one (#1420)`);
	}
	if (JSON.stringify(snake) !== JSON.stringify(camel)) {
		throw new Error(
			`catalog.json cache engines drift for ${provider}: cache ${JSON.stringify(snake)} vs live ${JSON.stringify(camel)} (#1420)`,
		);
	}
}

// Cache TIERS, the axis one field over from the engines above — and the one that actually forked
// (#1577). `cache.<p>.tiers` is what the Go resolver picks a sku from (NearestCacheTier), while
// `live.cacheNodeTypes` / `defaultCacheNode` / `cacheNodeMap` are what the canvas stamps, offers and
// converts with. When azure moved to Managed Redis, only the first was updated: the canvas kept
// defaulting every cache to the retired `C1`, which the tofu template's sku validation rejects — so
// an azure cache left at its defaults did not plan at all. Nothing noticed, because nothing checked.
//
// Deliberately a SUBSET check, not the engines' exact-mirror: `live.cacheNodeTypes` is a curated
// ladder carrying a `cost` hint (aws lists 5 of its tiers, alibaba 3 of 4), and that is fine. What
// may never happen is a DIFFERENT value space — a name the resolver and the template have never
// heard of.
const cacheTierValues = Object.fromEntries(
	Object.entries(catalogCore.cache).map(([p, cp]) => [p, new Set((cp.tiers ?? []).map((t) => t.value))]),
);
for (const [provider, tiers] of Object.entries(cacheTierValues)) {
	if (tiers.size === 0) {
		throw new Error(`catalog.json cache.${provider}.tiers is empty — every cloud offers at least one (#1577)`);
	}
	const offered = (live.cacheNodeTypes[provider] ?? []).map((n) => n.value);
	const stray = offered.filter((v) => !tiers.has(v));
	if (stray.length > 0) {
		throw new Error(
			`catalog.json live.cacheNodeTypes.${provider} offers ${JSON.stringify(stray)}, which cache.${provider}.tiers does not — the picker names a sku the resolver and the template never see (#1577)`,
		);
	}
	const fallback = live.defaultCacheNode[provider];
	if (!tiers.has(fallback)) {
		throw new Error(
			`catalog.json live.defaultCacheNode.${provider} = ${JSON.stringify(fallback)} is not a cache.${provider}.tiers value — every cache node the canvas creates would carry an unbuildable sku (#1577)`,
		);
	}
}

// The cross-cloud conversion map is the third surface holding these same sku names, and it fell out
// of date with the other two for exactly as long. Both sides are checked: a key must be a sku of the
// SOURCE cloud, a value a sku of the TARGET cloud.
for (const [source, targets] of Object.entries(live.cacheNodeMap)) {
	for (const [target, mapping] of Object.entries(targets)) {
		const badKeys = Object.keys(mapping).filter((k) => !cacheTierValues[source]?.has(k));
		const badValues = Object.values(mapping).filter((v) => !cacheTierValues[target]?.has(v));
		if (badKeys.length > 0 || badValues.length > 0) {
			throw new Error(
				`catalog.json live.cacheNodeMap.${source}.${target} is stale: unknown ${source} skus ${JSON.stringify(badKeys)}, unknown ${target} skus ${JSON.stringify(badValues)} (#1577)`,
			);
		}
	}
}

// The default node shape is held twice — `compute.<p>.default_instance` (the Go resolver's half,
// which the Go node-fit guards range over) and `live.defaultInstanceType` (what the console stamps
// on every new cluster). Only the second reaches a user, so a default moved in one half alone would
// pass the Go guards while the product kept shipping the old shape (#5251). It must also be a value
// the instance picker OFFERS, or a fresh cluster renders a select with nothing selected.
for (const [provider, cp] of Object.entries(catalogCore.compute)) {
	const live_default = live.defaultInstanceType[provider];
	if (live_default !== cp.default_instance) {
		throw new Error(
			`catalog.json live.defaultInstanceType.${provider} = ${JSON.stringify(live_default)} but compute.${provider}.default_instance = ${JSON.stringify(cp.default_instance)} — the console and the resolver disagree on the default node (#5251)`,
		);
	}
	const offered = (live.instanceTypes[provider] ?? []).map((i) => i.value);
	if (!offered.includes(live_default)) {
		throw new Error(
			`catalog.json live.defaultInstanceType.${provider} = ${JSON.stringify(live_default)} is not offered by live.instanceTypes.${provider} ${JSON.stringify(offered)} (#5251)`,
		);
	}
}

// Control-plane pricing (#5371). The cost estimate reads `control_plane.<cloud>` for every cluster,
// so a provider without an entry would be estimated with no control plane at all. Every catalog
// provider must have one, its default tier must exist, and a fee is either null (no fee: the
// estimate shows NO line) or positive — a zero would render as a billed line costing nothing.
// The Go side checks the same in TestControlPlaneTiersAreSourced; each consumer fails on its own.
for (const p of data.providers) {
	const cp = catalogCore.control_plane?.[p.slug];
	if (!cp) throw new Error(`catalog.json control_plane has no entry for provider '${p.slug}' (#5371)`);
	const tiers = (cp.tiers ?? []).map((t) => t.tier);
	if (!tiers.includes(cp.default_tier)) {
		throw new Error(
			`catalog.json control_plane.${p.slug}.default_tier ${JSON.stringify(cp.default_tier)} is not one of its tiers ${JSON.stringify(tiers)} (#5371)`,
		);
	}
	for (const t of cp.tiers) {
		if (t.hourly_usd !== null && !(typeof t.hourly_usd === "number" && t.hourly_usd > 0)) {
			throw new Error(
				`catalog.json control_plane.${p.slug}.${t.tier}.hourly_usd must be a positive number or null, got ${JSON.stringify(t.hourly_usd)} (#5371)`,
			);
		}
		if (!/^https:\/\//.test(t.source ?? "") || !/^\d{4}-\d{2}-\d{2}$/.test(t.as_of ?? "")) {
			throw new Error(`catalog.json control_plane.${p.slug}.${t.tier} needs an https source and an as_of date (#5371)`);
		}
	}
}

// NAT, database, cache and load-balancer rates. The estimate once priced all three with AWS's rates on every cloud,
// so every catalog provider must have its own entry, and every rate must carry its source and the
// date it was read. A price nobody could read is `not_estimated`, never a zero or a borrowed figure.
// The Go side checks the same in TestServiceRatesAreSourced; each consumer fails on its own.
const RATE_MODELS = {
	nat: ["gateway", "none", "not_estimated"],
	database: ["capacity", "instance", "volume", "not_estimated"],
	cache: ["instance", "memory", "volume", "not_estimated"],
	load_balancer: ["load_balancer", "none", "not_estimated"],
	application_gateway: ["load_balancer", "none", "not_estimated"],
};
/** Throws unless every value is a finite number above zero. */
const assertPositive = (where, values) => {
	for (const v of values) {
		if (typeof v !== "number" || !(v > 0)) {
			throw new Error(`catalog.json ${where} must be a positive number, got ${JSON.stringify(v)}`);
		}
	}
};
for (const p of data.providers) {
	const rates = catalogCore.service_rates?.[p.slug];
	if (!rates) throw new Error(`catalog.json service_rates has no entry for provider '${p.slug}'`);
	if (rates.region !== live.defaultRegion[p.slug]) {
		throw new Error(`catalog.json service_rates.${p.slug}.region ${JSON.stringify(rates.region)} is not the provider's default region`);
	}
	for (const [part, models] of Object.entries(RATE_MODELS)) {
		const where = `service_rates.${p.slug}.${part}`;
		const rate = rates[part];
		if (!rate || !models.includes(rate.model)) {
			throw new Error(`catalog.json ${where}.model must be one of ${JSON.stringify(models)}, got ${JSON.stringify(rate?.model)}`);
		}
		if (!/^https:\/\//.test(rate.source ?? "") || !/^\d{4}-\d{2}-\d{2}$/.test(rate.as_of ?? "")) {
			throw new Error(`catalog.json ${where} needs an https source and an as_of date`);
		}
		if (rate.model === "not_estimated" && !rate.note) throw new Error(`catalog.json ${where} needs a note saying why`);
		if (rate.model === "gateway") assertPositive(where, [rate.hourly_usd + rate.node_hourly_usd, rate.address_hourly_usd]);
		if (rate.model === "capacity") assertPositive(where, [rate.hourly_usd]);
		if (rate.model === "load_balancer") {
			assertPositive(where, [rate.hourly_usd]);
			if (rate.capacity_units) assertPositive(where, [rate.capacity_unit_hourly_usd]);
			if (rate.addresses) assertPositive(where, [rate.address_hourly_usd]);
			if (rate.monthly_cap_usd !== undefined) assertPositive(where, [rate.monthly_cap_usd]);
		}
		if (rate.model === "volume") assertPositive(where, [rate.gb_month_usd, rate.default_gb, rate.min_gb]);
		if (rate.model === "memory") assertPositive(where, rate.tiers.flatMap((t) => [t.hourly_usd, t.ha_hourly_usd]));
		if (rate.model === "instance") {
			assertPositive(where, [rate.nodes, ...rate.skus.map((s) => s.hourly_usd)]);
			if (!rate.skus.some((s) => s.sku === rate.default_sku)) {
				throw new Error(`catalog.json ${where}.default_sku ${JSON.stringify(rate.default_sku)} has no rate`);
			}
		}
	}
}

// The PROVISIONING slug set - the clouds with per-cloud sizing/pricing catalogs - derived from the
// live data's own coverage (the `instanceTypes` keys) so it can't drift from it. Still gated through
// `Extract<CloudProvider, ...>` so an off-enum slug surfaces instead of being invented.
const provisioningSlugUnion = Object.keys(live.instanceTypes)
	.map((s) => JSON.stringify(s))
	.join(" | ");

// Derive the `ProviderSlug` union from the catalog's OWN provider coverage rather than
// hardcoding it, so the type can never drift from the data (the whole point of this SSOT).
// `Extract<CloudProvider, …>` still gates each slug against the generated `cloud_provider`
// enum — a catalog provider that isn't a valid enum member resolves to `never` and drops out,
// surfacing the mismatch instead of inventing an off-enum slug.
const providerSlugUnion = data.providers
	.map((p) => JSON.stringify(p.slug))
	.join(" | ");

const out = `// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// GENERATED by apps/console/scripts/gen-catalog.mjs — DO NOT EDIT.
// Source of truth: packages/core/catalog/catalog.json (also embedded by the Go resolver).
// Run \`pnpm -C apps/console run gen:catalog\` to regenerate.

import type { CloudProvider } from "@/lib/db/schema/enums";
import type { ClusterProviderConfig, DnsProviderConfig } from "@/types/jsonb.types";

// The clouds with a per-cloud pricing/sizing catalog — a curated subset of the generated
// \`cloud_provider\` enum, derived from the catalog's own \`providers[]\` so it can't drift.
export type ProviderSlug = Extract<CloudProvider, ${providerSlugUnion}>;
export type InstanceFamily = "general" | "compute" | "memory" | "gpu";
export type EngineFamily = "postgres" | "mysql";

export interface ProviderMeta {
	slug: string;
	name: string;
	cluster_service: string;
	network_name: string;
	dns_service: string;
	database_service: string;
	cache_service: string;
	nosql_service: string;
	queue_service: string;
	topic_service: string;
	storage_service: string;
	registry_service: string;
	secrets_service: string;
}

export interface Region {
	id: string;
	label: string;
	group: string;
	codes: Record<string, string>;
}

export interface Instance {
	value: string;
	label: string;
	vcpu: number;
	memory_gb: number;
	family: string;
	cost: string;
}

export interface ComputeProvider {
	default_instance: string;
	default_k8s_version: string;
	k8s_versions: string[];
	autoscaler_key: string;
	instances: Instance[];
}

export interface DBEngine {
	family: string;
	value: string;
	label: string;
	default_version: string;
	/** Offline version baseline, newest-first; always contains \`default_version\`. Guidance, not a
	 * gate — an account offering something newer must still be able to pick it (#918). */
	versions: string[];
}

export interface Capacity {
	unit: string;
	min: number;
	max: number;
	step: number;
	default_min: number;
	default_max: number;
}

export interface DatabaseProvider {
	capacity: Capacity;
	engines: DBEngine[];
}

export interface CacheTier {
	value: string;
	label: string;
	memory_gb: number;
	cost: string;
}

export interface CacheEngine {
	value: string;
	label: string;
}

export interface CacheProvider {
	default_tier: string;
	engines: CacheEngine[];
	tiers: CacheTier[];
}

export interface ControlPlaneTier {
	tier: string;
	label: string;
	/** USD per cluster-hour, as the provider's pricing page states it; null when the tier has no fee. */
	hourly_usd: number | null;
	/** Shown on the estimate's line, e.g. a free-tier credit that is NOT deducted. */
	note?: string;
	/** The provider page the fee was read from, and the date it was read. */
	source: string;
	as_of: string;
}

export interface ControlPlanePricing {
	/** The tier the provisioning template deploys. */
	default_tier: string;
	/** Ordinary servers that run a single-node self-hosted control plane (Hetzner/Talos), billed as servers. */
	self_hosted_servers: number;
	/** The load balancer a multi-node self-hosted control plane puts in front of the API (#10725). */
	api_load_balancer?: ApiLoadBalancerRate;
	tiers: ControlPlaneTier[];
}

/** The monthly price of a self-hosted control plane's API load balancer, and where it was read. */
export interface ApiLoadBalancerRate {
	label: string;
	monthly_usd: number;
	note?: string;
	source: string;
	as_of: string;
}

/** What every rate says about itself: what is billed, and the page and date it was read from. */
interface RateSource {
	label: string;
	/** Engines the rate covers; absent covers every engine. */
	engines?: string[];
	note?: string;
	source: string;
	as_of: string;
}

/** A NAT gateway: a gateway, an address and a per-node hourly fee. */
export interface GatewayRate extends RateSource {
	model: "gateway";
	/** How many the template creates: always one; one per zone unless single; or one only when single. */
	count: "one" | "per_zone" | "single_only";
	hourly_usd: number;
	address_hourly_usd: number;
	node_hourly_usd: number;
	node_fee_max_hourly_usd?: number;
}

/**
 * A load balancer: an hourly fee, plus the capacity units it is billed for at least and the public
 * addresses it holds. A monthly cap (Hetzner) bounds the hourly fee over a month.
 */
export interface LoadBalancerRate extends RateSource {
	model: "load_balancer";
	hourly_usd: number;
	/** The capacity units billed at least, whatever the traffic; 0 when the SKU has none. */
	capacity_units?: number;
	capacity_unit_hourly_usd?: number;
	/** Public IPv4 addresses billed beside the balancer; 0 when they are included. */
	addresses?: number;
	address_hourly_usd?: number;
	/** The most the hourly fee can come to in one month, when the provider caps it. */
	monthly_cap_usd?: number;
}

/** A part the template does not create, so the estimate has no line for it. */
export interface NoRate extends RateSource {
	model: "none";
}

/** Billed per capacity unit and hour (Aurora Serverless v2). */
export interface CapacityRate extends RateSource {
	model: "capacity";
	/** The instance class the rate covers; any other class is not estimated. */
	instance_class: string;
	hourly_usd: number;
}

/** Billed per instance SKU and hour, plus provisioned storage. */
export interface InstanceRate extends RateSource {
	model: "instance";
	default_sku: string;
	/** How many instances the template runs. */
	nodes: number;
	/** The rate covers no replica, so a multi-zone request is not estimated. */
	single_node_only?: boolean;
	skus: { sku: string; hourly_usd: number }[];
	storage_gb: number;
	storage_gb_month_usd: number;
}

/** Billed per GiB and hour, at a rate that depends on the size and on having a replica. */
export interface MemoryRate extends RateSource {
	model: "memory";
	default_gb: number;
	tiers: { max_gb: number | null; hourly_usd: number; ha_hourly_usd: number }[];
}

/** Runs on the cluster's own servers, so only its volume is billed. */
export interface VolumeRate extends RateSource {
	model: "volume";
	default_gb: number;
	min_gb: number;
	gb_month_usd: number;
}

/** A price the provider's public pages do not state. The estimate says so and gives no figure. */
export interface NotEstimatedRate extends RateSource {
	model: "not_estimated";
}

export interface ServiceRates {
	/** The provider's default region, where the rates were read. */
	region: string;
	nat: GatewayRate | NoRate | NotEstimatedRate;
	database: CapacityRate | InstanceRate | VolumeRate | NotEstimatedRate;
	cache: InstanceRate | MemoryRate | VolumeRate | NotEstimatedRate;
	/** The load balancer in front of every public service of an environment. */
	load_balancer: LoadBalancerRate | NoRate | NotEstimatedRate;
	/** Azure's Application Gateway, billed for as long as it exists; none elsewhere. */
	application_gateway: LoadBalancerRate | NoRate | NotEstimatedRate;
}

export interface Catalog {
	version: number;
	providers: ProviderMeta[];
	regions: Region[];
	compute: Record<string, ComputeProvider>;
	database: Record<string, DatabaseProvider>;
	cache: Record<string, CacheProvider>;
	control_plane: Record<ProviderSlug, ControlPlanePricing>;
	service_rates: Record<ProviderSlug, ServiceRates>;
}

export const CATALOG: Catalog = ${json};

/** Provider display + service-name metadata. */
export function providerMeta(slug: string): ProviderMeta | undefined {
	return CATALOG.providers.find((p) => p.slug === slug);
}

/** Resolve a canonical region id to a provider-specific region code. */
export function resolveRegion(
	canonicalId: string,
	provider: string,
): string | undefined {
	return CATALOG.regions.find((r) => r.id === canonicalId)?.codes[provider];
}

/** Compute (cluster node) inventory for a provider. */
export function listInstances(provider: string): Instance[] {
	return CATALOG.compute[provider]?.instances ?? [];
}

/**
 * Pick the provider machine type closest to the requested capability, preferring the
 * requested family when it has members (mirrors the Go resolver).
 */
export function nearestInstance(
	provider: string,
	vcpu: number,
	memoryGb: number,
	family?: string,
): Instance | undefined {
	const instances = listInstances(provider);
	if (instances.length === 0) return undefined;
	const sameFamily = family
		? instances.filter((i) => i.family === family)
		: [];
	const candidates = sameFamily.length > 0 ? sameFamily : instances;
	const dist = (i: Instance) =>
		Math.hypot(i.vcpu - vcpu, i.memory_gb - memoryGb);
	return candidates.reduce((best, i) => (dist(i) < dist(best) ? i : best));
}

/** Database engines for a provider. */
export function dbEngines(provider: string): DBEngine[] {
	return CATALOG.database[provider]?.engines ?? [];
}

/** Resolve an abstract engine family (postgres/mysql) to the provider engine. */
export function dbEngine(
	provider: string,
	family: string,
): DBEngine | undefined {
	return dbEngines(provider).find((e) => e.family === family);
}

/** Cache SKU inventory for a provider. */
export function cacheTiers(provider: string): CacheTier[] {
	return CATALOG.cache[provider]?.tiers ?? [];
}

/** Cache ENGINES a provider can back — the cache-side twin of \`dbEngines\`. */
export function cacheEngines(provider: string): CacheEngine[] {
	return CATALOG.cache[provider]?.engines ?? [];
}

/** Pick the provider cache SKU whose memory is closest to the requested size. */
export function nearestCacheTier(
	provider: string,
	memoryGb: number,
): CacheTier | undefined {
	const tiers = cacheTiers(provider);
	if (tiers.length === 0) return undefined;
	return tiers.reduce((best, t) =>
		Math.abs(t.memory_gb - memoryGb) < Math.abs(best.memory_gb - memoryGb)
			? t
			: best,
	);
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Catalog #2 (the "live" surface) — the full, hand-maintained provisioning-option catalog, now
// generated from the SAME source of truth (#1126). These exports are a byte-exact SUPERSET of the
// former hand-written constants (apps/console/lib/cloud-providers/{registry,regions,compute,
// database,cache,dns,nosql,network,messaging}.ts): all connectable providers (incl.
// digitalocean/civo), native per-provider region labels + cross-provider conversion maps,
// camelCase field names, and the WAF/CERT/NOSQL/NETWORK/MESSAGING maps the snake_case CATALOG above
// does not carry. The #969 barrel-shim re-exports these verbatim (zero importer behaviour change);
// #970 then deletes the hand-written source.

// Every cloud a user can CONNECT (identity layer) — the full generated cloud_provider enum.
export type ConnectableCloudSlug = CloudProvider;
// The clouds with full provisioning-option catalogs — a curated subset, derived from the live
// data's own coverage so it can't drift from it.
export type CloudProviderSlug = Extract<CloudProvider, ${provisioningSlugUnion}>;

/** High-level metadata and service-name mappings for a cloud provider (camelCase). */
export interface CloudProviderMeta {
	slug: ConnectableCloudSlug;
	name: string;
	shortName: string;
	icon: string;
	clusterService: string;
	networkName: string;
	dnsService: string;
	certService: string;
	dbService: string;
	cacheService: string;
	nosqlService: string;
	queueService: string;
	topicService: string;
	registryService: string;
	secretsService: string;
	storageService: string;
}

/** Provider metadata keyed by slug (all connectable clouds). */
export const PROVIDERS: Record<ConnectableCloudSlug, CloudProviderMeta> = ${emit(liveProviders)};

/** Whether the product offers a cloud: \`available\`, or \`hidden\` (code kept, not offered). */
export type CloudAvailability = "available" | "hidden";

/** Every connectable cloud, in catalog order. */
export const CONNECTABLE_CLOUDS: readonly ConnectableCloudSlug[] = ${emit(allClouds)};

/**
 * Availability per connectable cloud, as catalog.json sets it. This is the build-time value only.
 * Server code asks \`lib/cloud-providers/availability.ts\`, which also applies the operator
 * override; nothing should decide an offer by reading this map directly.
 */
export const CLOUD_AVAILABILITY: Record<ConnectableCloudSlug, CloudAvailability> = ${emit(cloudAvailability)};

export interface RegionMeta {
	label: string;
	group: string;
}

/** Human-readable region labels + geographic groupings per provider (native region codes). */
export const REGION_LABELS: Record<CloudProviderSlug, Record<string, RegionMeta>> = ${emit(live.regionLabels)};

/** Default region per provider (used when no cached regions are available). */
export const DEFAULT_REGION: Record<CloudProviderSlug, string> = ${emit(live.defaultRegion)};

/** Cross-provider region mapping for project conversion. */
export const REGION_MAP: Record<CloudProviderSlug, Record<CloudProviderSlug, Record<string, string>>> = ${emit(live.regionMap)};

export interface InstanceTypeOption {
	value: string;
	label: string;
	vcpu: number;
	memoryGb: number;
	cost: string;
}

/** Instance/machine type options per provider. */
export const INSTANCE_TYPES: Record<CloudProviderSlug, InstanceTypeOption[]> = ${emit(live.instanceTypes)};

/** Supported Kubernetes versions per provider (latest first). */
export const K8S_VERSIONS: Record<CloudProviderSlug, string[]> = ${emit(live.k8sVersions)};

export interface AutoscalerMeta {
	providerConfigKey: keyof ClusterProviderConfig;
	label: string;
	description: string;
}

/** Provider-specific cluster autoscaler configuration. */
export const AUTOSCALER: Record<CloudProviderSlug, AutoscalerMeta> = ${emit(live.autoscaler)};

/** Default instance type per provider (used for new project forms). */
export const DEFAULT_INSTANCE_TYPE: Record<CloudProviderSlug, string> = ${emit(live.defaultInstanceType)};

/** Default K8s version per provider (new-project form seed). */
export const DEFAULT_K8S_VERSION: Record<CloudProviderSlug, string> = ${emit(live.defaultK8sVersion)};

/** Cross-provider instance type mapping for project conversion. */
export const INSTANCE_TYPE_MAP: Record<CloudProviderSlug, Record<CloudProviderSlug, Record<string, string>>> = ${emit(live.instanceTypeMap)};

export interface DbEngineOption {
	value: string;
	label: string;
	defaultVersion: string;
	/** Offline version baseline, newest-first; always contains \`defaultVersion\`. */
	versions: string[];
}

/** Database engine options per provider. */
export const DB_ENGINES: Record<CloudProviderSlug, DbEngineOption[]> = ${emit(live.dbEngines)};

export interface CapacityModel {
	unit: string;
	min: number;
	max: number;
	step: number;
	defaultMin: number;
	defaultMax: number;
}

/** Capacity model (scaling units) per provider. */
export const DB_CAPACITY: Record<CloudProviderSlug, CapacityModel> = ${emit(live.dbCapacity)};

/** Cross-provider database engine mapping for project conversion. */
export const ENGINE_MAP: Record<CloudProviderSlug, Record<CloudProviderSlug, Record<string, string>>> = ${emit(live.engineMap)};

export interface CacheNodeOption {
	value: string;
	label: string;
	memoryGb: number;
	cost: string;
}

/** Cache node type options per provider. */
export const CACHE_NODE_TYPES: Record<CloudProviderSlug, CacheNodeOption[]> = ${emit(live.cacheNodeTypes)};

export interface CacheEngineOption {
	value: string;
	label: string;
}

/**
 * Cache ENGINES per provider — what each cloud can actually back.
 *
 * The database side has had this since the beginning (\`DB_ENGINES\`). The cache side didn't, so the
 * same knowledge lived hardcoded in the canvas floor and again in the cross-cloud converter, and the
 * two could disagree with nothing to catch it. Deriving both from here is what makes "Azure has no
 * Valkey" a fact the product enforces rather than a comment someone has to remember.
 */
export const CACHE_ENGINES: Record<CloudProviderSlug, CacheEngineOption[]> = ${emit(live.cacheEngines)};

/** Default cache node type per provider. */
export const DEFAULT_CACHE_NODE: Record<CloudProviderSlug, string> = ${emit(live.defaultCacheNode)};

/** Cross-provider cache node mapping for project conversion. */
export const CACHE_NODE_MAP: Record<CloudProviderSlug, Record<CloudProviderSlug, Record<string, string>>> = ${emit(live.cacheNodeMap)};

export interface WafOption {
	providerConfigKey: keyof DnsProviderConfig;
	label: string;
	description: string;
	cost: string;
}

/** WAF options per provider (shown as toggles in the DNS section). */
export const WAF_OPTIONS: Record<CloudProviderSlug, WafOption[]> = ${emit(live.wafOptions)};

export interface CertOption {
	providerConfigKey: keyof DnsProviderConfig;
	label: string;
	description: string;
}

/** Managed certificate options per provider. */
export const CERT_OPTIONS: Record<CloudProviderSlug, CertOption> = ${emit(live.certOptions)};

export interface NosqlConfig {
	serviceName: string;
	supportsRangeKey: boolean;
	supportsGlobalTables: boolean;
	billingModes: { value: string; label: string }[];
	keyTypes: { value: string; label: string }[];
	portabilityNote: string | null;
}

/** NoSQL service configuration per provider. */
export const NOSQL: Record<CloudProviderSlug, NosqlConfig> = ${emit(live.nosql)};

export interface NetworkConfig {
	networkLabel: string;
	createLabel: string;
	existingLabel: string;
	cidrLabel: string;
	natLabel: string;
	natSingleLabel: string;
	natMultiLabel: string;
}

/** Network/VPC terminology and labels per provider. */
export const NETWORK: Record<CloudProviderSlug, NetworkConfig> = ${emit(live.network)};

export interface MessagingConfig {
	queueLabel: string;
	topicLabel: string;
	supportsFifo: boolean;
	fifoLabel: string;
	visibilityTimeoutLabel: string;
}

/** Messaging service configuration per provider. */
export const MESSAGING: Record<CloudProviderSlug, MessagingConfig> = ${emit(live.messaging)};
`;

mkdirSync(dirname(outPath), { recursive: true });
writeFileSync(outPath, out);
console.log(`✓ wrote ${outPath}`);

// The data half of @repo/cloud-catalog. Dependency-free on purpose — no import of the console's DB
// enum — so marketing, docs and @repo/ui can read which clouds are offered. The hand-written half
// (packages/cloud-catalog/src/index.ts) re-exports these and adds the helpers over them.
/** Emits a JS value as a top-level TS literal. */
const emitTop = (v) => JSON.stringify(v, null, "\t");
const cloudSlugUnion = allClouds.map((s) => JSON.stringify(s)).join(" | ");
const cloudCatalogOut = `// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// GENERATED by apps/console/scripts/gen-catalog.mjs — DO NOT EDIT.
// Source of truth: packages/core/catalog/catalog.json (also embedded by the Go resolver).
// Run \`pnpm -C apps/console run gen:catalog\` to regenerate.

/** Every cloud an account can be connected for. */
export type CloudSlug = ${cloudSlugUnion};

/** Whether the product offers a cloud: \`available\`, or \`hidden\` (code kept, not offered). */
export type CloudAvailability = "available" | "hidden";

/** Every cloud, in catalog order. */
export const ALL_CLOUDS: readonly CloudSlug[] = ${emitTop(allClouds)};

/** The clouds the product offers at build time. */
export const AVAILABLE_CLOUDS: readonly CloudSlug[] = ${emitTop(availableClouds)};

/** The clouds whose code is kept but which are not offered. */
export const HIDDEN_CLOUDS: readonly CloudSlug[] = ${emitTop(hiddenClouds)};

/** The offered clouds a cluster can be provisioned on (the rest can only be connected). */
export const PROVISIONABLE_CLOUDS: readonly CloudSlug[] = ${emitTop(provisionableClouds)};

/** Availability per cloud. */
export const CLOUD_AVAILABILITY: Record<CloudSlug, CloudAvailability> = ${emitTop(cloudAvailability)};

/** The short display name per cloud. */
export const CLOUD_LABELS: Record<CloudSlug, string> = ${emitTop(cloudLabels)};
`;

mkdirSync(dirname(cloudCatalogOutPath), { recursive: true });
writeFileSync(cloudCatalogOutPath, cloudCatalogOut);
console.log(`✓ wrote ${cloudCatalogOutPath}`);
