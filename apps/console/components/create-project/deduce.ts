// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// What the create screen works out for the person, so they are asked only what cannot be worked out.
//
// Every value here is a DEFAULT the screen shows in an editable field, never a decision made behind
// the person's back. Each answer also says where it came from, so the screen can say so in a word
// ("Nearest to you", "Where your other AWS projects run").
//
// Pure functions over plain data: no React, no query, no clock. The screen reads the data (the
// connectors list, the org's projects, the scan, the browser's time zone) and passes it in.

import type { CloudAccountStatus, ConnectorWithConnection } from "@/app/server/actions/connectors";
import { DEFAULT_REGION, REGION_LABELS, type CloudProviderSlug } from "@/lib/cloud-providers";
import { creatableRegions } from "@/lib/projects/region-problem";
import { isCloudProviderSlug } from "@/lib/cloud-providers/provider-slug";
import { pickFreeProjectName } from "@/lib/validations/project-form.schema";

/** One cloud account the org holds, as the create screen offers it. */
export interface AccountOption {
	readonly identityId: string;
	readonly provider: CloudProviderSlug;
	readonly name: string;
	/** Account id, project or subscription, when the connector reports one. */
	readonly label: string | null;
	/**
	 * True when the account can take a new project: verified (`connected`) or verified with
	 * provisioning permissions missing (`degraded`, which can create and plan but not deploy). An
	 * account still being checked (`testing`) or failing (`failed`) is listed and never chosen.
	 */
	readonly usable: boolean;
	readonly status: CloudAccountStatus;
	/** The provisioning permissions the last check found missing (what makes it `degraded`). */
	readonly missingPermissions: readonly string[];
	/** When the account was last checked (ISO 8601), whether that passed or failed. */
	readonly testedAt: string | null;
	/** Why the last check failed (a `failed` account), as the Connectors page shows it. */
	readonly lastError: string | null;
}

/** What the org's existing projects say, for the deductions that read them. */
export interface ExistingProject {
	readonly project_name: string;
	readonly region: string;
	readonly cloud_provider: string | null;
}

/**
 * The org's CONNECTED accounts on the offered clouds, in the connectors list's order: every account
 * a credential was submitted for, whatever its health, and nothing for a cloud with no account.
 * A connected cloud this release does not offer for new projects is left out: nothing can be done
 * with it on this screen.
 */
export function cloudAccounts(
	integrations: readonly Pick<ConnectorWithConnection, "slug" | "category" | "accounts">[],
	offered: readonly CloudProviderSlug[],
): AccountOption[] {
	const accounts: AccountOption[] = [];
	for (const integration of integrations) {
		if (integration.category !== "cloud") continue;
		const slug = integration.slug;
		if (!isCloudProviderSlug(slug) || !offered.includes(slug)) continue;
		for (const account of integration.accounts ?? []) {
			accounts.push({
				identityId: account.identityId,
				provider: slug,
				name: account.name,
				label: account.label ?? null,
				usable: account.status === "connected" || account.status === "degraded",
				status: account.status,
				missingPermissions: account.missingPermissions ?? [],
				testedAt: account.testedAt ?? null,
				lastError: account.lastError ?? null,
			});
		}
	}
	return accounts;
}

/**
 * The account the form starts on among those `accept` allows: the first verified one (`connected`),
 * else the first usable one. An account missing permissions (`degraded`) can be picked by hand but
 * is chosen by default only when no verified account is there.
 */
export function defaultAccount(
	accounts: readonly AccountOption[],
	accept: (account: AccountOption) => boolean = () => true,
): AccountOption | null {
	return (
		accounts.find((a) => a.status === "connected" && accept(a)) ?? accounts.find((a) => a.usable && accept(a)) ?? null
	);
}

/** The default account on `provider` ({@link defaultAccount}), or `""` when there is none. */
export function pickAccount(provider: CloudProviderSlug, accounts: readonly AccountOption[]): string {
	return defaultAccount(accounts, (a) => a.provider === provider)?.identityId ?? "";
}

/** The value seen most often in `values`, the earliest on a tie; `null` for an empty list. */
function mostCommon<T>(values: readonly T[]): T | null {
	const counts = new Map<T, number>();
	let best: T | null = null;
	let bestCount = 0;
	for (const value of values) {
		const count = (counts.get(value) ?? 0) + 1;
		counts.set(value, count);
		if (count > bestCount) {
			best = value;
			bestCount = count;
		}
	}
	return best;
}

/** Where a deduced cloud came from. */
export type ProviderReason = "scan" | "account" | "projects" | "default";

/**
 * The cloud to start on: the scan's, else the cloud of the default account ({@link defaultAccount}),
 * else the cloud most of the org's projects run on, else the first offered cloud.
 */
export function deduceProvider(args: {
	readonly offered: readonly CloudProviderSlug[];
	readonly scanProvider: CloudProviderSlug | null;
	readonly accounts: readonly AccountOption[];
	readonly projects: readonly ExistingProject[];
}): { provider: CloudProviderSlug; reason: ProviderReason } {
	const { offered, scanProvider, accounts, projects } = args;
	if (scanProvider !== null && offered.includes(scanProvider)) {
		return { provider: scanProvider, reason: "scan" };
	}
	const account = defaultAccount(accounts, (a) => offered.includes(a.provider));
	if (account) return { provider: account.provider, reason: "account" };
	const used = mostCommon(
		projects
			.map((p) => p.cloud_provider)
			.filter((p): p is CloudProviderSlug => p !== null && isCloudProviderSlug(p) && offered.includes(p)),
	);
	if (used !== null) return { provider: used, reason: "projects" };
	return { provider: offered[0] ?? "aws", reason: "default" };
}

/** The catalog's region groups a time zone can be placed in. */
export type RegionGroup = "Europe" | "United States" | "South America" | "Asia Pacific";

/** Time zones under `America/` that are in South America. */
const SOUTH_AMERICA = [
	"America/Sao_Paulo",
	"America/Argentina",
	"America/Buenos_Aires",
	"America/Santiago",
	"America/Bogota",
	"America/Lima",
	"America/Caracas",
	"America/Montevideo",
	"America/Asuncion",
	"America/La_Paz",
	"America/Guayaquil",
];

/**
 * The region group nearest to an IANA time zone, or `null` when the zone says nothing about where
 * the person is (`UTC`, `Etc/…`, an empty string).
 */
export function regionGroupForTimeZone(timeZone: string): RegionGroup | null {
	if (timeZone.startsWith("Europe/") || timeZone.startsWith("Africa/") || timeZone.startsWith("Atlantic/")) {
		return "Europe";
	}
	if (SOUTH_AMERICA.some((zone) => timeZone === zone || timeZone.startsWith(`${zone}/`))) {
		return "South America";
	}
	if (
		timeZone.startsWith("America/") ||
		timeZone.startsWith("US/") ||
		timeZone.startsWith("Canada/") ||
		timeZone === "Pacific/Honolulu"
	) {
		return "United States";
	}
	if (
		timeZone.startsWith("Asia/") ||
		timeZone.startsWith("Australia/") ||
		timeZone.startsWith("Pacific/") ||
		timeZone.startsWith("Indian/")
	) {
		return "Asia Pacific";
	}
	return null;
}

/**
 * The cloud's region in `group`: its default region when that is in the group, else the group's first
 * — skipping the regions in `blocked` (ones the account cannot use).
 */
export function regionInGroup(provider: CloudProviderSlug, group: RegionGroup, blocked: ReadonlySet<string> = new Set()): string | null {
	const labels = REGION_LABELS[provider] ?? {};
	const fallback = DEFAULT_REGION[provider];
	if (labels[fallback]?.group === group && !blocked.has(fallback)) return fallback;
	return Object.entries(labels).find(([code, meta]) => meta.group === group && !blocked.has(code))?.[0] ?? null;
}

/** Where a deduced region came from. */
export type RegionReason = "scan" | "account" | "projects" | "location" | "default";

/**
 * What the chosen account says about regions: where it lives (an Azure connection scoped to one
 * resource group deploys into that group, so the group's location is the natural start), and the
 * regions its subscription cannot use. Absent until the account's capabilities are read.
 */
export interface AccountRegions {
	readonly homeRegion: string | null;
	readonly unavailable: readonly string[];
}

/**
 * The region to start on, for `provider`: the scan's, else the account's own (an Azure resource
 * group's location), else the region most of the org's projects on that cloud use, else the cloud's
 * region nearest the person's time zone, else its default. A region the account cannot use is never
 * the start: each step skips one, and the last resort is the first region the account can use.
 */
export function deduceRegion(args: {
	readonly provider: CloudProviderSlug;
	readonly scanRegion: string | null;
	readonly projects: readonly ExistingProject[];
	readonly timeZone: string;
	readonly account?: AccountRegions | null;
}): { region: string; reason: RegionReason } {
	const { provider, scanRegion, projects, timeZone, account } = args;
	const known = REGION_LABELS[provider] ?? {};
	// A region the account cannot use, or one the cloud's project template cannot plan
	// (lib/projects/region-problem.ts), is never the start.
	const creatable = creatableRegions(provider);
	const blocked = new Set([
		...(account?.unavailable ?? []),
		...Object.keys(known).filter((r) => creatable !== null && !creatable.includes(r)),
	]);
	const usable = (r: string | null | undefined): r is string => !!r && Object.hasOwn(known, r) && !blocked.has(r);
	if (usable(scanRegion)) return { region: scanRegion, reason: "scan" };
	if (usable(account?.homeRegion)) return { region: account.homeRegion, reason: "account" };
	const used = mostCommon(
		projects.filter((p) => p.cloud_provider === provider && usable(p.region)).map((p) => p.region),
	);
	if (used !== null) return { region: used, reason: "projects" };
	const group = regionGroupForTimeZone(timeZone);
	const near = group === null ? null : regionInGroup(provider, group, blocked);
	if (usable(near)) return { region: near, reason: "location" };
	if (usable(DEFAULT_REGION[provider])) return { region: DEFAULT_REGION[provider], reason: "default" };
	const first = Object.keys(known).find((r) => !blocked.has(r));
	return { region: first ?? DEFAULT_REGION[provider], reason: "default" };
}

/** The repository's name from its URL (`github.com/acme/api.git` → `api`), or `null`. */
export function repoName(url: string | null | undefined): string | null {
	if (!url) return null;
	const last = url.replace(/\/+$/, "").split("/").pop() ?? "";
	const name = last.replace(/\.git$/, "");
	return name === "" ? null : name;
}

/**
 * The project name to start with: the scan's, else the repository's, else `my-first-project` for
 * an org with no project yet and `my-project` otherwise — made free against the org's names.
 */
export function deduceName(args: {
	readonly scanName: string | null;
	readonly repoUrl: string | null;
	readonly existingNames: readonly string[];
}): string {
	const { scanName, repoUrl, existingNames } = args;
	const base =
		(scanName && scanName.trim()) ||
		repoName(repoUrl) ||
		(existingNames.length === 0 ? "my-first-project" : "my-project");
	return pickFreeProjectName(base, [...existingNames]);
}
