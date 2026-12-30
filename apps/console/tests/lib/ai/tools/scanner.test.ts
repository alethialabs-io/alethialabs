// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Why `compare_providers` (lib/ai/tools/scanner.ts) has no comparison: only a scan still running is
// "not ready". A finished scan with no verified cloud account, a scan that ended without a result and
// a scan the caller cannot see each say so, because an agent told to wait for one of them loops.

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/app/server/actions/audit", () => ({ queueAudit: vi.fn() }));
vi.mock("@/app/server/actions/scanner", () => ({ scanRepo: vi.fn() }));
vi.mock("@/lib/rpc/procedures/projects", () => ({ readScanProposal: vi.fn() }));
vi.mock("@/lib/scanner/compare", () => ({ compareProviders: vi.fn() }));

import { runInAppTool } from "@/lib/ai/mcp/in-app";
import { scannerTools } from "@/lib/ai/tools/scanner";
import { readScanProposal } from "@/lib/rpc/procedures/projects";
import { compareProviders } from "@/lib/scanner/compare";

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
		[{ status: "NEEDS_SETUP", needsIdentity: true }, "cloud_account_required"],
	] as const)("answers %o as %s", async (scan, reason) => {
		vi.mocked(readScanProposal).mockResolvedValue(scan);
		expect(await compare()).toMatchObject({ reason, error: expect.any(String) });
		expect(compareProviders).not.toHaveBeenCalled();
	});

	it("does not say a finished scan is unfinished", async () => {
		vi.mocked(readScanProposal).mockResolvedValue({ status: "NEEDS_SETUP", needsIdentity: true });
		expect(await compare()).toMatchObject({ error: expect.stringMatching(/has finished.*cloud account/) });
	});
});
