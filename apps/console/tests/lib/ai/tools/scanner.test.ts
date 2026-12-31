// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Why `compare_providers` (lib/ai/tools/scanner.ts) has no comparison: only a scan still running is
// "not ready". A scan that ended without a result and a scan the caller cannot see each say so, because an agent told to wait for one of them loops.

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/app/server/actions/audit", () => ({ queueAudit: vi.fn() }));
vi.mock("@/app/server/actions/scanner", () => ({ scanRepo: vi.fn() }));
vi.mock("@/lib/rpc/procedures/projects", () => ({ readScanProposal: vi.fn() }));
vi.mock("@/lib/proposals/server", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/proposals/server")>()),
	compareScanCosts: vi.fn(),
}));

import { runInAppTool } from "@/lib/ai/mcp/in-app";
import { scannerTools } from "@/lib/ai/tools/scanner";
import { compareScanCosts } from "@/lib/proposals/server";

/** Runs the in-app `compare_providers` tool for one scan. */
function compare() {
	return runInAppTool("compare_providers", scannerTools().compare_providers, { jobId: "scan-1" });
}

beforeEach(() => vi.clearAllMocks());

describe("compare_providers without a comparison", () => {
	it.each([
		[{ status: "NOT_FOUND" }, "scan_not_found"],
		[{ status: "PENDING", jobStatus: "QUEUED" }, "scan_not_ready"],
		[{ status: "PENDING", jobStatus: "PROCESSING" }, "scan_not_ready"],
		[{ status: "PENDING", jobStatus: "FAILED" }, "scan_failed"],
		[{ status: "PENDING", jobStatus: "CANCELLED" }, "scan_failed"],
	] as const)("answers %o as %s", async (scan, reason) => {
		vi.mocked(compareScanCosts).mockResolvedValue(scan);
		expect(await compare()).toMatchObject({ reason, error: expect.any(String) });
	});

	it("compares a finished scan and never asks for a cloud account", async () => {
		vi.mocked(compareScanCosts).mockResolvedValue({ status: "READY", comparison: { ranked: [], notEstimated: [] } });
		expect(await compare()).toMatchObject({ basis: "list_price_estimate", costs: [], not_estimated: [] });
	});
});
