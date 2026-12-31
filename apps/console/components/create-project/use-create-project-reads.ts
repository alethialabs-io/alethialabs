// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

"use client";

import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { useDebouncedValue } from "@/hooks/use-debounced-value";
import { orpc } from "@/lib/rpc/client";
import type { ProposalChange, ProposalView } from "@/lib/proposals/contract";
import type { ProviderComparison } from "@/lib/scanner/compare";
import { isScanJobId } from "./scan-job-id";

// THE CREATE FLOW'S READS (#6131), over the read router's `projects.*` procedures
// (lib/rpc/procedures/projects.ts), and the proposal domain's `proposals.*` (GIT-A2). The `/~/new`
// route prefetches the first-paint ones on the server (`linkedGitProviders`, and for a `?scan=` link
// that scan's status), so these hooks find their data in the hydrated cache and fetch nothing on mount.

/** The caller's linked git providers — the import panel's first paint (F034). */
export function useLinkedGitProviders() {
	return useQuery(orpc.projects.linkedGitProviders.queryOptions());
}

/**
 * Where one added repository's scan is (GIT-A2): still running (`jobStatus` null until the status has
 * been read), scanned, failed (a scan job that ended without a digest — never "scanning" forever),
 * gone (`NOT_FOUND`: a job that does not exist, is not a scan, or is not the reader's), or a read that
 * failed (`ERROR`, distinct from all of those — RUBRIC B4).
 *
 * A running or failed scan also carries the repository it is of (`repoUrl`, `ref`) when its job names
 * one, so a row a `?scan=` link handed the screen can be named and scanned again.
 */
export type RepoScan =
	| { status: "SCANNING"; jobStatus: string | null; repoUrl?: string; ref?: string; startedAt?: string }
	| { status: "SCANNED"; repoUrl?: string; ref?: string; seconds?: number; found?: number; services?: string[] }
	| { status: "FAILED"; jobStatus: string; repoUrl?: string; ref?: string; reason?: string }
	| { status: "NOT_FOUND" }
	| { status: "ERROR" };

/**
 * Job states a scan does not come back from without a digest. SUCCESS is one: a job that ended
 * successfully and left no digest has no result to come, so it is failed, not "scanning" forever.
 */
const TERMINAL_WITHOUT_DIGEST = new Set(["SUCCESS", "FAILED", "CANCELLED"]);

/** A status answer still waiting on a digest, with the repository its job names when it names one. */
type PendingAnswer = {
	status: "PENDING";
	jobStatus: string;
	repoUrl?: string | null;
	ref?: string | null;
	startedAt?: string | null;
	reason?: string | null;
};

/** A finished scan's answer: how long it took, what it found and a monorepo's services. */
type ScannedAnswer = {
	status: "SCANNED";
	repoUrl?: string | null;
	ref?: string | null;
	seconds?: number | null;
	found?: number;
	services?: string[];
};

/** One status answer as a {@link RepoScan}; a field the answer leaves out stays out. */
function repoScanOf(answer: { status: "NOT_FOUND" } | PendingAnswer | ScannedAnswer): RepoScan {
	if (answer.status === "NOT_FOUND") return { status: "NOT_FOUND" };
	if (answer.status === "SCANNED") {
		return {
			status: "SCANNED",
			...(answer.repoUrl ? { repoUrl: answer.repoUrl } : {}),
			...(answer.ref ? { ref: answer.ref } : {}),
			...(typeof answer.seconds === "number" ? { seconds: answer.seconds } : {}),
			...(typeof answer.found === "number" ? { found: answer.found } : {}),
			...(answer.services && answer.services.length > 0 ? { services: answer.services } : {}),
		};
	}
	const repo = {
		...(answer.repoUrl ? { repoUrl: answer.repoUrl } : {}),
		...(answer.ref ? { ref: answer.ref } : {}),
	};
	return TERMINAL_WITHOUT_DIGEST.has(answer.jobStatus)
		? { status: "FAILED", jobStatus: answer.jobStatus, ...repo, ...(answer.reason ? { reason: answer.reason } : {}) }
		: { status: "SCANNING", jobStatus: answer.jobStatus, ...repo, ...(answer.startedAt ? { startedAt: answer.startedAt } : {}) };
}

/**
 * Every added repository's scan, live: one cheap STATUS read per scan, each riding the `jobs` topic
 * (lib/query/topics.ts), so a row learns its scan finished within a second of the runner writing it —
 * no poll. What a scan FOUND is not read here: that is the one proposal for all of them
 * ({@link useScansProposal}). A value that cannot be a job id is `NOT_FOUND` without a read.
 */
export function useRepoScans(jobIds: readonly string[]): {
	scans: ReadonlyMap<string, RepoScan>;
	retry: (jobId: string) => void;
} {
	const reads = useQueries({
		queries: jobIds.map((jobId) => ({
			...orpc.projects.scanStatus.queryOptions({ input: { jobId } }),
			enabled: isScanJobId(jobId),
		})),
	});
	const scans = new Map<string, RepoScan>();
	jobIds.forEach((jobId, i) => {
		const read = reads[i];
		if (!isScanJobId(jobId)) scans.set(jobId, { status: "NOT_FOUND" });
		else if (read?.isError) scans.set(jobId, { status: "ERROR" });
		else if (read?.data) scans.set(jobId, repoScanOf(read.data));
		else scans.set(jobId, { status: "SCANNING", jobStatus: null });
	});
	const retry = (jobId: string) => {
		const read = reads[jobIds.indexOf(jobId)];
		if (read?.isError) void read.refetch();
	};
	return { scans, retry };
}

/**
 * The ONE proposal for every added repository (`proposals.fromScans`): asked only once every scan has
 * finished (`enabled`), because its first read then runs a model inference per repository (and meters
 * it) and stores the answer. Never asked again for that set: once a ready or failed answer is cached
 * its observer is disabled, and a disabled query is not active, so the realtime resync after a
 * reconnect (which refetches every ACTIVE query whatever its staleTime) does not re-read the scans'
 * digests. `undefined` while it is being read or not asked; null when a scan is not the reader's.
 */
export function useScansProposal(jobIds: readonly string[], enabled: boolean): ProposalView | null | undefined {
	const options = orpc.proposals.fromScans.queryOptions({ input: { jobIds: [...jobIds].sort() } });
	const queryClient = useQueryClient();
	const cached = queryClient.getQueryData(options.queryKey);
	const settled = cached !== undefined && cached?.state !== "scanning";
	const query = useQuery({
		...options,
		enabled: enabled && jobIds.length > 0 && !settled,
		staleTime: Number.POSITIVE_INFINITY,
		refetchOnWindowFocus: false,
	});
	if (!enabled || jobIds.length === 0) return undefined;
	return query.data ?? (settled ? cached : undefined);
}

/** The scans' list-price comparison, as the Estimate shows it with no account chosen. */
export type ScansComparison =
	| { status: "PRICING" }
	| { status: "ERROR" }
	| { status: "READY"; comparison: ProviderComparison };

/**
 * What the scanned stack would cost on each offered cloud, from list prices (`proposals.compare`).
 * Asked only with no account chosen and the proposal ready (`enabled`): an account has its own price.
 */
export function useScansComparison(jobIds: readonly string[], enabled: boolean): ScansComparison {
	const query = useQuery({
		...orpc.proposals.compare.queryOptions({ input: { jobIds: [...jobIds].sort() } }),
		enabled: enabled && jobIds.length > 0,
		staleTime: Number.POSITIVE_INFINITY,
		refetchOnWindowFocus: false,
	});
	if (query.isError) return { status: "ERROR" };
	if (!query.data) return { status: "PRICING" };
	return query.data.status === "READY" ? query.data : { status: "ERROR" };
}

/** One account's price for the proposal, as the Cloud row and the Estimate show it. */
export type AccountPrice =
	| { status: "PRICING" }
	| {
			status: "PRICED";
			monthly: number | null;
			basis: "live" | "fallback" | null;
			/** The proposal's changes as this account would shape and price them. */
			changes: readonly ProposalChange[];
	  }
	| { status: "REFUSED"; reason: "not_found" | "not_ready" | "unusable_identity" }
	| { status: "ERROR" };

/** Where one account would place the proposal: the account, and the region it is priced in. */
export interface PricedPlacement {
	readonly identityId: string;
	readonly region: string;
}

/**
 * What the proposal would cost on each account (`proposals.price`), keyed by account id: a read per
 * account that prices again and never scans again, and never places the proposal there — only the
 * account the person keeps is placed, on Create. Nothing is read without a proposal id.
 */
export function useAccountPrices(
	proposalId: string | null,
	placements: readonly PricedPlacement[],
): ReadonlyMap<string, AccountPrice> {
	const reads = useQueries({
		queries: placements.map((p) => ({
			...orpc.proposals.price.queryOptions({
				input: { proposal_id: proposalId ?? "", identity_id: p.identityId, region: p.region },
			}),
			enabled: proposalId !== null,
			staleTime: Number.POSITIVE_INFINITY,
		})),
	});
	const prices = new Map<string, AccountPrice>();
	if (proposalId === null) return prices;
	placements.forEach((p, i) => {
		const read = reads[i];
		const answer = read?.data;
		if (read?.isError) prices.set(p.identityId, { status: "ERROR" });
		else if (!answer) prices.set(p.identityId, { status: "PRICING" });
		else if (answer.ok)
			prices.set(p.identityId, {
				status: "PRICED",
				monthly: answer.monthly,
				basis: answer.basis,
				changes: answer.changes,
			});
		else prices.set(p.identityId, { status: "REFUSED", reason: answer.reason });
	});
	return prices;
}

/**
 * Whether the org can still take `name` (F035), checked while the user types: debounced, and only
 * for a name the client-side rules already accept (`enabled`). `availability` is only ever the
 * answer for the name currently in the field — an answer for what was typed a moment ago is not
 * shown as if it were about this one.
 */
export function useNameAvailability(name: string, enabled: boolean, frozen = false) {
	const wanted = name.trim();
	const debounced = useDebouncedValue(wanted, 300);
	const settled = debounced === wanted;
	const query = useQuery({
		...orpc.projects.nameAvailability.queryOptions({ input: { name: debounced } }),
		// Frozen while a create is in flight: the answer it had stays, and nothing asks again, so the
		// project this very create just made is never read back as "already exists".
		enabled: enabled && !frozen && debounced.length > 0,
	});
	const current = enabled && settled && query.data ? query.data : undefined;
	return {
		availability: current,
		checking: enabled && !frozen && wanted.length > 0 && (!settled || query.isFetching),
		// The check itself failed for this name: said, so a missing "taken" is not read as "free".
		failed: enabled && settled && query.isError,
	};
}
