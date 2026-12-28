// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The approvals route's prefetch hands the first paint the request the pane opens on, not only the
// rail (RUBRIC B1): a link that names a request gets that request's read and its plan's result, and a
// bare link gets the FIRST row's, which the wide layout opens on its own. The read router is faked at
// `serverOrpc()`; what is asserted is the set of reads made.

import { QueryClient } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ParamReader } from "@/lib/query/filter-url-codec";
import type { FakeCall, FakeHandler } from "@/tests/helpers/fake-orpc";

const h = vi.hoisted(() => ({
	handlers: {} as Record<string, FakeHandler>,
	calls: [] as FakeCall[],
}));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/rpc/server", async () => {
	const { fakeOrpc } = await import("@/tests/helpers/fake-orpc");
	const { orpc } = fakeOrpc(h.handlers, h.calls);
	return { serverOrpc: () => orpc };
});

import { prefetchApprovalsRoute } from "@/components/approvals/approvals-prefetch";

const FIRST = "11111111-1111-4111-8111-111111111111";
const NAMED = "22222222-2222-4222-8222-222222222222";
const PLAN = "33333333-3333-4333-8333-333333333333";
const CHANGE = "44444444-4444-4444-8444-444444444444";

/** A ParamReader over a plain record. */
function reader(params: Record<string, string>): ParamReader {
	return { get: (name: string) => params[name] ?? null };
}

/** A query client that retries without waiting. */
function client(): QueryClient {
	return new QueryClient({ defaultOptions: { queries: { retryDelay: 0 } } });
}

/** The paths read, in order, without duplicates. */
function paths(): string[] {
	return [...new Set(h.calls.map((c) => c.path))];
}

/** Every input one path was read with. */
function inputsOf(path: string): unknown[] {
	return h.calls.filter((c) => c.path === path).map((c) => c.input);
}

beforeEach(() => {
	h.calls.length = 0;
	for (const k of Object.keys(h.handlers)) delete h.handlers[k];
	h.handlers["approvals.inbox"] = async () => ({ rows: [{ kind: "approval", id: FIRST }], nextCursor: null });
	h.handlers["approvals.get"] = async () => ({ approval: { plan_job_id: PLAN } });
	h.handlers["jobs.planResult"] = async () => ({});
	h.handlers["approvals.accessChanges.get"] = async () => ({});
});

describe("prefetchApprovalsRoute", () => {
	it("reads the first row's request and its plan for a link that names none", async () => {
		await prefetchApprovalsRoute(client(), reader({}));
		expect(paths()).toEqual(["approvals.inbox", "approvals.get", "jobs.planResult"]);
		expect(inputsOf("approvals.get")).toEqual([{ id: FIRST }]);
		expect(inputsOf("jobs.planResult")).toEqual([{ id: PLAN }]);
	});

	it("reads the named request and not the first row when the link names one", async () => {
		await prefetchApprovalsRoute(client(), reader({ selected: NAMED }));
		expect(inputsOf("approvals.get")).toEqual([{ id: NAMED }]);
		expect(inputsOf("jobs.planResult")).toEqual([{ id: PLAN }]);
	});

	it("reads an access change when the first row is one", async () => {
		h.handlers["approvals.inbox"] = async () => ({ rows: [{ kind: "access", id: CHANGE }], nextCursor: null });
		await prefetchApprovalsRoute(client(), reader({}));
		expect(inputsOf("approvals.accessChanges.get")).toEqual([{ id: CHANGE }]);
		expect(inputsOf("approvals.get")).toEqual([]);
	});

	it("reads no request when the inbox is empty or its read failed", async () => {
		h.handlers["approvals.inbox"] = async () => ({ rows: [], nextCursor: null });
		await prefetchApprovalsRoute(client(), reader({}));
		expect(paths()).toEqual(["approvals.inbox"]);
		h.calls.length = 0;
		h.handlers["approvals.inbox"] = async () => {
			throw new Error("down");
		};
		await prefetchApprovalsRoute(client(), reader({}));
		expect(paths()).toEqual(["approvals.inbox"]);
	});

	it("reads no plan when the request's read failed", async () => {
		h.handlers["approvals.get"] = async () => {
			throw new Error("down");
		};
		await prefetchApprovalsRoute(client(), reader({}));
		expect(inputsOf("jobs.planResult")).toEqual([]);
	});
});
