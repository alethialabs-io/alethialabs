// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Azure managed-SERVICE capability enumeration (Wave-2, epic #928, lane #973). Authenticates AS the
// customer's managed identity (keyless, via session/azure) and reads what managed services THIS
// subscription can launch, per location, into `cloud_capability_services`:
//   - kubernetes — AKS offered control-plane versions (ContainerService ListKubernetesVersions).
//   - database   — Azure Database for PostgreSQL/MySQL Flexible Server offered engine VERSIONS
//                  (the DBforPostgreSQL/DBforMySQL location-based capabilities).
//   - database_instance_class — the compute SKUs those same capabilities payloads offer per engine
//                  (Standard_D2s_v3 …), the escape-hatch `instance_class` field used to ask users to type.
//   - cache      — Azure Cache for Redis SKU tiers. Redis has NO dynamic per-region SKU/capability ARM
//                  op, so the tiers are the fixed product enum; account-availability is the Microsoft.Cache
//                  resource-provider registration state (registered ⇒ launchable; not ⇒ not_launchable).
//   - cache_version — DOCUMENTED EXCLUSION, following from the same limit: with no capability op for
//                  Microsoft.Cache there is no account-scoped statement of which Redis versions the
//                  subscription may launch. The picker falls open to the cloud default.
//   - nosql      — Cosmos DB availability, taken from the Microsoft.DocumentDB provider registration state
//                  (+ the databaseAccounts region list) — the read-only "this subscription can use Cosmos"
//                  signal.
//
// Availability is design-time GUIDANCE, never a hard gate (#918 fail-open) — the pickers fall back to the
// static Catalog #2 per kind when a row is absent. Best-effort: never throws (the refresh sweep retries);
// each ARM call is isolated so one failing axis/region never sinks the pass. Uses raw ARM REST (matching
// the Wave-1 capabilities/azure.ts lane) rather than per-service SDK clients — those aren't installed and
// the calls are simple GETs.

import { sql } from "drizzle-orm";
import { getServiceDb } from "@/lib/db";
import {
	type CapabilityLaunchable,
	type CapabilityLaunchableReason,
	type CapabilityServiceKind,
	cloudCapabilityServices,
} from "@/lib/db/schema";
import { softRemoveUnseen } from "../../inventory/upsert";
import { assumeAzureIdentity } from "../../session/azure";
import type { CapabilityIdentity } from "../types";
import { workloadSubjectFor } from "@/lib/oidc/assertion-source";

const ARM = "https://management.azure.com";
const TIMEOUT_MS = 15_000;
const MAX_PAGES = 200;

// Stable ARM api-versions (see the DBforPostgreSQL/DBforMySQL/ContainerService/Resources REST specs).
const API_LOCATIONS = "2022-12-01";
const API_AKS = "2024-05-01";
const API_PG = "2021-06-01";
const API_MYSQL = "2023-12-30";
const API_PROVIDERS = "2021-04-01";

// ── The normalized offering (pre-persistence) a normalizer emits ────────────────────
// Identity + timestamps are added by the orchestrator; keeping the normalizers pure of DB/identity makes
// them unit-testable against recorded ARM fixtures (the #973 acceptance test).
export interface NormalizedService {
	region: string;
	service_kind: CapabilityServiceKind;
	// Provider-native id, made distinct ACROSS kinds (softRemoveUnseen keys on native_id per identity):
	// k8s version ("1.29"), `${engine}-${version}` ("postgres-16"), Managed Redis SKU ("Balanced_B1"), or "Cosmos DB".
	native_id: string;
	name: string;
	engine: string | null;
	version: string | null;
	tier: string | null;
	mem_gb: number | null;
	launchable: CapabilityLaunchable;
	launchable_reason: CapabilityLaunchableReason;
}

// ── ARM response shapes (only the fields we read) ────────────────────────────────────
interface AzureLocation {
	name?: string;
	metadata?: { regionType?: string };
}
interface AksVersionEntry {
	version?: string;
	isPreview?: boolean;
	isDefault?: boolean;
}
interface AksVersionsResponse {
	values?: AksVersionEntry[];
}
/** One orderable compute SKU under a flexible-server edition. The PostgreSQL and MySQL capability
 * specs disagree on the property name for the same thing — PG nests `supportedServerVersions[].
 * supportedVcores[]`, MySQL nests `supportedServerVersions[].supportedSkus[]` — so both are declared
 * optional and whichever is present is read. Guessing one would silently yield zero SKUs on the other. */
interface FlexibleServerSku {
	name?: string;
	vCores?: number;
	supportedMemoryPerVcoreMB?: number;
}
interface FlexibleServerVersion {
	name?: string;
	supportedVcores?: FlexibleServerSku[];
	supportedSkus?: FlexibleServerSku[];
}
interface FlexibleServerEdition {
	supportedServerVersions?: FlexibleServerVersion[];
	/** Some api-versions hang the SKU list off the EDITION rather than the version. */
	supportedServerSkus?: FlexibleServerSku[];
}
interface FlexibleCapabilityEntry {
	supportedFlexibleServerEditions?: FlexibleServerEdition[];
}
interface ArmProvider {
	registrationState?: string;
	resourceTypes?: { resourceType?: string; locations?: string[] }[];
}

// ── Static Managed Redis SKU catalog (no dynamic ARM list op for Microsoft.Cache) ────
// Azure Cache for Redis (Basic/Standard/Premium family C) is RETIRING — Azure no longer creates it
// and directs callers to Azure Managed Redis instead. The Azure template provisions
// `azurerm_managed_redis` (infra/templates/project/azure/azure-cache-redis.tf), whose `sku_name`
// accepts only Balanced_*/MemoryOptimized_*/ComputeOptimized_*/FlashOptimized_*. We mirror
// catalog.json's Balanced_* inventory (packages/core/catalog/catalog.json → cache.azure.tiers) so the
// picker names the same size the plan resolves — the two copies must not drift. Balanced-only on
// purpose: the tofu legacy-tier map emits only Balanced_* skus, so a memory:vCPU ratio axis the
// template cannot express would be a new parity gap (#1570). name = the ARM `sku_name` directly.
interface RedisTier {
	sku: string; // Managed Redis sku_name, e.g. Balanced_B0
	memGb: number;
}
const REDIS_TIERS: RedisTier[] = [
	{ sku: "Balanced_B0", memGb: 0.5 },
	{ sku: "Balanced_B1", memGb: 1 },
	{ sku: "Balanced_B3", memGb: 3 },
	{ sku: "Balanced_B5", memGb: 6 },
	{ sku: "Balanced_B10", memGb: 12 },
	{ sku: "Balanced_B20", memGb: 24 },
];

// ── Pure normalizers (exported for the fixture test) ─────────────────────────────────

/** AKS ListKubernetesVersions → one `kubernetes` offering per major.minor version (native_id = version). */
export function normalizeAksVersions(
	region: string,
	resp: AksVersionsResponse,
): NormalizedService[] {
	const seen = new Set<string>();
	const out: NormalizedService[] = [];
	for (const v of resp.values ?? []) {
		const version = v.version?.trim();
		if (!version || seen.has(version)) continue;
		seen.add(version);
		out.push({
			region,
			service_kind: "kubernetes",
			native_id: version,
			name: v.isPreview ? `Kubernetes ${version} (preview)` : `Kubernetes ${version}`,
			engine: null,
			version,
			tier: null,
			mem_gb: null,
			launchable: "launchable",
			launchable_reason: "available",
		});
	}
	return out;
}

/** The catalog engine value + label per Azure family (matches DB_ENGINES[azure]), so federated rows
 * and the static fallback share ONE value space. Without this the fail-open path (#918) hands the
 * picker a different engine identity than the synced rows use. */
const AZURE_DB_ENGINES: Record<
	"postgres" | "mysql",
	{ value: string; label: string }
> = {
	postgres: { value: "azure-postgresql", label: "Azure Database for PostgreSQL" },
	mysql: { value: "azure-mysql", label: "Azure Database for MySQL" },
};

/** DBforPostgreSQL/DBforMySQL location capabilities → one `database` offering per distinct engine
 * VERSION. Both services nest versions at
 * `value[].supportedFlexibleServerEditions[].supportedServerVersions[].name`, so one normalizer serves
 * both (the differing SKU sub-shape, supportedVcores vs supportedSkus, is not read here).
 *
 * This lane ALREADY emitted the per-version grain #1351 wants; what changed is the value space. It
 * used to write `engine: "postgres"` while the catalog calls the same engine `azure-postgresql`, so a
 * reader grouping by engine could not match synced rows to the static fallback. The version also left
 * `name`: it is the engine's label now, and the version is its own column. */
export function normalizeFlexibleServerVersions(
	region: string,
	engine: "postgres" | "mysql",
	value: FlexibleCapabilityEntry[],
): NormalizedService[] {
	const meta = AZURE_DB_ENGINES[engine];
	const seen = new Set<string>();
	const out: NormalizedService[] = [];
	for (const entry of value ?? []) {
		for (const edition of entry.supportedFlexibleServerEditions ?? []) {
			for (const sv of edition.supportedServerVersions ?? []) {
				const version = sv.name?.trim();
				if (!version || seen.has(version)) continue;
				seen.add(version);
				out.push({
					region,
					service_kind: "database",
					native_id: `${meta.value}-${version}`,
					name: meta.label,
					engine: meta.value,
					version,
					tier: null,
					mem_gb: null,
					launchable: "launchable",
					launchable_reason: "available",
				});
			}
		}
	}
	return out;
}

/** The SAME DBfor{PostgreSQL,MySQL} location-capabilities payload, read for the compute SKUs it carries
 * → one `database_instance_class` offering per (engine, SKU). This is the payload the version normalizer
 * above deliberately did not read; the SKUs were already on the wire.
 *
 * The SKU list is nested under three different property names across the two services' api-versions
 * (edition→version→supportedVcores, edition→version→supportedSkus, edition→supportedServerSkus), so all
 * three are traversed. Memory is `supportedMemoryPerVcoreMB × vCores` where both are reported, else null.
 *
 * `native_id` is `<engine>-<sku>`: the same `Standard_D2s_v3` is orderable for both PostgreSQL and MySQL
 * and each is its own offering. The bare SKU lives in `tier`, which is what the picker reads. */
export function normalizeFlexibleServerSkus(
	region: string,
	engine: "postgres" | "mysql",
	value: FlexibleCapabilityEntry[],
): NormalizedService[] {
	const meta = AZURE_DB_ENGINES[engine];
	const seen = new Set<string>();
	const out: NormalizedService[] = [];
	const push = (sku: FlexibleServerSku): void => {
		const name = sku.name?.trim();
		if (!name || seen.has(name)) return;
		seen.add(name);
		const memGb =
			sku.vCores && sku.supportedMemoryPerVcoreMB
				? Math.round(((sku.vCores * sku.supportedMemoryPerVcoreMB) / 1024) * 100) / 100
				: null;
		out.push({
			region,
			service_kind: "database_instance_class",
			native_id: `${meta.value}-${name}`,
			name,
			engine: meta.value,
			version: null,
			tier: name,
			mem_gb: memGb,
			launchable: "launchable",
			launchable_reason: "available",
		});
	};
	for (const entry of value ?? []) {
		for (const edition of entry.supportedFlexibleServerEditions ?? []) {
			for (const sku of edition.supportedServerSkus ?? []) push(sku);
			for (const sv of edition.supportedServerVersions ?? []) {
				for (const sku of sv.supportedVcores ?? []) push(sku);
				for (const sku of sv.supportedSkus ?? []) push(sku);
			}
		}
	}
	return out;
}

/** Azure Managed Redis SKUs (static enum) → one `cache` offering per SKU. `registered` is the
 * Microsoft.Cache RP registration state: registered ⇒ launchable; otherwise the account can't launch
 * Redis, so the SKUs are surfaced as not_launchable (account-accurate, not silent). native_id is the
 * ARM `sku_name` so the picker names the exact size the plan resolves. */
export function normalizeRedisTiers(
	region: string,
	registered: boolean,
): NormalizedService[] {
	return REDIS_TIERS.map((t) => ({
		region,
		service_kind: "cache" as const,
		native_id: t.sku,
		name: `${t.sku.replace("_", " ")} (${t.memGb} GB)`,
		engine: "redis",
		version: null,
		tier: t.sku,
		mem_gb: t.memGb,
		launchable: registered ? ("launchable" as const) : ("not_launchable" as const),
		launchable_reason: registered
			? ("available" as const)
			: ("not_available_for_subscription" as const),
	}));
}

/** Cosmos DB availability from the Microsoft.DocumentDB provider registration → one `nosql` offering.
 * `registered` gates launchable; `offeredRegions` (the databaseAccounts location list) marks a region
 * where the RP is registered but Cosmos isn't offered as region_not_offered. */
export function normalizeCosmos(
	region: string,
	registered: boolean,
	offeredRegions: Set<string> | null,
): NormalizedService {
	const offeredHere =
		offeredRegions === null || offeredRegions.size === 0
			? registered
			: offeredRegions.has(region);
	let launchable: CapabilityLaunchable;
	let reason: CapabilityLaunchableReason;
	if (!registered) {
		launchable = "not_launchable";
		reason = "not_available_for_subscription";
	} else if (!offeredHere) {
		launchable = "not_launchable";
		reason = "region_not_offered";
	} else {
		launchable = "launchable";
		reason = "available";
	}
	return {
		region,
		service_kind: "nosql",
		native_id: "Cosmos DB",
		name: "Cosmos DB",
		engine: null,
		version: null,
		tier: null,
		mem_gb: null,
		launchable,
		launchable_reason: reason,
	};
}

// ── Keyless ARM access ───────────────────────────────────────────────────────────────

/** Acquires an ARM bearer token as the customer managed identity (keyless), or throws. */
async function azureToken(tenantId: string, clientId: string, subject: string): Promise<string> {
	const cred = assumeAzureIdentity(tenantId, clientId, subject);
	const t = await cred.getToken("https://management.azure.com/.default");
	if (!t?.token) throw new Error("Azure token acquisition returned no token");
	return t.token;
}

/** A single ARM GET with an abort timeout; throws on a non-2xx. */
async function armGet<T>(url: string, token: string): Promise<T> {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
	try {
		const res = await fetch(url, {
			headers: { Authorization: `Bearer ${token}` },
			signal: controller.signal,
		});
		if (!res.ok) throw new Error(`Azure ARM HTTP ${res.status}`);
		return await res.json();
	} finally {
		clearTimeout(timer);
	}
}

/** Follows ARM `nextLink` pagination, accumulating the `value[]` pages (used by the *_flexible caps). */
async function armListValue<T>(firstUrl: string, token: string): Promise<T[]> {
	const out: T[] = [];
	let url: string | undefined = firstUrl;
	for (let i = 0; i < MAX_PAGES && url; i++) {
		const page: { value?: T[]; nextLink?: string } = await armGet(url, token);
		out.push(...(page.value ?? []));
		url = page.nextLink;
	}
	return out;
}

/** Reads a resource provider's registration + offered-resource locations (best-effort, null on failure). */
async function providerRegistration(
	subscriptionId: string,
	namespace: string,
	resourceType: string,
	token: string,
): Promise<{ registered: boolean; locations: Set<string> } | null> {
	try {
		const p = await armGet<ArmProvider>(
			`${ARM}/subscriptions/${subscriptionId}/providers/${namespace}?api-version=${API_PROVIDERS}`,
			token,
		);
		const state = p.registrationState ?? "";
		const registered = state === "Registered" || state === "Registering";
		const rt = (p.resourceTypes ?? []).find((r) => r.resourceType === resourceType);
		// ARM location display names ("East US") differ from region short names ("eastus"); normalize.
		const locations = new Set(
			(rt?.locations ?? []).map((l) => l.replace(/\s+/g, "").toLowerCase()),
		);
		return { registered, locations };
	} catch {
		return null;
	}
}

// ── Orchestrator ─────────────────────────────────────────────────────────────────────

/** Enumerates this Azure subscription's launchable managed services into `cloud_capability_services`.
 * Best-effort — never throws; each ARM call is isolated so one failure never sinks the pass. */
export async function syncAzureServiceCapabilities(
	identity: CapabilityIdentity,
): Promise<void> {
	const subscriptionId = identity.credentials.subscription_id;
	const tenantId = identity.credentials.tenant_id;
	const clientId = identity.credentials.client_id;
	if (!subscriptionId || !tenantId || !clientId) return;

	const token = await azureToken(tenantId, clientId, workloadSubjectFor(identity.org_id));
	const db = getServiceDb();
	const identityId = identity.id;

	// Physical locations the subscription can use (same source as the Wave-1 lane).
	let regionNames: string[] = [];
	try {
		const locations = await armListValue<AzureLocation>(
			`${ARM}/subscriptions/${subscriptionId}/locations?api-version=${API_LOCATIONS}`,
			token,
		);
		regionNames = locations
			.filter((l) => l.metadata?.regionType !== "Logical")
			.map((l) => l.name)
			.filter((n): n is string => Boolean(n));
	} catch {
		// No region list ⇒ nothing to enumerate; leave existing rows untouched (don't soft-remove blind).
		return;
	}
	if (regionNames.length === 0) return;

	// Subscription-wide RP registration signals (one call each) for the axes without a per-region caps op.
	const cache = await providerRegistration(subscriptionId, "Microsoft.Cache", "redis", token);
	const cosmos = await providerRegistration(
		subscriptionId,
		"Microsoft.DocumentDB",
		"databaseAccounts",
		token,
	);

	const now = new Date();
	const seen: string[] = [];

	for (const region of regionNames) {
		const rows: NormalizedService[] = [];

		// kubernetes — AKS offered versions (response uses `values`, not `value`).
		try {
			const aks = await armGet<AksVersionsResponse>(
				`${ARM}/subscriptions/${subscriptionId}/providers/Microsoft.ContainerService/locations/${region}/kubernetesVersions?api-version=${API_AKS}`,
				token,
			);
			rows.push(...normalizeAksVersions(region, aks));
		} catch {
			// AKS not offered / RP not registered in this region — best-effort skip.
		}

		// database + database_instance_class — PostgreSQL + MySQL flexible-server offered engine versions
		// AND the compute SKUs they can run on; both axes come out of the one capabilities payload.
		try {
			const pg = await armListValue<FlexibleCapabilityEntry>(
				`${ARM}/subscriptions/${subscriptionId}/providers/Microsoft.DBforPostgreSQL/locations/${region}/capabilities?api-version=${API_PG}`,
				token,
			);
			rows.push(...normalizeFlexibleServerVersions(region, "postgres", pg));
			rows.push(...normalizeFlexibleServerSkus(region, "postgres", pg));
		} catch {
			// PostgreSQL flexible-server not offered here — skip.
		}
		try {
			const my = await armListValue<FlexibleCapabilityEntry>(
				`${ARM}/subscriptions/${subscriptionId}/providers/Microsoft.DBforMySQL/locations/${region}/capabilities?api-version=${API_MYSQL}`,
				token,
			);
			rows.push(...normalizeFlexibleServerVersions(region, "mysql", my));
			rows.push(...normalizeFlexibleServerSkus(region, "mysql", my));
		} catch {
			// MySQL flexible-server not offered here — skip.
		}

		// cache — static Redis tiers, availability = Microsoft.Cache RP registration.
		if (cache !== null) {
			rows.push(...normalizeRedisTiers(region, cache.registered));
		}

		// nosql — Cosmos DB availability from the Microsoft.DocumentDB RP registration.
		if (cosmos !== null) {
			rows.push(normalizeCosmos(region, cosmos.registered, cosmos.locations));
		}

		if (rows.length === 0) continue;

		const insertRows = rows.map((r) => {
			seen.push(r.native_id);
			return {
				cloud_identity_id: identityId,
				provider: "azure" as const,
				region: r.region,
				native_id: r.native_id,
				name: r.name,
				service_kind: r.service_kind,
				engine: r.engine,
				version: r.version,
				tier: r.tier,
				mem_gb: r.mem_gb,
				launchable: r.launchable,
				launchable_reason: r.launchable_reason,
				last_seen: now,
				last_synced_at: now,
				removed_at: null,
			};
		});

		await db
			.insert(cloudCapabilityServices)
			.values(insertRows)
			.onConflictDoUpdate({
				target: [
					cloudCapabilityServices.cloud_identity_id,
					cloudCapabilityServices.provider,
					cloudCapabilityServices.region,
					cloudCapabilityServices.service_kind,
					cloudCapabilityServices.native_id,
				],
				set: {
					name: sql`excluded.name`,
					engine: sql`excluded.engine`,
					version: sql`excluded.version`,
					tier: sql`excluded.tier`,
					mem_gb: sql`excluded.mem_gb`,
					launchable: sql`excluded.launchable`,
					launchable_reason: sql`excluded.launchable_reason`,
					last_seen: sql`excluded.last_seen`,
					last_synced_at: sql`excluded.last_synced_at`,
					removed_at: sql`excluded.removed_at`,
				},
			});
	}

	await softRemoveUnseen("cloud_capability_services", identityId, seen);
}
