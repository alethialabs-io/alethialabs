// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The supervised reconcile loop host (lib/reconcile/loop.ts). Like the recovery loop it's a
// setInterval host, so we capture the tick via a stubbed setInterval and drive it directly — asserting
// the idempotency + DB-URL guards, and that one tick fans out to each reconciler (isolated per task).

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({ getServiceDb: vi.fn(() => ({})) }));
const { sweep } = vi.hoisted(() => ({ sweep: vi.fn(async () => ({ retried: 0, paged: 0 })) }));
vi.mock("@/lib/billing/factura/register", () => ({}));
vi.mock("@/lib/billing/invoice-documents", () => ({ getInvoiceDocuments: () => ({ sweep }) }));
vi.mock("@/lib/billing/paddle/overage-sweeper", () => ({
	paddleOverageSweepEnabled: vi.fn(() => false),
	runPaddleOverageSweep: vi.fn(async () => ({
		postedCharges: 0,
		reconciledCharges: 0,
		waivedCharges: 0,
		failedCharges: 0,
		unconfirmedCharges: 0,
		skippedSubscriptions: 0,
	})),
}));
vi.mock("@/lib/billing/events/backfill", () => ({
	paddleTransactionBackfillEnabled: vi.fn(() => false),
	runPaddleTransactionBackfill: vi.fn(async () => ({ applied: 0, ignored: 0, refused: 0, deferred: 0, unreadable: 0 })),
}));
vi.mock("@/lib/billing/trial/notices", () => ({
	runTrialNoticeSweep: vi.fn(async () => ({ endingSent: 0, endedSent: 0, noRecipient: 0, claimLost: 0, failed: 0 })),
}));
vi.mock("@/lib/gifts/notices", () => ({
	runCreditNoticeSweep: vi.fn(async () => ({ endingFirstWritten: 0, ending1dWritten: 0, endedWritten: 0, droppedToHobby: 0 })),
}));
vi.mock("@/lib/enterprise-plan/sweep", () => ({
	runEnterpriseSweep: vi.fn(async () => ({
		contractsStarted: 0,
		contractsWaitingOnPro: 0,
		pilotsEnded: 0,
		pilotsReturned: 0,
		contractEndNotices: 0,
		contractsLapsed: 0,
	})),
}));
vi.mock("@/lib/gifts/notice-sender", () => ({
	runCreditNoticeSend: vi.fn(async () => ({
		sent: 0,
		noOrg: 0,
		noRecipients: 0,
		notOwed: 0,
		malformed: 0,
		heldElsewhere: 0,
		sendErrors: 0,
	})),
}));
vi.mock("@/lib/reconcile/converge", () => ({ convergeEnvStatuses: vi.fn(async () => ({ converged: 0, candidates: 0 })) }));
vi.mock("@/lib/reconcile/reap", () => ({ reapExpiredEphemeralEnvs: vi.fn(async () => ({ reaped: 0, expired: 0 })) }));
vi.mock("@/lib/drift/dispatch", () => ({ sweepDriftSchedule: vi.fn(async () => ({ enqueued: 0 })) }));
vi.mock("@/lib/probes/dispatch", () => ({ sweepProbeSchedule: vi.fn(async () => ({ enqueued: 0 })) }));
vi.mock("@/lib/reconcile/ai-holds", () => ({ releaseStrandedAiHolds: vi.fn(async () => ({ released: 0 })) }));
vi.mock("@/lib/kubeconfig-mint/sweep", () => ({
	sweepExpiredKubeconfigMints: vi.fn(async () => ({ expired: 0, cancelledJobs: 0, deleted: 0 })),
}));
vi.mock("@/lib/alerts/gitops-credential-alerts", () => ({ sweepSilentRefreshers: vi.fn(async () => 0) }));
vi.mock("@/lib/alerts/rule-stats", () => ({ checkNoisyRules: vi.fn(async () => 0) }));
vi.mock("@/lib/cloud-providers/reverify-sweep", () => ({ sweepCloudReverify: vi.fn(async () => ({ reverified: 0, failing: 0 })) }));
vi.mock("@/lib/connectors/pairing-sweep", () => ({
	sweepExpiredPairings: vi.fn(async () => ({ deleted: 0 })),
}));
vi.mock("@/lib/proposals/describe-sweep", () => ({
	DESCRIBED_PROPOSAL_SWEEP_MINUTES: 60,
	sweepUnattachedDescribedProposals: vi.fn(async () => ({ deleted: 0 })),
}));
vi.mock("@/lib/rate-limit", () => ({
	sweepExpiredRateLimitBuckets: vi.fn(async () => ({ deleted: 0 })),
}));
vi.mock("@/lib/elench/drafts-sweep", () => ({
	sweepElenchDrafts: vi.fn(async () => ({ settled: 0, settleFailed: 0, discardedDeleted: 0, staleDeleted: 0 })),
}));
vi.mock("@/lib/reconcile/state-locks", () => ({
	releaseCancelledStateLocks: vi.fn(async () => ({ jobs: 0, released: 0 })),
}));
vi.mock("@/lib/authz/tuple-repair", () => ({
	drainTupleRepairs: vi.fn(async () => ({ repaired: 0, failed: 0, parked: 0, alerted: 0 })),
}));
// Off unless an operator switches it on (ALETHIA_TUPLE_ORPHAN_SWEEP), so it is not in the fan-out.
vi.mock("@/lib/authz/orphan-tuple-sweep", () => ({
	orphanSweepMode: vi.fn(() => "off"),
	runOrphanTupleSweep: vi.fn(async () => ({ candidates: 0, deleted: 0, capped: 0 })),
}));
vi.mock("@/lib/reconcile/gc", () => ({
	gcJobLogs: vi.fn(async () => ({ deleted: 0 })),
	gcFleetActions: vi.fn(async () => ({ deleted: 0 })),
	gcAuthzActivityLog: vi.fn(async () => ({ deleted: 0 })),
	gcSupportCases: vi.fn(async () => ({ deleted: 0, filesDeleted: 0, storageFailed: 0 })),
}));

import {
	__resetLoopHeartbeats,
	getLoopHeartbeats,
} from "@/lib/observability/heartbeats";
import { sweepCloudReverify } from "@/lib/cloud-providers/reverify-sweep";
import { convergeEnvStatuses } from "@/lib/reconcile/converge";
import { sweepDriftSchedule } from "@/lib/drift/dispatch";
import { paddleTransactionBackfillEnabled, runPaddleTransactionBackfill } from "@/lib/billing/events/backfill";
import { paddleOverageSweepEnabled, runPaddleOverageSweep } from "@/lib/billing/paddle/overage-sweeper";
import { runTrialNoticeSweep } from "@/lib/billing/trial/notices";
import { runCreditNoticeSend } from "@/lib/gifts/notice-sender";
import { runEnterpriseSweep } from "@/lib/enterprise-plan/sweep";
import { runCreditNoticeSweep } from "@/lib/gifts/notices";
import { sweepElenchDrafts } from "@/lib/elench/drafts-sweep";
import { sweepExpiredKubeconfigMints } from "@/lib/kubeconfig-mint/sweep";
import { sweepProbeSchedule } from "@/lib/probes/dispatch";
import { drainTupleRepairs } from "@/lib/authz/tuple-repair";
import { orphanSweepMode, runOrphanTupleSweep } from "@/lib/authz/orphan-tuple-sweep";
import { sweepExpiredRateLimitBuckets } from "@/lib/rate-limit";
import { releaseStrandedAiHolds } from "@/lib/reconcile/ai-holds";
import { gcAuthzActivityLog, gcFleetActions, gcJobLogs } from "@/lib/reconcile/gc";
import { __resetHeartbeats, getHeartbeats } from "@/lib/reconcile/heartbeat";
import { startReconcileLoop, tick } from "@/lib/reconcile/loop";
import { reapExpiredEphemeralEnvs } from "@/lib/reconcile/reap";
import { releaseCancelledStateLocks } from "@/lib/reconcile/state-locks";

const G = globalThis as unknown as { __alethiaReconcileLoop?: unknown };
const ORIGINAL_URL = process.env.ALETHIA_DATABASE_URL;

let intervalCalls: number;
beforeEach(() => {
	vi.clearAllMocks();
	__resetHeartbeats();
	__resetLoopHeartbeats();
	delete G.__alethiaReconcileLoop;
	process.env.ALETHIA_DATABASE_URL = "postgres://x";
	intervalCalls = 0;
	vi.stubGlobal("setInterval", () => {
		intervalCalls++;
		return 1 as unknown as ReturnType<typeof setInterval>;
	});
});
afterEach(() => {
	vi.unstubAllGlobals();
	if (ORIGINAL_URL === undefined) delete process.env.ALETHIA_DATABASE_URL;
	else process.env.ALETHIA_DATABASE_URL = ORIGINAL_URL;
});

describe("startReconcileLoop — guards", () => {
	it("registers exactly one interval and is idempotent across calls", () => {
		startReconcileLoop();
		startReconcileLoop();
		expect(intervalCalls).toBe(1);
	});

	it("does nothing without a database URL configured", () => {
		delete process.env.ALETHIA_DATABASE_URL;
		startReconcileLoop();
		expect(intervalCalls).toBe(0);
	});
});

describe("tick — the invoice document sweep through the port (#7369, #7972)", () => {
	const ORIGINAL_KEY = process.env.STRIPE_SECRET_KEY;
	afterEach(() => {
		if (ORIGINAL_KEY === undefined) delete process.env.STRIPE_SECRET_KEY;
		else process.env.STRIPE_SECRET_KEY = ORIGINAL_KEY;
	});

	it("never runs on a console without Stripe configured", async () => {
		delete process.env.STRIPE_SECRET_KEY;
		await tick(new Date());
		expect(sweep).not.toHaveBeenCalled();
		expect(getHeartbeats().map((h) => h.task)).not.toContain("factura-sweep");
	});

	it("runs under its own heartbeat when Stripe is configured, then waits an hour", async () => {
		process.env.STRIPE_SECRET_KEY = "sk_test_loop";
		// `runTask` stamps lastRunAt from the wall clock, so the ticks are offsets from now.
		const t0 = new Date();
		await tick(t0);
		expect(sweep).toHaveBeenCalledTimes(1);
		expect(sweep).toHaveBeenCalledWith(t0);
		expect(getHeartbeats().map((h) => h.task)).toContain("factura-sweep");

		sweep.mockClear();
		await tick(new Date(t0.getTime() + 30 * 60_000));
		expect(sweep).not.toHaveBeenCalled();
		await tick(new Date(t0.getTime() + 61 * 60_000));
		expect(sweep).toHaveBeenCalledTimes(1);
	});
});

describe("tick — the Paddle overage sweep (L5)", () => {
	it("never runs while the flag is off", async () => {
		vi.mocked(paddleOverageSweepEnabled).mockReturnValue(false);
		await tick(new Date());
		expect(runPaddleOverageSweep).not.toHaveBeenCalled();
		expect(getHeartbeats().map((h) => h.task)).not.toContain("paddle-overage-sweep");
	});

	it("runs under its own heartbeat when enabled, then waits 15 minutes", async () => {
		vi.mocked(paddleOverageSweepEnabled).mockReturnValue(true);
		const t0 = new Date();
		await tick(t0);
		expect(runPaddleOverageSweep).toHaveBeenCalledWith(t0);
		expect(getHeartbeats().map((h) => h.task)).toContain("paddle-overage-sweep");
		vi.mocked(runPaddleOverageSweep).mockClear();
		await tick(new Date(t0.getTime() + 10 * 60_000));
		expect(runPaddleOverageSweep).not.toHaveBeenCalled();
		await tick(new Date(t0.getTime() + 16 * 60_000));
		expect(runPaddleOverageSweep).toHaveBeenCalledTimes(1);
		vi.mocked(paddleOverageSweepEnabled).mockReturnValue(false);
	});
});

describe("tick — the Paddle transaction backfill (#7672)", () => {
	it("never runs while the flag is off", async () => {
		vi.mocked(paddleTransactionBackfillEnabled).mockReturnValue(false);
		await tick(new Date());
		expect(runPaddleTransactionBackfill).not.toHaveBeenCalled();
		expect(getHeartbeats().map((h) => h.task)).not.toContain("paddle-transaction-backfill");
	});

	it("runs under its own heartbeat when enabled, then waits a day", async () => {
		vi.mocked(paddleTransactionBackfillEnabled).mockReturnValue(true);
		const t0 = new Date();
		await tick(t0);
		expect(runPaddleTransactionBackfill).toHaveBeenCalledTimes(1);
		expect(getHeartbeats().map((h) => h.task)).toContain("paddle-transaction-backfill");
		vi.mocked(runPaddleTransactionBackfill).mockClear();
		await tick(new Date(t0.getTime() + 23 * 60 * 60_000));
		expect(runPaddleTransactionBackfill).not.toHaveBeenCalled();
		await tick(new Date(t0.getTime() + 25 * 60 * 60_000));
		expect(runPaddleTransactionBackfill).toHaveBeenCalledTimes(1);
		vi.mocked(paddleTransactionBackfillEnabled).mockReturnValue(false);
	});
});

describe("tick — the tuple-repair queue (lib/authz/tuple-repair.ts)", () => {
	it("drains under its own heartbeat, then waits a minute", async () => {
		const t0 = new Date();
		await tick(t0);
		expect(drainTupleRepairs).toHaveBeenCalledTimes(1);
		expect(getHeartbeats().map((h) => h.task)).toContain("tuple-repair");
		vi.mocked(drainTupleRepairs).mockClear();
		await tick(new Date(t0.getTime() + 30_000));
		expect(drainTupleRepairs).not.toHaveBeenCalled();
		await tick(new Date(t0.getTime() + 61_000));
		expect(drainTupleRepairs).toHaveBeenCalledTimes(1);
	});
});

describe("tick — the orphan tuple sweep (lib/authz/orphan-tuple-sweep.ts)", () => {
	it("never runs while it is off", async () => {
		await tick(new Date());
		expect(runOrphanTupleSweep).not.toHaveBeenCalled();
	});

	it("runs under its own heartbeat when switched on, then waits a day", async () => {
		vi.mocked(orphanSweepMode).mockReturnValue("count");
		try {
			const t0 = new Date();
			await tick(t0);
			expect(runOrphanTupleSweep).toHaveBeenCalledTimes(1);
			expect(getHeartbeats().map((h) => h.task)).toContain("tuple-orphan-sweep");
			vi.mocked(runOrphanTupleSweep).mockClear();
			await tick(new Date(t0.getTime() + 60 * 60_000));
			expect(runOrphanTupleSweep).not.toHaveBeenCalled();
			await tick(new Date(t0.getTime() + 25 * 60 * 60_000));
			expect(runOrphanTupleSweep).toHaveBeenCalledTimes(1);
		} finally {
			vi.mocked(orphanSweepMode).mockReturnValue("off");
		}
	});
});

describe("tick — the local-trial notice sweep", () => {
	it("runs under its own heartbeat, then waits an hour", async () => {
		const t0 = new Date();
		await tick(t0);
		expect(runTrialNoticeSweep).toHaveBeenCalledWith(t0);
		expect(getHeartbeats().map((h) => h.task)).toContain("trial-notice-sweep");
		vi.mocked(runTrialNoticeSweep).mockClear();
		await tick(new Date(t0.getTime() + 30 * 60_000));
		expect(runTrialNoticeSweep).not.toHaveBeenCalled();
		await tick(new Date(t0.getTime() + 61 * 60_000));
		expect(runTrialNoticeSweep).toHaveBeenCalledTimes(1);
	});
});

describe("tick — the gifted-credit notice sweep", () => {
	it("runs under its own heartbeat, then waits an hour", async () => {
		const t0 = new Date();
		await tick(t0);
		expect(runCreditNoticeSweep).toHaveBeenCalledWith(t0);
		expect(getHeartbeats().map((h) => h.task)).toContain("credit-notice-sweep");
		vi.mocked(runCreditNoticeSweep).mockClear();
		await tick(new Date(t0.getTime() + 30 * 60_000));
		expect(runCreditNoticeSweep).not.toHaveBeenCalled();
		await tick(new Date(t0.getTime() + 61 * 60_000));
		expect(runCreditNoticeSweep).toHaveBeenCalledTimes(1);
	});
});

describe("tick — the gift notice sender", () => {
	it("delivers the outbox under its own heartbeat, then waits ten minutes", async () => {
		const t0 = new Date();
		await tick(t0);
		expect(runCreditNoticeSend).toHaveBeenCalledWith(t0);
		expect(getHeartbeats().map((h) => h.task)).toContain("credit-notice-send");
		vi.mocked(runCreditNoticeSend).mockClear();
		await tick(new Date(t0.getTime() + 5 * 60_000));
		expect(runCreditNoticeSend).not.toHaveBeenCalled();
		await tick(new Date(t0.getTime() + 11 * 60_000));
		expect(runCreditNoticeSend).toHaveBeenCalledTimes(1);
	});
});

describe("tick — fan-out", () => {
	it("runs every reconciler on a fresh (all-due) tick", async () => {
		await tick(new Date());
		expect(convergeEnvStatuses).toHaveBeenCalledTimes(1);
		expect(reapExpiredEphemeralEnvs).toHaveBeenCalledTimes(1);
		expect(sweepDriftSchedule).toHaveBeenCalledTimes(1);
		expect(sweepProbeSchedule).toHaveBeenCalledTimes(1);
		expect(gcJobLogs).toHaveBeenCalledTimes(1);
		expect(gcFleetActions).toHaveBeenCalledTimes(1);
		expect(gcAuthzActivityLog).toHaveBeenCalledTimes(1);
		expect(releaseStrandedAiHolds).toHaveBeenCalledTimes(1);
		expect(sweepExpiredKubeconfigMints).toHaveBeenCalledTimes(1);
		expect(sweepExpiredRateLimitBuckets).toHaveBeenCalledTimes(1);
		expect(sweepElenchDrafts).toHaveBeenCalledTimes(1);
		expect(releaseCancelledStateLocks).toHaveBeenCalledTimes(1);
		expect(runTrialNoticeSweep).toHaveBeenCalledTimes(1);
		expect(runCreditNoticeSweep).toHaveBeenCalledTimes(1);
		expect(runCreditNoticeSend).toHaveBeenCalledTimes(1);
		expect(runEnterpriseSweep).toHaveBeenCalledTimes(1);
		expect(sweepCloudReverify).toHaveBeenCalledTimes(1);
		// Each ran under a heartbeat.
		const tasks = getHeartbeats().map((h) => h.task).sort();
		expect(tasks).toEqual([
			"alerts-noisy-rules",
			"cloud-reverify",
			"connector-pairing-sweep",
			"credit-notice-send",
			"credit-notice-sweep",
			"described-proposal-sweep",
			"drift-schedule",
			"elench-drafts-sweep",
			"enterprise-sweep",
			"env-convergence",
			"ephemeral-reaper",
			"gc-authz-activity",
			"gc-fleet-actions",
			"gc-job-logs",
			"gc-support-cases",
			"gitops-refresher-silence",
			"kubeconfig-mint-sweep",
			"probe-schedule",
			"rate-limit-sweep",
			"release-ai-holds",
			"release-cancelled-state-locks",
			"trial-notice-sweep",
			"tuple-repair",
		]);
	});

	it("a throwing reconciler is isolated — its siblings still run", async () => {
		vi.mocked(convergeEnvStatuses).mockRejectedValueOnce(new Error("converge boom"));
		await expect(tick(new Date())).resolves.toBeUndefined();
		expect(reapExpiredEphemeralEnvs).toHaveBeenCalledTimes(1);
		expect(gcJobLogs).toHaveBeenCalledTimes(1);
		const conv = getHeartbeats().find((h) => h.task === "env-convergence");
		expect(conv?.failures).toBe(1);
		expect(conv?.lastError).toBe("converge boom");
	});

	it("gates cold reconcilers by their interval (a re-tick 90s later skips the GCs)", async () => {
		// runTask stamps lastRunAt off the real wall clock, and isDue compares the passed `now`
		// against it — so drive both off Date.now() to keep the two clocks aligned.
		await tick(new Date());
		vi.clearAllMocks();
		// 90s later: convergence + reaper (1m) are due again, but probe (2m) + drift (5m) + GC (15m) are not.
		await tick(new Date(Date.now() + 90_000));
		expect(convergeEnvStatuses).toHaveBeenCalledTimes(1);
		expect(reapExpiredEphemeralEnvs).toHaveBeenCalledTimes(1);
		// The mint sweep is hot (1m) too: an uncollected ciphertext must not outlive its window by more.
		expect(sweepExpiredKubeconfigMints).toHaveBeenCalledTimes(1);
		// So is the cancelled-lock release (1m): its gap is added to the drain window a DESTROY waits.
		expect(releaseCancelledStateLocks).toHaveBeenCalledTimes(1);
		expect(sweepProbeSchedule).not.toHaveBeenCalled();
		expect(sweepDriftSchedule).not.toHaveBeenCalled();
		// The rate-limit sweep (5m) only bounds dead rows, so it is not hot.
		expect(sweepExpiredRateLimitBuckets).not.toHaveBeenCalled();
		expect(gcJobLogs).not.toHaveBeenCalled();
		expect(gcFleetActions).not.toHaveBeenCalled();
		// Draft retention is counted in days: the sweep is daily.
		expect(sweepElenchDrafts).not.toHaveBeenCalled();
	});

	it("runs the drafts sweep again only once a day has passed", async () => {
		await tick(new Date());
		vi.clearAllMocks();
		await tick(new Date(Date.now() + 23 * 60 * 60_000));
		expect(sweepElenchDrafts).not.toHaveBeenCalled();
		await tick(new Date(Date.now() + 24 * 60 * 60_000 + 1_000));
		expect(sweepElenchDrafts).toHaveBeenCalledTimes(1);
	});

	it("keeps the loop DEGRADED across not-due ticks while a cold task stays in failed state", async () => {
		// gc-job-logs (15m) fails on its due tick → it's in a FAILED STATE (last run errored).
		vi.mocked(gcJobLogs).mockRejectedValueOnce(new Error("gc boom"));
		await tick(new Date());
		let loop = getLoopHeartbeats().find((l) => l.id === "reconcile");
		expect(loop?.lastError).toContain("gc-job-logs");
		const failuresAfterFirst = loop?.failures ?? 0;
		expect(failuresAfterFirst).toBeGreaterThan(0);

		// 90s later: GC (15m) is NOT due, so it doesn't re-run — but it's still in a failed state.
		// The loop must STAY degraded (the tick re-throws off the latched failure), NOT re-stamp healthy.
		vi.clearAllMocks();
		await tick(new Date(Date.now() + 90_000));
		expect(gcJobLogs).not.toHaveBeenCalled(); // proves it's the LATCH, not a re-run failing again
		loop = getLoopHeartbeats().find((l) => l.id === "reconcile");
		expect(loop?.lastError).toContain("gc-job-logs");
		expect(loop?.failures).toBeGreaterThan(failuresAfterFirst);
	});
});
