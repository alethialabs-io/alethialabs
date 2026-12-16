// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// POST /api/runners/heartbeat answers with the jobs the runner must stop (#9468). The list is
// lib/jobs/runner-stop.ts's — its cancelled jobs AND the jobs recovery failed under it — under the
// field name every deployed runner already acts on (`cancelled_job_ids`), asked for the authenticated
// runner only. Which rows that query returns is proven against real Postgres in
// tests/integration/recovery-failed-live-runner.test.ts; this file holds the route to it.

import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextResponse } from "next/server";

const verifyRunnerToken = vi.fn();
vi.mock("@/lib/runners/auth", () => ({
	verifyRunnerToken: (req: Request) => verifyRunnerToken(req),
}));

const execute = vi.fn();
const db = { execute: (...a: unknown[]) => execute(...a) };
vi.mock("@/lib/db", () => ({ getServiceDb: () => db }));

const jobsRunnerMustStop = vi.fn();
vi.mock("@/lib/jobs/runner-stop", () => ({
	jobsRunnerMustStop: (...a: unknown[]) => jobsRunnerMustStop(...a),
}));

vi.mock("@/lib/observability/log", () => ({ log: { error: vi.fn() } }));

import { POST } from "@/app/api/runners/heartbeat/route";

/** A heartbeat request with the given JSON body. */
function heartbeat(body: unknown = {}): Request {
	return new Request("https://console.local/api/runners/heartbeat", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(body),
	});
}

describe("POST /api/runners/heartbeat — the jobs the runner must stop", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		verifyRunnerToken.mockResolvedValue({ runnerId: "runner-1", tokenHash: "hash-1", operator: "managed", error: null });
		execute.mockResolvedValue([]);
	});

	it("returns every job the stop list names — a cancelled one and a recovery-failed one alike — for the authenticated runner", async () => {
		jobsRunnerMustStop.mockResolvedValue(["job-cancelled", "job-recovery-failed"]);
		const res = await POST(heartbeat({ version: "1.2.3" }));
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ success: true, cancelled_job_ids: ["job-cancelled", "job-recovery-failed"] });
		expect(jobsRunnerMustStop).toHaveBeenCalledTimes(1);
		expect(jobsRunnerMustStop).toHaveBeenCalledWith(db, "runner-1");
		// The heartbeat itself is recorded before the list is read.
		expect(execute).toHaveBeenCalledTimes(1);
	});

	it("answers an empty list when there is nothing to stop", async () => {
		jobsRunnerMustStop.mockResolvedValue([]);
		const res = await POST(heartbeat());
		expect(await res.json()).toEqual({ success: true, cancelled_job_ids: [] });
	});

	it("refuses an unauthenticated runner before reading anything", async () => {
		verifyRunnerToken.mockResolvedValue({
			runnerId: "",
			tokenHash: "",
			operator: "",
			error: NextResponse.json({ error: "Invalid runner ID or token" }, { status: 401 }),
		});
		const res = await POST(heartbeat());
		expect(res.status).toBe(401);
		expect(execute).not.toHaveBeenCalled();
		expect(jobsRunnerMustStop).not.toHaveBeenCalled();
	});

	it("fails the heartbeat with a 500 when the stop list cannot be read, rather than answering an empty one", async () => {
		jobsRunnerMustStop.mockRejectedValue(new Error("db down"));
		const res = await POST(heartbeat());
		expect(res.status).toBe(500);
	});
});
