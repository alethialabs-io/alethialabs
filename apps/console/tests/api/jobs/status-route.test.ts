// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// Pins the orphan-risk signal on PUT /api/jobs/[id]/status: a FAILED terminal caused by a
// NON-cancel mid-apply interruption (the runner's 2h deadline or a shutdown-drain SIGKILL)
// arrives with execution_metadata.orphan_risk===true, and the route must raise the distinct
// `system.project.orphan_risk` critical alert (mirroring the CANCELLED path). A plain FAILED
// without that flag must NOT raise it (no over-alerting).

import { inspect } from "node:util";
import { NextResponse } from "next/server";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// The alert lifecycle the route drives on a job's end (lib/alerts/*): stubbed, asserted elsewhere.
// The failure alert itself stays real (the FAILED tests below read what it emits); its environment
// read is answered at once.
vi.mock("@/lib/alerts/job-failure", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/alerts/job-failure")>()),
	resolveJobSuccess: vi.fn(),
	resolveEnvironmentDestroyed: vi.fn(),
}));
vi.mock("@/lib/alerts/context", () => ({ environmentFacts: vi.fn(async () => null) }));
vi.mock("@/lib/alerts/drift-alerts", () => ({ applyDriftScan: vi.fn() }));
vi.mock("@/lib/alerts/lifecycle", () => ({ resolveAlertSafe: vi.fn() }));
vi.mock("@/lib/billing/runner-minutes-alert", () => ({ checkRunnerMinutesThreshold: vi.fn(async () => undefined) }));

const verifyRunnerToken = vi.fn();
vi.mock("@/lib/runners/auth", () => ({
	verifyRunnerToken: (req: Request) => verifyRunnerToken(req),
}));

// Better Auth 1.7's Drizzle adapter inspects the database shape as soon as the auth module loads.
// Keep the cold-import stub structurally valid; individual tests replace it with mockDb below.
vi.mock("@/lib/db", () => ({
	getServiceDb: vi.fn(() => ({ _: { schema: {}, fullSchema: {} } })),
}));
import { getServiceDb } from "@/lib/db";

const emitAlertEventSafe = vi.fn();
vi.mock("@/lib/alerts/emit", () => ({
	emitAlertEventSafe: (...args: unknown[]) => emitAlertEventSafe(...args),
}));

vi.mock("@/lib/billing/meter", () => ({
	reportJobUsageOnce: vi.fn().mockResolvedValue(undefined),
}));

const captureServer = vi.fn();
vi.mock("@/lib/analytics/server", () => ({
	captureServer: (...args: unknown[]) => captureServer(...args),
}));

// #841 split drift: mock the drift-storage + heal seams so the DETECT_DRIFT branch can be asserted
// without a real DB insert (the mockDb stub has no `insert`). Best-effort callers are `.catch()`ed.
const recordDriftPosture = vi.fn().mockResolvedValue(undefined);
const recordFabricDriftPosture = vi.fn().mockResolvedValue(undefined);
vi.mock("@/lib/drift/posture", () => ({
	recordDriftPosture: (...a: unknown[]) => recordDriftPosture(...a),
	recordFabricDriftPosture: (...a: unknown[]) => recordFabricDriftPosture(...a),
}));
const maybeAutoHeal = vi.fn().mockResolvedValue(undefined);
vi.mock("@/lib/reconcile/auto-heal", () => ({
	maybeAutoHeal: (...a: unknown[]) => maybeAutoHeal(...a),
}));
// #6736: the missing-cluster notifier is its own subject (tests/lib/clusters/missing.test.ts); here
// only its seam — read the baseline before the scan lands, notify after it — is asserted.
const BEFORE = { kind: "reported", observedAt: null, source: "deploy", fresh: true };
const observationBeforeReading = vi.fn();
const notifyIfClusterNewlyMissing = vi.fn();
vi.mock("@/lib/clusters/missing", () => ({
	observationBeforeReading: (...a: unknown[]) => observationBeforeReading(...a),
	notifyIfClusterNewlyMissing: (...a: unknown[]) => notifyIfClusterNewlyMissing(...a),
}));

// #10688: the outcome row's writer stays REAL (tests/lib/events/job-outcome.test.ts holds its row and its
// idempotency); here it is spied so what the route HANDS it can be asserted.
vi.mock("@/lib/events/job-outcome", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@/lib/events/job-outcome")>();
	return { ...actual, recordJobOutcome: vi.fn(async () => null) };
});
import { recordJobOutcome } from "@/lib/events/job-outcome";

/**
 * Builds a drizzle-ish stub: `execute()` resolves the update_job_status RPC row, and the
 * select chain resolves the re-SELECTed job row the route reads execution_metadata from.
 * Returns the captured `execute` args so tests can assert on what reached the RPC.
 */
function mockDb(applied: boolean, job: Record<string, unknown> | undefined) {
	const executeCalls: unknown[] = [];
	const updateSets: unknown[] = [];
	const db: Record<string, unknown> = {};
	const updateChain = {
		set: (payload: unknown) => {
			updateSets.push(payload);
			return updateChain;
		},
		where: () => Promise.resolve([]),
	};
	Object.assign(db, {
		execute: (q: unknown) => {
			executeCalls.push(q);
			return Promise.resolve([{ applied }]);
		},
		update: () => updateChain,
		select: () => db,
		from: () => db,
		where: () => db,
		limit: () => Promise.resolve(job ? [job] : []),
	});
	vi.mocked(getServiceDb).mockReturnValue(db as never);
	return { executeCalls, updateSets };
}

// The route pulls in a large module graph (every finalize* action), and importing it cold takes
// seconds. `put()` imports it lazily, so that cost landed inside whichever test called it first and
// was charged against the default 5s test timeout — which the file exceeded under full-suite parallel
// load, failing "propagates the 401" for reasons that had nothing to do with the assertion. Warm the
// module once here, outside any test's budget.
beforeAll(async () => {
	await import("@/app/api/jobs/[id]/status/route");
}, 60_000);

/** Invokes the PUT route with a JSON body. */
async function put(jobId: string, body: unknown) {
	const { PUT } = await import("@/app/api/jobs/[id]/status/route");
	return PUT(
		new Request(`https://console.local/api/jobs/${jobId}/status`, {
			method: "PUT",
			body: JSON.stringify(body),
		}),
		{ params: Promise.resolve({ id: jobId }) },
	);
}

/** A DEPLOY job with no environment_id, so env/promotion side-effects are skipped. */
function deployJob(
	execution_metadata: Record<string, unknown> | null,
): Record<string, unknown> {
	return {
		job_type: "DEPLOY",
		project_id: "proj-1",
		environment_id: null,
		org_id: "org-1",
		user_id: "user-1",
		cloud_identity_id: null,
		execution_metadata,
		provider: "aws",
		traceparent: null,
		created_at: new Date(),
		claimed_at: new Date(),
	};
}

beforeEach(() => {
	vi.clearAllMocks();
	observationBeforeReading.mockResolvedValue(BEFORE);
	notifyIfClusterNewlyMissing.mockResolvedValue(false);
	verifyRunnerToken.mockResolvedValue({
		runnerId: "11111111-1111-1111-1111-111111111111",
		tokenHash: "h",
		error: null,
	});
});

describe("PUT /api/jobs/[id]/status — orphan_risk on interrupted apply", () => {
	it("propagates the 401 from runner auth", async () => {
		verifyRunnerToken.mockResolvedValue({
			runnerId: "",
			tokenHash: "",
			error: NextResponse.json({ error: "unauth" }, { status: 401 }),
		});
		expect((await put("job-1", { status: "FAILED" })).status).toBe(401);
	});

	it("raises system.project.orphan_risk on FAILED when orphan_risk===true", async () => {
		mockDb(true, deployJob({ orphan_risk: true }));

		const res = await put("job-1", {
			status: "FAILED",
			error_message: "killed",
			execution_metadata: { orphan_risk: true },
		});
		expect(res.status).toBe(200);

		// The failure alert is raised once its environment's stage is read (lib/alerts/job-failure.ts).
		await vi.waitFor(() => expect(emitAlertEventSafe.mock.calls.map((c) => c[1])).toContain("system.deploy.failed"));
		const types = emitAlertEventSafe.mock.calls.map((c) => c[1]);
		expect(types).toContain("system.project.orphan_risk");

		const orphanCall = emitAlertEventSafe.mock.calls.find(
			(c) => c[1] === "system.project.orphan_risk",
		);
		expect(orphanCall?.[0]).toBe("org-1");
		expect(orphanCall?.[2]).toMatchObject({
			severity: "critical",
			job_id: "job-1",
			job_type: "DEPLOY",
			project_id: "proj-1",
		});
	});

	it("does NOT raise orphan_risk on a plain FAILED without the flag", async () => {
		mockDb(true, deployJob(null));

		const res = await put("job-2", {
			status: "FAILED",
			error_message: "boom",
		});
		expect(res.status).toBe(200);

		await vi.waitFor(() => expect(emitAlertEventSafe.mock.calls.map((c) => c[1])).toContain("system.deploy.failed"));
		const types = emitAlertEventSafe.mock.calls.map((c) => c[1]);
		expect(types).not.toContain("system.project.orphan_risk");
	});

	it("emits the deploy_failed PostHog event keyed by job id, owner-attributed, with NO raw error", async () => {
		mockDb(true, deployJob(null));
		await put("job-2", { status: "FAILED", error_message: "boom: secret=abc" });
		expect(captureServer).toHaveBeenCalledWith(
			"user-1", // distinct_id = the job owner (stitches to their client timeline)
			"deploy_failed",
			"org-1",
			{ job_id: "job-2", provider: "aws" },
		);
		// The raw runner error can echo provisioning values → it must NOT reach 3rd-party telemetry.
		const props = captureServer.mock.calls[0][3] as Record<string, unknown>;
		expect(JSON.stringify(props)).not.toContain("secret");
	});

	it("emits deploy_succeeded on a successful DEPLOY", async () => {
		mockDb(true, deployJob(null));
		await put("job-3", { status: "SUCCESS" });
		// The success resolves the environment's failure alerts (lib/alerts/job-failure.ts).
		const { resolveJobSuccess } = await import("@/lib/alerts/job-failure");
		expect(resolveJobSuccess).toHaveBeenCalledWith(
			expect.objectContaining({ orgId: "org-1", jobType: "DEPLOY", pullRequestPlan: false }),
		);
		expect(captureServer).toHaveBeenCalledWith(
			"user-1",
			"deploy_succeeded",
			"org-1",
			{ job_id: "job-3", provider: "aws" },
		);
	});

	it("skips all side-effects when the RPC was a no-op (job already terminal)", async () => {
		mockDb(false, deployJob({ orphan_risk: true }));

		const res = await put("job-3", {
			status: "FAILED",
			execution_metadata: { orphan_risk: true },
		});
		expect(res.status).toBe(200);
		expect(await res.json()).toMatchObject({ applied: false });
		expect(emitAlertEventSafe).not.toHaveBeenCalled();
	});
});

// Security regression (SOC 2 CC6.7): the console must scrub runner-posted execution_metadata
// at ITS OWN trust boundary before the update_job_status RPC merges it into jobs. A legacy /
// mid-rollout / self-registered runner (the runner is separately versioned) can post the
// pre-fix `argocd_admin_password` plaintext — the route must drop it so it NEVER reaches the
// DB, while non-secret metadata flows through untouched.
describe("PUT /api/jobs/[id]/status — ingest-side secret scrub", () => {
	const SENTINEL = "SENTINEL-CRED-52b90c7e-DO-NOT-PERSIST";

	/** Serializes everything that reached db.execute (the drizzle sql object incl. params). */
	function persistedSurface(executeCalls: unknown[]): string {
		return inspect(executeCalls, { depth: null });
	}

	it("drops a legacy runner's argocd_admin_password before the RPC", async () => {
		const { executeCalls } = mockDb(true, deployJob(null));

		const res = await put("job-4", {
			status: "SUCCESS",
			execution_metadata: {
				cluster_name: "prod-eks",
				argocd_url: "https://argocd.example.com",
				argocd_admin_password: SENTINEL,
				outputs: { kubeconfig: SENTINEL, eks_cluster_endpoint: "https://abc" },
			},
		});
		expect(res.status).toBe(200);

		const surface = persistedSurface(executeCalls);
		// Non-vacuity: the RPC really received the metadata JSON (non-secrets present)…
		expect(surface).toContain("argocd_url");
		expect(surface).toContain("eks_cluster_endpoint");
		// …but no planted credential crossed into it.
		expect(surface).not.toContain(SENTINEL);
		expect(surface).not.toContain("argocd_admin_password");
		expect(surface).not.toContain("kubeconfig");
	});

	it("leaves a PLAN post's plan_result payload untouched (raw plan keys legitimately collide)", async () => {
		const { executeCalls } = mockDb(true, deployJob(null));

		const res = await put("job-5", {
			status: "PROCESSING",
			execution_metadata: {
				plan_completed: true,
				plan_result: {
					resource_changes: [
						{ address: "aws_db_instance.main", change: { after_unknown: { password: true } } },
					],
				},
			},
		});
		expect(res.status).toBe(200);

		// The raw plan's attribute key named `password` survives inside plan_result — the
		// opaque-subtree exemption keeps the Plan tab rendering intact.
		expect(persistedSurface(executeCalls)).toContain("password");
	});
});

// #841 split drift: a DETECT_DRIFT job's execution_metadata carries BOTH the infra drift posture
// (tofu refresh-only) and the delivery status (ArgoCD gitops_status). The route records infra drift
// per-Fabric AND self-heals on EITHER infra drift OR delivery OutOfSync (the shared re-deploy healer).
describe("PUT /api/jobs/[id]/status — #841 split drift", () => {
	const FABRIC_ID = "b2c3d4e5-f6a7-4901-bcde-f23456789012";

	/** A DETECT_DRIFT SUCCESS job for env `env-1`, snapshot placed on a Fabric. */
	function driftJob(
		execution_metadata: Record<string, unknown>,
		snapshot: Record<string, unknown> = { fabric_id: FABRIC_ID },
	): Record<string, unknown> {
		return {
			job_type: "DETECT_DRIFT",
			project_id: "proj-1",
			environment_id: "env-1",
			org_id: "org-1",
			user_id: "user-1",
			cloud_identity_id: "ci-1",
			config_snapshot: snapshot,
			execution_metadata,
			provider: "aws",
			traceparent: null,
			created_at: new Date(),
			claimed_at: new Date(),
		};
	}

	it("records infra drift per-Fabric and self-heals on infra drift", async () => {
		mockDb(true, driftJob({ drift_posture: { in_sync: false, drifted: 2, details: [] } }));

		const res = await put("job-1", { status: "SUCCESS" });
		expect(res.status).toBe(200);

		// per-environment record (unchanged) AND the new per-Fabric record.
		expect(recordDriftPosture).toHaveBeenCalledTimes(1);
		expect(recordFabricDriftPosture).toHaveBeenCalledWith(
			expect.objectContaining({ projectId: "proj-1", fabricId: FABRIC_ID, inSync: false }),
		);
		// infra drift → self-heal.
		expect(maybeAutoHeal).toHaveBeenCalledWith("proj-1", "env-1");
		// ...and "Drift detected" on the environment (lib/alerts/drift-alerts.ts).
		const { applyDriftScan } = await import("@/lib/alerts/drift-alerts");
		expect(applyDriftScan).toHaveBeenCalledWith(
			expect.objectContaining({ orgId: "org-1", environmentId: "env-1", infra: { inSync: false, drifted: 2 } }),
		);
	});

	it("reads the observation BEFORE recording the scan and asks the notifier AFTER it (#6736)", async () => {
		mockDb(true, driftJob({ drift_posture: { in_sync: false, drifted: 1, details: [] } }));

		const res = await put("job-1", { status: "SUCCESS" });
		expect(res.status).toBe(200);

		expect(observationBeforeReading).toHaveBeenCalledWith("org-1", "env-1");
		expect(notifyIfClusterNewlyMissing).toHaveBeenCalledWith({
			orgId: "org-1",
			environmentId: "env-1",
			before: BEFORE,
			jobId: "job-1",
			jobType: "DETECT_DRIFT",
		});
		const [baseline] = observationBeforeReading.mock.invocationCallOrder;
		const [recorded] = recordDriftPosture.mock.invocationCallOrder;
		const [notified] = notifyIfClusterNewlyMissing.mock.invocationCallOrder;
		expect(baseline).toBeLessThan(recorded);
		expect(recorded).toBeLessThan(notified);
	});

	it("self-heals on DELIVERY drift (ArgoCD OutOfSync) even when infra is in sync", async () => {
		mockDb(
			true,
			driftJob({
				drift_posture: { in_sync: true, drifted: 0, details: [] },
				gitops_status: {
					mode: "gitops",
					app_health: { health: "Degraded", sync: "OutOfSync" },
				},
			}),
		);

		const res = await put("job-1", { status: "SUCCESS" });
		expect(res.status).toBe(200);
		expect(maybeAutoHeal).toHaveBeenCalledWith("proj-1", "env-1");
	});

	it("does NOT self-heal when infra is in sync AND delivery is Synced", async () => {
		mockDb(
			true,
			driftJob({
				drift_posture: { in_sync: true, drifted: 0, details: [] },
				gitops_status: {
					mode: "gitops",
					app_health: { health: "Healthy", sync: "Synced" },
				},
			}),
		);

		const res = await put("job-1", { status: "SUCCESS" });
		expect(res.status).toBe(200);
		expect(maybeAutoHeal).not.toHaveBeenCalled();
	});

	it("skips the per-Fabric record when the snapshot carries no fabric_id (back-compat)", async () => {
		mockDb(
			true,
			driftJob({ drift_posture: { in_sync: false, drifted: 1, details: [] } }, {}),
		);

		const res = await put("job-1", { status: "SUCCESS" });
		expect(res.status).toBe(200);
		expect(recordDriftPosture).toHaveBeenCalledTimes(1);
		expect(recordFabricDriftPosture).not.toHaveBeenCalled();
		// infra drift still self-heals.
		expect(maybeAutoHeal).toHaveBeenCalledWith("proj-1", "env-1");
	});
});

describe("PUT /api/jobs/[id]/status — a lost claim answers 409 (#5162)", () => {
	/** Makes the update_job_status RPC throw the way drizzle does: a wrapper whose `cause` is the
	 *  postgres.js error carrying the SQLSTATE. */
	function rpcThrows(code: string) {
		const driverError = Object.assign(
			new Error("Job not found or not owned by this runner"),
			{ code },
		);
		const db = {
			execute: () =>
				Promise.reject(new Error("Failed query: select update_job_status(...)", { cause: driverError })),
		};
		vi.mocked(getServiceDb).mockReturnValue(db as never);
	}

	it("answers 409 when the RPC refuses the post for ownership (SQLSTATE AL409)", async () => {
		rpcThrows("AL409");
		const res = await put("job-1", { status: "PROCESSING", execution_metadata: { cluster_name: "c" } });
		expect(res.status).toBe(409);
		expect(emitAlertEventSafe).not.toHaveBeenCalled();
	});

	it("keeps any OTHER database failure a 500 (a transient error the runner may retry)", async () => {
		rpcThrows("57P01");
		expect((await put("job-1", { status: "SUCCESS" })).status).toBe(500);
	});
});

describe("PUT /api/jobs/[id]/status — a succeeded PLAN records its plan digest (AGT-S0b)", () => {
	const DIGEST = "5e".repeat(32);

	/** A PLAN job whose stored metadata carries a verify receipt recording `planSha256`. */
	function planJob(planSha256: string): Record<string, unknown> {
		return {
			...deployJob({ verify_receipt: { algorithm: "none", receipt: { plan_sha256: planSha256 } } }),
			job_type: "PLAN",
		};
	}

	it("stamps the receipt's digest on the plan job, lowercased", async () => {
		const { updateSets } = mockDb(true, planJob(DIGEST.toUpperCase()));
		const res = await put("job-plan", { status: "SUCCESS" });
		expect(res.status).toBe(200);
		expect(updateSets).toContainEqual({ plan_sha256: DIGEST });
	});

	it("stamps nothing when the receipt holds no SHA-256 digest, or the plan did not succeed", async () => {
		const bad = mockDb(true, planJob("not-a-digest"));
		await put("job-plan", { status: "SUCCESS" });
		expect(bad.updateSets).not.toContainEqual(expect.objectContaining({ plan_sha256: expect.anything() }));

		const failed = mockDb(true, planJob(DIGEST));
		await put("job-plan", { status: "FAILED", error_message: "boom" });
		expect(failed.updateSets).not.toContainEqual(expect.objectContaining({ plan_sha256: expect.anything() }));
	});

	/** A destroy-mode PLAN job (#7455) whose runner recorded `fileSha256` for the plan file it stored. */
	function destroyPlanJob(metadata: Record<string, unknown>): Record<string, unknown> {
		return { ...deployJob(metadata), job_type: "PLAN", destroy_plan: true };
	}

	it("stamps a destroy plan with the digest its runner recorded for the stored plan file", async () => {
		const { updateSets } = mockDb(true, destroyPlanJob({ destroy_plan: true, plan_file_sha256: DIGEST.toUpperCase() }));
		expect((await put("job-dplan", { status: "SUCCESS" })).status).toBe(200);
		expect(updateSets).toContainEqual({ plan_sha256: DIGEST });
	});

	it("never stamps a destroy plan from a verify receipt, and never an apply plan from a recorded file digest", async () => {
		// A destroy plan's digest comes only from the stored file's recorded digest: no fallback.
		const receiptOnly = mockDb(
			true,
			destroyPlanJob({ verify_receipt: { algorithm: "none", receipt: { plan_sha256: DIGEST } } }),
		);
		await put("job-dplan", { status: "SUCCESS" });
		expect(receiptOnly.updateSets).not.toContainEqual(expect.objectContaining({ plan_sha256: expect.anything() }));

		// The column, not the runner's metadata, says which kind of plan this is.
		const applyPlan = mockDb(true, { ...deployJob({ destroy_plan: true, plan_file_sha256: DIGEST }), job_type: "PLAN" });
		await put("job-plan", { status: "SUCCESS" });
		expect(applyPlan.updateSets).not.toContainEqual(expect.objectContaining({ plan_sha256: expect.anything() }));
	});
});

// #10688 (GP-X-11): a terminal report writes the job's outcome as a system row. The runner's token and
// update_job_status's ownership check are the only gate (a refused post records nothing), and the row is
// read from the JOB — a body naming another org, project or environment changes nothing.
describe("PUT /api/jobs/[id]/status — the job's outcome is an Activity row (#10688)", () => {
	const ENV_JOB = { ...deployJob(null), environment_id: "env-1", approval_id: "appr-1" };

	it("hands the outcome writer the job row and the terminal status", async () => {
		mockDb(true, ENV_JOB);
		const res = await put("job-9", {
			status: "SUCCESS",
			org_id: "org-evil",
			project_id: "proj-evil",
			environment_id: "env-evil",
		});
		expect(res.status).toBe(200);
		expect(recordJobOutcome).toHaveBeenCalledTimes(1);
		expect(recordJobOutcome).toHaveBeenCalledWith(
			expect.objectContaining({
				id: "job-9",
				job_type: "DEPLOY",
				org_id: "org-1",
				project_id: "proj-1",
				environment_id: "env-1",
				approval_id: "appr-1",
			}),
			"SUCCESS",
			null,
		);
	});

	it("records nothing for a post update_job_status did not apply", async () => {
		mockDb(false, ENV_JOB);
		await put("job-9", { status: "FAILED", error_message: "x" });
		expect(recordJobOutcome).not.toHaveBeenCalled();
	});

	it("records nothing for a runner whose token is refused", async () => {
		verifyRunnerToken.mockResolvedValue({ runnerId: "", tokenHash: "", error: NextResponse.json({ error: "unauth" }, { status: 401 }) });
		await put("job-9", { status: "SUCCESS" });
		expect(recordJobOutcome).not.toHaveBeenCalled();
	});

	it("records nothing for a non-terminal report", async () => {
		mockDb(true, ENV_JOB);
		await put("job-9", { status: "PROCESSING" });
		expect(recordJobOutcome).not.toHaveBeenCalled();
	});

	it("hands a succeeded PLAN's stamped digest through", async () => {
		const DIGEST = "ab".repeat(32);
		mockDb(true, { ...ENV_JOB, job_type: "PLAN", execution_metadata: { verify_receipt: { algorithm: "none", receipt: { plan_sha256: DIGEST } } } });
		await put("job-p", { status: "SUCCESS" });
		expect(recordJobOutcome).toHaveBeenCalledWith(expect.objectContaining({ job_type: "PLAN" }), "SUCCESS", DIGEST);
	});
});
