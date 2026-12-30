// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The two repository-scan ceilings of the abuse table (lib/abuse/limits.ts, rows
// `scans_per_org_daily` and `repository_size_mb`), enforced where a scan is queued
// (app/server/actions/scanner.ts `queueRepoScan`). The numbers come from that table and nowhere
// else, so the docs limits page and this refusal state the same ceiling.
//
// Both are cost guards, not security controls, and both say so in how they fail: a count that
// cannot be read, or a repository host that does not report a size, admits the scan rather than
// wedging the import flow. The count's failure raises the platform's fail-open alert, as the free
// job quota's does; an unknown size is logged.

import "server-only";
import { and, count, eq, gte } from "drizzle-orm";
import { githubReadTokenForOrg } from "@/lib/git/runtime-token";
import { getValidProviderToken } from "@/app/server/actions/identities";
import { abuseLimit } from "@/lib/abuse/limits";
import { COST_GUARD_FAILED_OPEN_EVENT, raisePlatformAbuseAlert } from "@/lib/abuse/platform-alert";
import { getOrgBilling } from "@/lib/billing/queries";
import { UsageLimitError } from "@/lib/billing/usage-guard";
import { getServiceDb } from "@/lib/db";
import { jobs } from "@/lib/db/schema";
import { log } from "@/lib/observability/log";

/** Thrown when a repository is larger than the scan ceiling; the message states both sizes. */
export class RepositoryTooLargeError extends Error {
	/** Builds the refusal from the repository's size and the ceiling, both in megabytes. */
	constructor(
		readonly sizeMb: number,
		readonly limitMb: number,
	) {
		super(`This repository is ${sizeMb} MB, and a scan reads repositories of up to ${limitMb} MB.`);
		this.name = "RepositoryTooLargeError";
	}
}

/** 00:00 UTC of the day `now` falls in: the `utc-day` window's start. */
export function utcDayStart(now: Date): Date {
	return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}

/** The scans a Hobby organization has queued since 00:00 UTC. Throws when the count cannot be read. */
async function scansToday(orgId: string, now: Date): Promise<number> {
	const [row] = await getServiceDb()
		.select({ c: count() })
		.from(jobs)
		.where(and(eq(jobs.org_id, orgId), eq(jobs.job_type, "ANALYZE_REPO"), gte(jobs.created_at, utcDayStart(now))));
	return Number(row?.c ?? 0);
}

/** How many scans a Hobby organization has left today, out of its daily ceiling. */
export interface ScanAllowance {
	left: number;
	cap: number;
}

/**
 * The scans a Hobby organization has left today, for the create page to show before anyone picks a
 * repository. `null` when nothing is counted (a paid plan) and when the count cannot be read: the
 * page then says nothing, and the scan itself is still checked by {@link assertScanQuotaAllowed}.
 */
export async function readScanAllowance(orgId: string, now: Date = new Date()): Promise<ScanAllowance | null> {
	const billing = await getOrgBilling(orgId).catch(() => null);
	if ((billing?.plan ?? "community") !== "community") return null;
	const cap = abuseLimit("scans_per_org_daily");
	try {
		return { left: Math.max(0, cap - (await scansToday(orgId, now))), cap };
	} catch (err) {
		log.warn("scan allowance not read", { err });
		return null;
	}
}

/**
 * Refuses a new scan when a Hobby organization has already queued `scans_per_org_daily` scans
 * since 00:00 UTC. Paid organizations are not counted here. Throws {@link UsageLimitError}
 * (upgradable).
 */
export async function assertScanQuotaAllowed(orgId: string, now: Date = new Date()): Promise<void> {
	const billing = await getOrgBilling(orgId).catch(() => null);
	if ((billing?.plan ?? "community") !== "community") return;

	const cap = abuseLimit("scans_per_org_daily");
	let used: number;
	try {
		used = await scansToday(orgId, now);
	} catch (err) {
		raisePlatformAbuseAlert({
			event: COST_GUARD_FAILED_OPEN_EVENT,
			subject: "scans_per_org_daily",
			title: "Daily scan count check failed open",
			summary: `The daily repository scan ceiling could not count an organization's scans, so a scan was admitted without the ${cap}-a-day cap. Error: ${err instanceof Error ? err.message : String(err)}`,
			severity: "critical",
		});
		return;
	}
	if (used < cap) return;
	throw new UsageLimitError(
		`The Hobby plan allows ${cap} repository scans per day. You've reached it — scans open again at 00:00 UTC, or upgrade to remove the limit.`,
		true,
	);
}

/** Reads a numeric field from a parsed JSON body, or null. */
function numberAt(body: unknown, ...path: string[]): number | null {
	let at: unknown = body;
	for (const key of path) {
		if (typeof at !== "object" || at === null) return null;
		at = Reflect.get(at, key);
	}
	return typeof at === "number" && Number.isFinite(at) ? at : null;
}

/** GETs a JSON document with an optional bearer token and a short timeout; null on any failure. */
async function getJson(url: string, token: string | null): Promise<unknown> {
	try {
		const res = await fetch(url, {
			headers: { Accept: "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
			signal: AbortSignal.timeout(5000),
		});
		return res.ok ? await res.json() : null;
	} catch {
		return null;
	}
}

/**
 * The token a github.com size read is asked with: a read-only installation token when an
 * installation of `orgId` lists the repository, else none, which still answers for a public one. A
 * person's OAuth token is never used to read a GitHub repository (#8231).
 */
async function githubReadToken(orgId: string, repoUrl: string): Promise<string | null> {
	try {
		const installed = await githubReadTokenForOrg(orgId, repoUrl);
		return installed.kind === "token" ? installed.token : null;
	} catch {
		return null;
	}
}

/**
 * The size of a repository in megabytes, as its host reports it: github.com (`size`, KiB),
 * gitlab.com (`statistics.repository_size`, bytes) and bitbucket.org (`size`, bytes). GitHub is asked
 * with the org's App installation token for the repository when it has one; GitLab and Bitbucket
 * with the person's linked token for that host when there is one. Null for any other host, or when
 * the host does not answer.
 */
export async function repositorySizeMb(repoUrl: string, orgId: string): Promise<number | null> {
	let url: URL;
	try {
		url = new URL(repoUrl);
	} catch {
		return null;
	}
	const path = url.pathname.replace(/^\/+|\/+$/g, "").replace(/\.git$/, "");
	if (path === "") return null;
	const host = url.hostname.toLowerCase();
	if (host === "github.com") {
		const kib = numberAt(await getJson(`https://api.github.com/repos/${path}`, await githubReadToken(orgId, repoUrl)), "size");
		return kib === null ? null : Math.ceil(kib / 1024);
	}
	if (host === "gitlab.com") {
		const bytes = numberAt(
			await getJson(
				`https://gitlab.com/api/v4/projects/${encodeURIComponent(path)}?statistics=true`,
				await getValidProviderToken("gitlab"),
			),
			"statistics",
			"repository_size",
		);
		return bytes === null ? null : Math.ceil(bytes / (1024 * 1024));
	}
	if (host === "bitbucket.org") {
		const bytes = numberAt(
			await getJson(`https://api.bitbucket.org/2.0/repositories/${path}`, await getValidProviderToken("bitbucket")),
			"size",
		);
		return bytes === null ? null : Math.ceil(bytes / (1024 * 1024));
	}
	return null;
}

/**
 * Refuses a repository larger than `repository_size_mb`. A size the host does not report admits the
 * scan (see the file comment) and is logged, so how often the ceiling could not be applied is known.
 */
export async function assertRepositorySizeAllowed(
	repoUrl: string,
	orgId: string,
	sizeOf: (url: string, orgId: string) => Promise<number | null> = repositorySizeMb,
): Promise<void> {
	const limit = abuseLimit("repository_size_mb");
	const size = await sizeOf(repoUrl, orgId);
	if (size === null) {
		log.info("repository size unknown; scan admitted without the size ceiling", { limit_mb: limit });
		return;
	}
	if (size > limit) throw new RepositoryTooLargeError(size, limit);
}
