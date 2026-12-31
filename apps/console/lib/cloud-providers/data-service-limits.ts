// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// One database and one cache per environment, on the clouds whose template builds only the first.
//
// The aws, azure, gcp and alibaba providers read `config.Databases[0]` and `config.Caches[0]` and
// nothing after them (packages/core/cloud/*_provider.go), so a second database or cache used to be
// saved, shown on the board, and then left out of the deploy without a word. Hetzner runs each one
// as its own in-cluster release, so it builds every one and is not limited here.
//
// The board, the save paths (console, CLI, MCP) and the deploy all refuse the same designs: the
// board marks the extra node with {@link dataServiceLimitIssues}, every design write runs
// `assertDataServiceLimits` (./data-service-limits-store.ts) before it writes, and the deploy runs
// `validateSingleDataServices` in packages/core/cloud/validate.go. `TestSingleInstanceDataCloudsMirror`
// fails when this list and the Go one differ.

import type { CloudProviderSlug } from "./generated/catalog";

/** The clouds whose template builds one database and one cache per environment. */
export const SINGLE_INSTANCE_DATA_CLOUDS = ["aws", "azure", "gcp", "alibaba"] as const satisfies readonly CloudProviderSlug[];

/** The design kinds the limit applies to. */
export type SingleInstanceDataKind = "database" | "cache";

/** How a refusal names each limited cloud — the same names the Go refusal uses. */
const CLOUD_NAME: Record<(typeof SINGLE_INSTANCE_DATA_CLOUDS)[number], string> = {
	aws: "AWS",
	azure: "Azure",
	gcp: "Google Cloud",
	alibaba: "Alibaba Cloud",
};

/** True when `provider` is one of {@link SINGLE_INSTANCE_DATA_CLOUDS}. */
function isLimited(provider: string | null): provider is (typeof SINGLE_INSTANCE_DATA_CLOUDS)[number] {
	return SINGLE_INSTANCE_DATA_CLOUDS.some((c) => c === provider);
}

/**
 * The sentence a person reads on the database or cache that would not be built: what the cloud
 * supports today and what to do.
 */
export function dataServiceLimitMessage(kind: SingleInstanceDataKind, provider: string | null): string | null {
	if (!isLimited(provider)) return null;
	return `${CLOUD_NAME[provider]} supports one ${kind} per environment today, so this ${kind} would not be built. Keep one ${kind} in this environment.`;
}

/** One database or cache in a design: where it sits in its list and the cloud it lands on. */
export interface DataServiceEntry {
	kind: SingleInstanceDataKind;
	/** Its position in the design's `databases` or `caches` list. */
	index: number;
	/** The cloud it is built on (its own placement, else the project's), or null when unknown. */
	provider: string | null;
}

/** A database or cache the design may not hold, with the sentence that says why. */
export interface DataServiceLimitIssue {
	kind: SingleInstanceDataKind;
	index: number;
	message: string;
}

/**
 * Every database and cache after the first one on a limited cloud, per kind and per cloud. The
 * first is the one the template builds, so it is never the one refused.
 */
export function dataServiceLimitIssues(entries: readonly DataServiceEntry[]): DataServiceLimitIssue[] {
	const seen = new Set<string>();
	const issues: DataServiceLimitIssue[] = [];
	for (const entry of entries) {
		const message = dataServiceLimitMessage(entry.kind, entry.provider);
		if (message === null) continue;
		const key = `${entry.kind}:${entry.provider}`;
		if (seen.has(key)) issues.push({ kind: entry.kind, index: entry.index, message });
		else seen.add(key);
	}
	return issues;
}

/** A design value's `cloud_identity_id`, or null when it names none (absent, null or empty). */
function identityOf(value: unknown): string | null {
	if (typeof value !== "object" || value === null || !("cloud_identity_id" in value)) return null;
	const id = value.cloud_identity_id;
	return typeof id === "string" && id !== "" ? id : null;
}

/** The entries of a design list, or none when it is not one. */
function listOf(value: unknown): unknown[] {
	return Array.isArray(value) ? value : [];
}

/** A design-document problem with the limit: the JSON path of the offending entry and the sentence. */
export interface DesignDataServiceIssue extends DataServiceLimitIssue {
	/** `["databases", 1]` or `["caches", 2]` — the path a schema issue on that entry would carry. */
	path: ["databases" | "caches", number];
	/** The entry's `name`, when it has one. */
	name: string | null;
}

/**
 * {@link dataServiceLimitIssues} over a whole design document (`ProjectFormData` or an unparsed
 * one). Each database and cache lands on its own `cloud_identity_id`, else the design's project
 * account, else `fallbackIdentity` (the account an existing project already stores). `providerOf`
 * answers an account's cloud, or null when it cannot be read — such an entry is not refused here.
 */
export async function designDataServiceLimitIssues(
	design: unknown,
	providerOf: (identityId: string) => Promise<string | null>,
	fallbackIdentity: string | null = null,
): Promise<DesignDataServiceIssue[]> {
	if (typeof design !== "object" || design === null) return [];
	const databases = "databases" in design ? listOf(design.databases) : [];
	const caches = "caches" in design ? listOf(design.caches) : [];
	if (databases.length < 2 && caches.length < 2) return [];
	const projectIdentity = ("project" in design ? identityOf(design.project) : null) ?? fallbackIdentity;
	const cache = new Map<string, Promise<string | null>>();
	const provider = async (entry: unknown): Promise<string | null> => {
		const id = identityOf(entry) ?? projectIdentity;
		if (id === null) return null;
		let answer = cache.get(id);
		if (!answer) {
			answer = providerOf(id);
			cache.set(id, answer);
		}
		return answer;
	};
	const entries: DataServiceEntry[] = [
		...(await Promise.all(databases.map(async (d, index) => ({ kind: "database" as const, index, provider: await provider(d) })))),
		...(await Promise.all(caches.map(async (c, index) => ({ kind: "cache" as const, index, provider: await provider(c) })))),
	];
	return dataServiceLimitIssues(entries).map((issue): DesignDataServiceIssue => {
		const entry = (issue.kind === "database" ? databases : caches)[issue.index];
		const name = typeof entry === "object" && entry !== null && "name" in entry && typeof entry.name === "string" && entry.name !== "" ? entry.name : null;
		return { ...issue, path: [issue.kind === "database" ? "databases" : "caches", issue.index], name };
	});
}

/** The part of a board card the limit reads: its kind and its own placement's cloud. */
interface BoardCardLike {
	data: { kind: string; provider: string | null };
}

/**
 * {@link dataServiceLimitIssues} over the board's cards, in board order (the order `graphToForm`
 * lists them): each database or cache card the save would refuse, with the sentence. A card's
 * `provider` is its OWN placement's cloud and null when it inherits, so a card lands on that cloud,
 * else on the project card's.
 */
export function boardDataServiceLimitIssues<N extends BoardCardLike>(nodes: readonly N[]): { node: N; message: string }[] {
	const projectProvider = nodes.find((n) => n.data.kind === "project")?.data.provider ?? null;
	const cards: { node: N; kind: SingleInstanceDataKind }[] = [];
	for (const node of nodes) {
		if (node.data.kind === "database" || node.data.kind === "cache") cards.push({ node, kind: node.data.kind });
	}
	const entries = cards.map((c, index) => ({ kind: c.kind, index, provider: c.node.data.provider ?? projectProvider }));
	return dataServiceLimitIssues(entries).flatMap((issue) => {
		const card = cards[issue.index];
		return card ? [{ node: card.node, message: issue.message }] : [];
	});
}
