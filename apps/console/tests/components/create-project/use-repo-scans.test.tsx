// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// #6131, then #6873 (GIT-A2): the create screen's scans, read from the cache instead of polled. Since
// A2 an import is a LIST of repositories, so each row follows its own scan's status read, and what
// the scans FOUND is one proposal for all of them, read once every scan has finished. What each hook
// answers for each thing its reads can hold — and, as important, that a scan job which ENDED without
// a digest is "failed", not "scanning…" forever, and that an answered proposal is never read again
// (its first ready read runs a model inference per repository).
//
// The cache is seeded the way the route's prefetch seeds it, with `staleTime: Infinity` so nothing
// refetches: every answer here comes from the seeded entries alone (RUBRIC B1).

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it } from "vitest";
import {
	useAccountPrices,
	useNameAvailability,
	useRepoScans,
	useScansProposal,
} from "@/components/create-project/use-create-project-reads";
import { TOPIC_KEYS } from "@/lib/query/topics";
import { createCoalescer } from "@/lib/realtime/client/coalescer";
import { orpc } from "@/lib/rpc/client";

const JOB = "00000000-0000-4000-8000-0000000000aa";
const JOB_WEB = "00000000-0000-4000-8000-0000000000bb";
const PROPOSAL = "00000000-0000-4000-8000-0000000000cc";
const ACCOUNT = "00000000-0000-4000-8000-0000000000dd";

/** A client that never refetches on its own. */
function client(): QueryClient {
	return new QueryClient({ defaultOptions: { queries: { staleTime: Number.POSITIVE_INFINITY, retry: false } } });
}

/** Seeds one scan's status read. */
function seedStatus(c: QueryClient, jobId: string, status: unknown) {
	c.setQueryData([...orpc.projects.scanStatus.queryKey({ input: { jobId } })], status);
}

/** Renders `hook` over `c`. */
function over<T>(c: QueryClient, hook: () => T) {
	const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={c}>{children}</QueryClientProvider>;
	return renderHook(hook, { wrapper });
}

describe("useRepoScans — each row's scan", () => {
	it("answers each row from its own status read", () => {
		const c = client();
		seedStatus(c, JOB, { status: "SCANNED" });
		seedStatus(c, JOB_WEB, { status: "PENDING", jobStatus: "PROCESSING" });
		const { scans } = over(c, () => useRepoScans([JOB, JOB_WEB])).result.current;
		expect(scans.get(JOB)).toEqual({ status: "SCANNED" });
		expect(scans.get(JOB_WEB)).toEqual({ status: "SCANNING", jobStatus: "PROCESSING" });
	});

	it.each(["FAILED", "CANCELLED"])("a scan job that ended %s without a digest is FAILED, not scanning", (jobStatus) => {
		const c = client();
		seedStatus(c, JOB, { status: "PENDING", jobStatus });
		expect(over(c, () => useRepoScans([JOB])).result.current.scans.get(JOB)).toEqual({ status: "FAILED", jobStatus });
	});

	it("a scan job that SUCCEEDED without a digest is FAILED too: it has no result to come, so never scanning forever", () => {
		const c = client();
		seedStatus(c, JOB, { status: "PENDING", jobStatus: "SUCCESS", repoUrl: null, ref: null });
		expect(over(c, () => useRepoScans([JOB])).result.current.scans.get(JOB)).toEqual({
			status: "FAILED",
			jobStatus: "SUCCESS",
		});
	});

	it("a running or failed scan carries the repository its job names, so a linked row can be named and scanned again", () => {
		const c = client();
		seedStatus(c, JOB, { status: "PENDING", jobStatus: "FAILED", repoUrl: "https://github.com/acme/shop-api", ref: "main" });
		seedStatus(c, JOB_WEB, { status: "PENDING", jobStatus: "QUEUED", repoUrl: "https://github.com/acme/shop-web", ref: null });
		const { scans } = over(c, () => useRepoScans([JOB, JOB_WEB])).result.current;
		expect(scans.get(JOB)).toEqual({
			status: "FAILED",
			jobStatus: "FAILED",
			repoUrl: "https://github.com/acme/shop-api",
			ref: "main",
		});
		expect(scans.get(JOB_WEB)).toEqual({ status: "SCANNING", jobStatus: "QUEUED", repoUrl: "https://github.com/acme/shop-web" });
	});

	it("carries when a running scan started, why a failed one stopped and what a finished one found", () => {
		const c = client();
		seedStatus(c, JOB, { status: "PENDING", jobStatus: "PROCESSING", repoUrl: null, ref: null, startedAt: "2026-12-30T10:00:00Z", reason: null });
		seedStatus(c, JOB_WEB, { status: "PENDING", jobStatus: "FAILED", repoUrl: null, ref: null, startedAt: null, reason: "clone failed (403)" });
		const first = over(c, () => useRepoScans([JOB, JOB_WEB])).result.current.scans;
		expect(first.get(JOB)).toEqual({ status: "SCANNING", jobStatus: "PROCESSING", startedAt: "2026-12-30T10:00:00Z" });
		expect(first.get(JOB_WEB)).toEqual({ status: "FAILED", jobStatus: "FAILED", reason: "clone failed (403)" });
		seedStatus(c, JOB, { status: "SCANNED", seconds: 38, found: 3, services: ["services/api", "services/web"] });
		seedStatus(c, JOB_WEB, { status: "SCANNED", seconds: null, found: 0, services: [] });
		const second = over(c, () => useRepoScans([JOB, JOB_WEB])).result.current.scans;
		expect(second.get(JOB)).toEqual({ status: "SCANNED", seconds: 38, found: 3, services: ["services/api", "services/web"] });
		expect(second.get(JOB_WEB)).toEqual({ status: "SCANNED", found: 0 });
	});

	it("a scan the reader cannot see is NOT_FOUND, and a value that cannot be a job id is too, without a read", () => {
		const c = client();
		seedStatus(c, JOB, { status: "NOT_FOUND" });
		const { scans } = over(c, () => useRepoScans([JOB, "not-a-uuid"])).result.current;
		expect(scans.get(JOB)).toEqual({ status: "NOT_FOUND" });
		expect(scans.get("not-a-uuid")).toEqual({ status: "NOT_FOUND" });
	});

	it("a status not read yet is scanning, with no job state", () => {
		expect(over(client(), () => useRepoScans([JOB])).result.current.scans.get(JOB)).toEqual({
			status: "SCANNING",
			jobStatus: null,
		});
	});
});

describe("useScansProposal — one proposal, read once", () => {
	it("is not asked while a scan runs", () => {
		expect(over(client(), () => useScansProposal([JOB], false)).result.current).toBeUndefined();
	});

	it("a realtime RESYNC refetches the scans' status but never an answered proposal", async () => {
		const c = client();
		seedStatus(c, JOB, { status: "SCANNED" });
		seedStatus(c, JOB_WEB, { status: "SCANNED" });
		const proposalKey = [...orpc.proposals.fromScans.queryKey({ input: { jobIds: [JOB, JOB_WEB] } })];
		c.setQueryData(proposalKey, { state: "failed", proposal_id: PROPOSAL, origin: "scan", failure: "no" });
		const statusHash = c.getQueryCache().find({ queryKey: [...orpc.projects.scanStatus.queryKey({ input: { jobId: JOB } })] })?.queryHash;
		const proposalHash = c.getQueryCache().find({ queryKey: proposalKey })?.queryHash;
		const fetches: string[] = [];
		c.getQueryCache().subscribe((event) => {
			if (event.type === "updated" && event.action.type === "fetch") fetches.push(event.query.queryHash);
		});
		// The rows in the order they were added; the proposal is keyed on the sorted set.
		const view = over(c, () => {
			useRepoScans([JOB_WEB, JOB]);
			return useScansProposal([JOB_WEB, JOB], true);
		});
		expect(view.result.current).toMatchObject({ state: "failed", proposal_id: PROPOSAL });

		// What a reconnect does (lib/realtime/client/runtime.ts → coalescer.resync → flushAll):
		// invalidate EVERY query and refetch the active ones, whatever their staleTime.
		const coalescer = createCoalescer({ queryClient: c, topicKeys: TOPIC_KEYS, isVisible: () => true, random: () => 0 });
		await act(async () => {
			coalescer.resync();
			await new Promise((resolve) => setTimeout(resolve, 10));
		});
		coalescer.dispose();

		expect(fetches).toContain(statusHash);
		expect(fetches).not.toContain(proposalHash);
	});
});

describe("useAccountPrices — a price per account", () => {
	it("reads nothing without a proposal", () => {
		const prices = over(client(), () => useAccountPrices(null, [{ identityId: ACCOUNT, region: "eu-central-1" }])).result.current;
		expect(prices.size).toBe(0);
	});

	it("answers each account's price, its refusal, or that it is still pricing", () => {
		const c = client();
		const OTHER = "00000000-0000-4000-8000-0000000000ee";
		const THIRD = "00000000-0000-4000-8000-0000000000ff";
		c.setQueryData([...orpc.proposals.price.queryKey({ input: { proposal_id: PROPOSAL, identity_id: ACCOUNT, region: "eu-central-1" } })], {
			ok: true,
			placement: { identity_id: ACCOUNT, provider: "aws", region: "eu-central-1" },
			monthly: 212,
			basis: "live",
			changes: [],
		});
		c.setQueryData([...orpc.proposals.price.queryKey({ input: { proposal_id: PROPOSAL, identity_id: OTHER, region: "eu-central-1" } })], {
			ok: false,
			reason: "unusable_identity",
		});
		const prices = over(c, () =>
			useAccountPrices(PROPOSAL, [
				{ identityId: ACCOUNT, region: "eu-central-1" },
				{ identityId: OTHER, region: "eu-central-1" },
				{ identityId: THIRD, region: "eu-central-1" },
			]),
		).result.current;
		expect(prices.get(ACCOUNT)).toEqual({ status: "PRICED", monthly: 212, basis: "live", changes: [] });
		expect(prices.get(OTHER)).toEqual({ status: "REFUSED", reason: "unusable_identity" });
		expect(prices.get(THIRD)).toEqual({ status: "PRICING" });
	});
});

describe("useNameAvailability — frozen while a create is in flight", () => {
	it("keeps the answer it had, and does not read the name again", async () => {
		const c = new QueryClient({ defaultOptions: { queries: { staleTime: 0, retry: false } } });
		const key = [...orpc.projects.nameAvailability.queryKey({ input: { name: "checkout" } })];
		c.setQueryData(key, { available: true, slug: "checkout" });
		const hook = over(c, () => useNameAvailability("checkout", true, true));
		// The create just made "checkout": the cache is told the name is now taken, as an invalidation
		// would learn it. A frozen check neither refetches nor shows "taken".
		await act(async () => {
			await c.invalidateQueries({ queryKey: key });
		});
		expect(hook.result.current.availability).toEqual({ available: true, slug: "checkout" });
		expect(hook.result.current.checking).toBe(false);
		expect(c.getQueryState(key)?.fetchStatus).toBe("idle");
	});
});
