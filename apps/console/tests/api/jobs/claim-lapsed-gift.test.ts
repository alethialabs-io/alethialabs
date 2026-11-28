// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// #8089: an organization's own runners are part of Pro. After its gifted plan ended with nothing
// after it, they take no new jobs (gift-design SPEC §4) — which is what the Runners page's
// "NO NEW JOBS" says — so the claim makes no claim at all. A managed runner, a personal workspace's
// runner, an org that is not lapsed and a self-managed instance claim as before.

import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
	runner: { cloud_identity_id: null, org_id: "org-1", user_id: "user-1", operator: "self" },
	lapsed: true,
	mode: "hosted",
	execute: vi.fn(),
}));

vi.mock("@/lib/runners/auth", () => ({
	verifyRunnerToken: async () => ({ runnerId: "runner-1", tokenHash: "hash", error: null }),
}));
vi.mock("@/lib/runners/snapshot-sig", () => ({ verifySnapshot: () => true }));
vi.mock("@/lib/connectors/health", () => ({ markFailed: vi.fn() }));
vi.mock("@/lib/observability/metrics", () => ({ recordClaimLatency: vi.fn() }));
vi.mock("@/lib/observability/trace", () => ({ markJobSpan: vi.fn() }));
vi.mock("@/lib/crypto/secrets", () => ({ decryptSecret: vi.fn() }));
vi.mock("@/lib/billing/config", () => ({ deploymentMode: () => h.mode }));
vi.mock("@/lib/gifts/read-only", () => ({ isGiftLapsedOrg: async () => h.lapsed }));
vi.mock("@/lib/observability/log", () => {
	const l = { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn(), child: () => l };
	return { log: l };
});
vi.mock("@/lib/db", () => ({
	getServiceDb: () => ({
		execute: h.execute,
		select: () => ({ from: () => ({ where: () => ({ limit: async () => [h.runner] }) }) }),
	}),
}));

import { POST } from "@/app/api/jobs/claim/route";

/** Claims as runner-1 and answers the parsed body. */
async function claim(): Promise<unknown> {
	const res = await POST(new Request("https://c.test/api/jobs/claim", { method: "POST" }));
	return res.json();
}

beforeEach(() => {
	h.runner = { cloud_identity_id: null, org_id: "org-1", user_id: "user-1", operator: "self" };
	h.lapsed = true;
	h.mode = "hosted";
	h.execute.mockReset();
	// Nothing queued: the route answers `{ job: null }` straight after the claim.
	h.execute.mockResolvedValue([]);
});

describe("POST /api/jobs/claim for a lapsed gift's own runner", () => {
	it("claims nothing: the runner takes no new jobs", async () => {
		expect(await claim()).toEqual({ job: null });
		expect(h.execute).not.toHaveBeenCalled();
	});

	it("claims as before once the org is not lapsed", async () => {
		h.lapsed = false;
		await claim();
		expect(h.execute).toHaveBeenCalledTimes(1);
	});

	it("leaves a managed runner and a personal workspace's runner alone", async () => {
		h.runner = { ...h.runner, operator: "managed" };
		await claim();
		h.runner = { cloud_identity_id: null, org_id: "user-1", user_id: "user-1", operator: "self" };
		await claim();
		expect(h.execute).toHaveBeenCalledTimes(2);
	});

	it("does not apply to a self-managed instance, which has no gifts", async () => {
		h.mode = "self-managed";
		await claim();
		expect(h.execute).toHaveBeenCalledTimes(1);
	});
});
