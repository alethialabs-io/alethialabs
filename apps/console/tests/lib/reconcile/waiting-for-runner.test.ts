// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// "Waiting for a runner" (lib/reconcile/waiting-for-runner.ts): a lifecycle job stuck QUEUED with no
// live runner raises one alert per org and pool; an open alert whose pool has nothing stuck resolves.
// The two reads are the db's `execute` (stuck jobs, then open alerts), stubbed in that order.

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/alerts/emit", () => ({ emitAlertEventSafe: vi.fn() }));
vi.mock("@/lib/alerts/lifecycle", () => ({
	resolveAlert: vi.fn(async () => ({ resolved: [{ id: "a" }], deliveries: 0 })),
}));

import { emitAlertEventSafe } from "@/lib/alerts/emit";
import { resolveAlert } from "@/lib/alerts/lifecycle";
import {
	reconcileWaitingForRunner,
	WAITING_FOR_RUNNER_KEY,
	waitingPoolSubject,
} from "@/lib/reconcile/waiting-for-runner";

const job = (over: Record<string, unknown> = {}) => ({
	job_id: "j1",
	job_type: "DEPLOY",
	org_id: "o1",
	project_id: "p1",
	environment_id: "e1",
	cloud_identity_id: "ci-1",
	provider: "aws",
	queued_minutes: 22,
	...over,
});

/** A db whose first execute returns the stuck jobs and the second the open alerts. */
function db(waiting: unknown[], open: unknown[]) {
	return { execute: vi.fn().mockResolvedValueOnce(waiting).mockResolvedValueOnce(open) } as never;
}

beforeEach(() => vi.clearAllMocks());

describe("waitingPoolSubject", () => {
	it("groups by cloud identity, then provider, then the org", () => {
		expect(waitingPoolSubject({ cloud_identity_id: "ci", provider: "aws" })).toBe("identity:ci");
		expect(waitingPoolSubject({ cloud_identity_id: null, provider: "gcp" })).toBe("provider:gcp");
		expect(waitingPoolSubject({ cloud_identity_id: null, provider: null })).toBe("pool:org");
	});
});

describe("reconcileWaitingForRunner", () => {
	it("raises one alert per org and pool, naming how many jobs wait", async () => {
		const out = await reconcileWaitingForRunner(
			db([job(), job({ job_id: "j2", environment_id: "e2" }), job({ job_id: "j3", org_id: "o2" })], []),
		);
		expect(out).toEqual({ raised: 2, resolved: 0 });
		expect(emitAlertEventSafe).toHaveBeenCalledWith(
			"o1",
			WAITING_FOR_RUNNER_KEY,
			expect.objectContaining({
				title: "2 jobs are waiting for a runner",
				subject_key: "identity:ci-1",
				job_id: "j1",
				environment_id: "e1",
				severity: "warning",
			}),
		);
		expect(emitAlertEventSafe).toHaveBeenCalledWith(
			"o2",
			WAITING_FOR_RUNNER_KEY,
			expect.objectContaining({ title: "A DEPLOY job is waiting for a runner" }),
		);
	});

	it("an alert already open for the pool is not raised again every tick", async () => {
		const out = await reconcileWaitingForRunner(db([job()], [{ org_id: "o1", subject_key: "identity:ci-1" }]));
		expect(out).toEqual({ raised: 0, resolved: 0 });
		expect(emitAlertEventSafe).not.toHaveBeenCalled();
		expect(resolveAlert).not.toHaveBeenCalled();
	});

	it("resolves an open alert once nothing in its pool waits (claimed, cancelled or expired)", async () => {
		const out = await reconcileWaitingForRunner(db([], [{ org_id: "o1", subject_key: "identity:ci-1" }]));
		expect(out).toEqual({ raised: 0, resolved: 1 });
		expect(resolveAlert).toHaveBeenCalledWith("o1", WAITING_FOR_RUNNER_KEY, "identity:ci-1");
	});
});
