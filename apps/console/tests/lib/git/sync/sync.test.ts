// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// GIT-G6 (#6880): merge → sync → approval → apply, against a fake GitHub API at the fetch boundary and
// recording collaborators.
//   - A merged pull request queues ONE DESIGN_FILE plan of the file at the merge commit, keyed by it;
//     a redelivery, or a project already synced to that commit, queues nothing.
//   - When that job ends the sync commits exactly the component writes the merged file plans.
//   - When every §4.6 condition holds the merge is the approval: it is requested by the loop, decided
//     by the merger, and the DEPLOY of the reviewed plan consumes it.
//   - When ANY condition fails: no DEPLOY is queued; a plan of the synced design is, and its end ends in
//     a console approval request. Each condition has its own negative case.
//   - A redelivered job end is a no-op; a file the sync cannot express writes nothing.

import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({ getServiceDb: vi.fn(), withActorScope: vi.fn(), withScope: vi.fn() }));
vi.mock("@/app/server/actions/projects", () => ({
	getProjectAsFormData: vi.fn(),
	planProject: vi.fn(),
	provisionProject: vi.fn(),
}));

import type { Actor } from "@/lib/authz/types";
import { handlePullRequestEvent, type PullRequestEventDeps } from "@/lib/git/pr-loop/pull-request-event";
import type { ReviewedPlanFacts } from "@/lib/git/sync/conditions";
import { advanceAfterSyncPlan, type SyncPlanEndDeps } from "@/lib/git/sync/deploy";
import { githubSyncHost } from "@/lib/git/sync/host";
import { syncApprovalKey, syncJobKey, syncPlanStoredKey } from "@/lib/git/sync/keys";
import type { MergedPullRequest } from "@/lib/git/sync/store";
import { advanceAfterSyncDesignFile, type MergeSyncDeps, startMergeSync } from "@/lib/git/sync/sync";
import type { WebhookContext } from "@/lib/git/webhooks/dispatch";
import { type FakeGitHub, fakeGitHub, TEST_APP } from "../pr-loop/fake-github";

const PR = "0b6c7f5e-1f4a-4c55-9a51-6f5b2c0e9d11";
const HEAD = "a".repeat(40);
const MERGE = "c".repeat(40);
const BLOB = "b".repeat(40);
const ENV = "11111111-1111-4111-8111-111111111111";
const PLAN_JOB = "22222222-2222-4222-8222-222222222222";
const DIGEST = "fedcba9876543210".repeat(4);
const REVISION = "rev-1";
const NOW = new Date("2026-12-01T12:00:00Z");
const ACTOR: Actor = { userId: "installer", orgId: "org-a", credential: "cli_session" };
const DESIGN = "project: shop\nenvironments:\n  - name: prod\n";

/** The merged pull request row. */
function merged(overrides: Partial<MergedPullRequest> = {}): MergedPullRequest {
	return {
		pullRequestId: PR,
		number: 12,
		repoRowId: "repo-row",
		headSha: HEAD,
		mergeSha: MERGE,
		mergedAt: new Date("2026-12-01T11:59:00Z"),
		mergedById: "555",
		mergedByLogin: "alice",
		repo: { installationId: "100", repositoryId: "4242", owner: "acme", name: "shop" },
		registrationId: null,
		installationActive: true,
		installedBy: "installer",
		orgId: "org-a",
		project: { projectId: "proj-1", orgId: "org-a", designBranch: "main", designPath: "alethia.yaml" },
		lastSyncedSha: null,
		...overrides,
	};
}

/** The reviewed plan of `ENV` at the merged head, every condition holding. */
function reviewed(overrides: Partial<ReviewedPlanFacts> = {}): ReviewedPlanFacts {
	return {
		status: "succeeded",
		planJobId: PLAN_JOB,
		planSha256: DIGEST,
		verdict: "pass",
		fileBlobSha: BLOB,
		designRevision: REVISION,
		plannedAt: new Date("2026-12-01T11:50:00Z"),
		...overrides,
	};
}

/** A sync DESIGN_FILE job's metadata: `ENV` updates its cluster, or something the sync cannot write. */
function syncResult(kind: "update" | "addon" | "problems" | "no_change" = "update") {
	return {
		design_file_result: {
			mode: "plan",
			project: "shop",
			has_changes: kind !== "no_change",
			refusal: kind === "problems" ? "alethia.yaml cannot be applied as written" : "",
			counts: { environments: 0, components: 0, updates: 1, addon_enables: 0, addon_updates: 0 },
			plan: {
				project_id: "proj-1",
				environments: [
					{
						name: "prod",
						action: "unchanged",
						id: ENV,
						problems: kind === "problems" ? ["bad"] : [],
						components:
							kind === "no_change"
								? []
								: [
										{ kind: "cluster", action: "update", changes: [{ field: "node_desired_size", to: 3 }] },
										{ kind: "database", name: "orders", action: "create", fields: { engine: "postgres" } },
										{ kind: "database", name: "legacy", action: "remove" },
									],
						addons: kind === "addon" ? [{ id: "grafana", action: "create" }] : [],
					},
				],
			},
		},
	};
}

/** The sync DESIGN_FILE job of the merge. */
function syncJob(kind: Parameters<typeof syncResult>[0] = "update") {
	return { job_type: "DESIGN_FILE" as const, idempotency_key: syncJobKey(PR, MERGE), execution_metadata: syncResult(kind) };
}

/** A fake GitHub serving the merged file, the branch's protection, and the sync check lookups. */
function github(opts: { protectedBranch?: boolean | "forbidden"; blob?: string } = {}): FakeGitHub {
	const base = fakeGitHub({ [MERGE]: { "alethia.yaml": { sha: opts.blob ?? BLOB, content: DESIGN } } });
	const inner = base.fetch;
	base.fetch = async (input, init) => {
		const url = new URL(input);
		if (/\/branches\//.test(url.pathname)) {
			base.calls.push({ method: init.method ?? "GET", path: url.pathname, query: url.search, body: null });
			if (opts.protectedBranch === "forbidden") return Response.json({ message: "Forbidden" }, { status: 403 });
			return Response.json({ protected: opts.protectedBranch ?? true });
		}
		if (/\/commits\/[^/]+\/check-runs$/.test(url.pathname)) {
			base.calls.push({ method: init.method ?? "GET", path: url.pathname, query: url.search, body: null });
			return Response.json({ check_runs: [] });
		}
		return inner(input, init);
	};
	return base;
}

/** The check-run bodies the sync SENT (creates and updates), not its lookups. */
function sentChecks(gh: FakeGitHub): Array<Record<string, unknown>> {
	return gh.calls.filter((c) => c.method !== "GET" && c.path.includes("/check-runs")).map((c) => c.body ?? {});
}

/** Recording collaborators over `gh`, with every §4.6 condition holding unless overridden. */
function deps(gh: FakeGitHub, overrides: Partial<MergeSyncDeps> = {}) {
	const d = {
		loadMergedPullRequest: vi.fn(async (): Promise<MergedPullRequest | null> => merged()),
		loadApp: vi.fn(async () => TEST_APP),
		host: vi.fn(async () => githubSyncHost("https://api.github.test", "tok", gh.fetch)),
		loopActor: vi.fn(async (): Promise<Actor | null> => ACTOR),
		enqueueSyncPlan: vi.fn(async () => ({ jobId: "sync-job", created: true })),
		commitSync: vi.fn(async () => "written" as const),
		designRevisionOf: vi.fn(async (): Promise<string | null> => REVISION),
		reviewedPlansForHead: vi.fn(async () => new Map([[ENV, reviewed()]])),
		linkedAlethiaUser: vi.fn(async (): Promise<string | null> => "alice-user"),
		environmentNames: vi.fn(async () => new Map([[ENV, "prod"]])),
		mayEdit: vi.fn(async () => true),
		mayDeploy: vi.fn(async () => true),
		approvalTtlMinutes: vi.fn(async () => 60),
		now: () => NOW,
		requestMergeApproval: vi.fn(async (_a: Actor, _p: string, merger: string | null) => ({
			approvalId: "appr-1",
			approved: merger !== null,
		})),
		voidMergeApproval: vi.fn(async () => {}),
		provision: vi.fn(async () => {}),
		planSyncedDesign: vi.fn(async () => {}),
		...overrides,
	} satisfies MergeSyncDeps;
	return d;
}

describe("starting the sync of a merge", () => {
	it("queues one DESIGN_FILE plan of the file at the merge commit and opens the sync check", async () => {
		const gh = github();
		const d = deps(gh);
		await startMergeSync(PR, d);
		expect(d.enqueueSyncPlan).toHaveBeenCalledWith(ACTOR, {
			projectId: "proj-1",
			key: syncJobKey(PR, MERGE),
			content: DESIGN,
			valuesFiles: {},
		});
		const reads = gh.calls.filter((c) => c.path.endsWith("/contents/alethia.yaml"));
		expect(reads.map((c) => c.query)).toEqual([`?ref=${MERGE}`]);
		expect(sentChecks(gh)).toEqual([expect.objectContaining({ name: "Alethia sync", head_sha: MERGE, status: "in_progress" })]);
	});

	it("is a no-op for a redelivered merge: the job already queued, the check left alone", async () => {
		const gh = github();
		const d = deps(gh, { enqueueSyncPlan: vi.fn(async () => ({ jobId: "sync-job", created: false })) });
		await startMergeSync(PR, d);
		expect(sentChecks(gh)).toEqual([]);
	});

	it("does nothing for a project already synced to this merge commit", async () => {
		const gh = github();
		const d = deps(gh, { loadMergedPullRequest: vi.fn(async () => merged({ lastSyncedSha: MERGE })) });
		await startMergeSync(PR, d);
		expect(d.enqueueSyncPlan).not.toHaveBeenCalled();
		expect(gh.calls).toEqual([]);
	});

	it("is started by the pull_request handler only for a MERGED close", async () => {
		const onMerged = vi.fn(async () => {});
		const handlerDeps = (): PullRequestEventDeps => ({
			findManagedProject: vi.fn(async () => ({ projectId: "proj-1", orgId: "org-a", designBranch: "main", designPath: "alethia.yaml" })),
			upsertPullRequest: vi.fn(async () => ({ id: PR, checkRunId: null })),
			supersedeOtherHeads: vi.fn(async () => {}),
			recordCheckRun: vi.fn(async () => {}),
			loadApp: vi.fn(async () => TEST_APP),
			host: vi.fn(async () => null),
			loopActor: vi.fn(async () => ACTOR),
			installedBy: vi.fn(async () => "installer"),
			enqueueDesignFilePlan: vi.fn(async () => null),
			onMerged,
		});
		const ctx = (isMerged: boolean): WebhookContext => ({
			delivery: {
				provider: "github",
				deliveryId: "d-1",
				event: "pull_request",
				action: "closed",
				installationId: "100",
				payload: {
					action: "closed",
					pull_request: {
						number: 12,
						state: "closed",
						merged: isMerged,
						merged_at: isMerged ? "2026-12-01T11:59:00Z" : null,
						merge_commit_sha: isMerged ? MERGE : null,
						merged_by: isMerged ? { id: 555, login: "alice" } : null,
						head: { sha: HEAD, ref: "feature", repo: { id: 4242 } },
						base: { ref: "main", repo: { id: 4242 } },
					},
				},
			},
			registrationId: null,
			installation: { gitInstallationId: "gi-a", orgId: "org-a", status: "active" },
			repository: { id: "repo-row", providerRepoId: "4242", fullName: "acme/shop" },
		});
		await handlePullRequestEvent(ctx(false), handlerDeps());
		expect(onMerged).not.toHaveBeenCalled();
		await handlePullRequestEvent(ctx(true), handlerDeps());
		expect(onMerged).toHaveBeenCalledWith(PR);
	});
});

describe("the sync after its DESIGN_FILE job ended", () => {
	it("commits exactly the merged file's component writes as the sync, and never a removal", async () => {
		const gh = github();
		const d = deps(gh);
		await advanceAfterSyncDesignFile(syncJob(), "SUCCESS", d);
		expect(d.commitSync).toHaveBeenCalledTimes(1);
		expect(d.commitSync).toHaveBeenCalledWith(ACTOR, {
			projectId: "proj-1",
			repoRowId: "repo-row",
			mergeSha: MERGE,
			mergedAt: merged().mergedAt,
			environments: [
				{
					environmentId: ENV,
					writes: [
						{ action: "update", kind: "cluster", name: "", fields: { node_desired_size: 3 } },
						{ action: "create", kind: "database", name: "orders", fields: { engine: "postgres" } },
					],
				},
			],
		});
	});

	it("deploys the reviewed plan when every condition holds: the merge is the approval", async () => {
		const gh = github();
		const d = deps(gh);
		const end = await advanceAfterSyncDesignFile(syncJob(), "SUCCESS", d);
		expect(d.requestMergeApproval).toHaveBeenCalledWith(ACTOR, PLAN_JOB, "alice-user", expect.stringContaining("#12"));
		expect(d.provision).toHaveBeenCalledWith(ACTOR, {
			projectId: "proj-1",
			environmentId: ENV,
			planJobId: PLAN_JOB,
			approvalId: "appr-1",
			key: syncApprovalKey(MERGE, ENV),
		});
		expect(d.planSyncedDesign).not.toHaveBeenCalled();
		expect(end).toEqual({ kind: "synced", environments: [{ name: "prod", route: "deploying" }] });
		const last = sentChecks(gh).at(-1);
		expect(last).toEqual(expect.objectContaining({ head_sha: MERGE, status: "completed", conclusion: "success" }));
	});

	/** Each §4.6 condition, broken alone. Every one ends without a DEPLOY, in the planning road. */
	const negatives: Array<{ name: string; blocker: string; gh?: Parameters<typeof github>[0]; deps?: () => Partial<MergeSyncDeps> }> = [
		{ name: "the check did not plan this environment", blocker: "no_reviewed_plan", deps: () => ({ reviewedPlansForHead: vi.fn(async () => new Map()) }) },
		{
			name: "the check on the merged head did not pass",
			blocker: "check_not_passed",
			deps: () => ({
				reviewedPlansForHead: vi.fn(async () =>
					new Map([
						[ENV, reviewed()],
						["33333333-3333-4333-8333-333333333333", reviewed({ status: "failed" })],
					]),
				),
			}),
		},
		{ name: "the plan carries no digest", blocker: "no_digest", deps: () => ({ reviewedPlansForHead: vi.fn(async () => new Map([[ENV, reviewed({ planSha256: null })]])) }) },
		{ name: "verification failed", blocker: "verify_failed", deps: () => ({ reviewedPlansForHead: vi.fn(async () => new Map([[ENV, reviewed({ verdict: "fail" })]])) }) },
		{ name: "the merged blob is not the planned one", blocker: "file_changed", gh: { blob: "d".repeat(40) } },
		{ name: "the design moved since the plan", blocker: "design_moved", deps: () => ({ designRevisionOf: vi.fn(async () => "rev-2") }) },
		{
			name: "the plan is past its TTL",
			blocker: "plan_expired",
			deps: () => ({ reviewedPlansForHead: vi.fn(async () => new Map([[ENV, reviewed({ plannedAt: new Date("2026-12-01T10:00:00Z") })]])) }),
		},
		{ name: "the branch is not protected", blocker: "branch_not_protected", gh: { protectedBranch: false } },
		{ name: "the branch protection cannot be read", blocker: "branch_not_protected", gh: { protectedBranch: "forbidden" } },
		{
			name: "a bot merged it",
			blocker: "merger_is_bot",
			deps: () => ({ loadMergedPullRequest: vi.fn(async () => merged({ mergedByLogin: "renovate[bot]" })) }),
		},
		{ name: "the merger is not linked", blocker: "merger_not_linked", deps: () => ({ linkedAlethiaUser: vi.fn(async () => null) }) },
		{ name: "the merger may not deploy", blocker: "merger_cannot_deploy", deps: () => ({ mayDeploy: vi.fn(async () => false) }) },
	];

	for (const neg of negatives) {
		it(`queues no DEPLOY when ${neg.name}, and plans for a console approval instead`, async () => {
			const gh = github(neg.gh);
			const d = deps(gh, neg.deps?.() ?? {});
			const end = await advanceAfterSyncDesignFile(syncJob(), "SUCCESS", d);
			expect(d.provision).not.toHaveBeenCalled();
			expect(d.requestMergeApproval).not.toHaveBeenCalled();
			expect(d.planSyncedDesign).toHaveBeenCalledWith(ACTOR, { projectId: "proj-1", environmentId: ENV, key: syncApprovalKey(MERGE, ENV) });
			expect(end).toEqual({
				kind: "synced",
				environments: [expect.objectContaining({ route: "planning", blockers: expect.arrayContaining([neg.blocker]) })],
			});
			expect(sentChecks(gh).at(-1)).toEqual(expect.objectContaining({ conclusion: "neutral" }));
		});
	}

	it("leaves the request pending when the org's policy would not let the merger approve it", async () => {
		const gh = github();
		const d = deps(gh, { requestMergeApproval: vi.fn(async () => ({ approvalId: "appr-1", approved: false })) });
		const end = await advanceAfterSyncDesignFile(syncJob(), "SUCCESS", d);
		expect(d.provision).not.toHaveBeenCalled();
		expect(end).toEqual({ kind: "synced", environments: [{ name: "prod", route: "awaiting_approval", blockers: ["merger_cannot_approve"] }] });
	});

	it("voids the approval and plans instead when the deploy of the reviewed plan is refused", async () => {
		const gh = github();
		const d = deps(gh, { provision: vi.fn(async () => Promise.reject(new Error("plan_not_current"))) });
		const end = await advanceAfterSyncDesignFile(syncJob(), "SUCCESS", d);
		expect(d.voidMergeApproval).toHaveBeenCalledWith(ACTOR, "appr-1");
		expect(d.planSyncedDesign).toHaveBeenCalledTimes(1);
		expect(end).toEqual({ kind: "synced", environments: [expect.objectContaining({ route: "planning", blockers: ["deploy_refused"] })] });
	});

	it("is a no-op when the job end is delivered again after the commit", async () => {
		const gh = github();
		const d = deps(gh, { commitSync: vi.fn(async () => "already_synced" as const) });
		const end = await advanceAfterSyncDesignFile(syncJob(), "SUCCESS", d);
		expect(end).toEqual({ kind: "already_synced" });
		expect(d.requestMergeApproval).not.toHaveBeenCalled();
		expect(d.provision).not.toHaveBeenCalled();
		expect(d.planSyncedDesign).not.toHaveBeenCalled();
		expect(sentChecks(gh)).toEqual([]);
	});

	it("never writes back over a later merge", async () => {
		const gh = github();
		const d = deps(gh, { commitSync: vi.fn(async () => "superseded" as const) });
		expect(await advanceAfterSyncDesignFile(syncJob(), "SUCCESS", d)).toEqual({ kind: "superseded" });
		expect(d.provision).not.toHaveBeenCalled();
		expect(d.planSyncedDesign).not.toHaveBeenCalled();
	});

	for (const [kind, reason] of [
		["addon", "addon_changes"],
		["problems", "design_refused"],
	] as const) {
		it(`writes nothing for a merged file it cannot express (${reason})`, async () => {
			const gh = github();
			const d = deps(gh);
			expect(await advanceAfterSyncDesignFile(syncJob(kind), "SUCCESS", d)).toEqual({ kind: "failed", reason });
			expect(d.commitSync).not.toHaveBeenCalled();
			expect(sentChecks(gh).at(-1)).toEqual(expect.objectContaining({ conclusion: "failure" }));
		});
	}

	it("writes nothing when the installer may no longer edit the project", async () => {
		const d = deps(github(), { mayEdit: vi.fn(async () => false) });
		expect(await advanceAfterSyncDesignFile(syncJob(), "SUCCESS", d)).toEqual({ kind: "failed", reason: "no_actor" });
		expect(d.commitSync).not.toHaveBeenCalled();
	});

	it("writes nothing when the job failed", async () => {
		const d = deps(github());
		expect(await advanceAfterSyncDesignFile(syncJob(), "FAILED", d)).toEqual({ kind: "failed", reason: "design_failed" });
		expect(d.commitSync).not.toHaveBeenCalled();
	});

	it("moves last_synced_sha without routing anything when the merge changes nothing", async () => {
		const d = deps(github());
		expect(await advanceAfterSyncDesignFile(syncJob("no_change"), "SUCCESS", d)).toEqual({ kind: "no_change" });
		expect(d.commitSync).toHaveBeenCalledWith(ACTOR, expect.objectContaining({ environments: [] }));
		expect(d.planSyncedDesign).not.toHaveBeenCalled();
	});

	it("reports a write refusal without its text and stores nothing", async () => {
		const gh = github();
		const d = deps(gh, { commitSync: vi.fn(async () => Promise.reject(new Error("secret detail"))) });
		expect(await advanceAfterSyncDesignFile(syncJob(), "SUCCESS", d)).toEqual({ kind: "failed", reason: "write_refused" });
		expect(JSON.stringify(sentChecks(gh))).not.toContain("secret detail");
		expect(d.provision).not.toHaveBeenCalled();
	});

	it("ignores a DESIGN_FILE job that is not a sync, and a sync of a merge the row no longer names", async () => {
		const d = deps(github());
		expect(await advanceAfterSyncDesignFile({ ...syncJob(), idempotency_key: `git-pr-design:${PR}:${HEAD}` }, "SUCCESS", d)).toEqual({ kind: "ignored" });
		const moved = deps(github(), { loadMergedPullRequest: vi.fn(async () => merged({ mergeSha: "e".repeat(40) })) });
		expect(await advanceAfterSyncDesignFile(syncJob(), "SUCCESS", moved)).toEqual({ kind: "ignored" });
		expect(d.commitSync).not.toHaveBeenCalled();
		expect(moved.commitSync).not.toHaveBeenCalled();
	});
});

describe("the end of the sync's own PLAN", () => {
	/** Collaborators: the project is synced to `MERGE` from pull request `PR`. */
	function planDeps(overrides: Partial<SyncPlanEndDeps> = {}) {
		return {
			pullRequestOfLastSync: vi.fn(async (): Promise<string | null> => PR),
			loadMergedPullRequest: vi.fn(async (): Promise<MergedPullRequest | null> => merged({ lastSyncedSha: MERGE })),
			loopActor: vi.fn(async (): Promise<Actor | null> => ACTOR),
			requestMergeApproval: vi.fn(async () => ({ approvalId: "appr-2", approved: false })),
			...overrides,
		} satisfies SyncPlanEndDeps;
	}
	const job = {
		id: "plan-job",
		job_type: "PLAN" as const,
		project_id: "proj-1",
		environment_id: ENV,
		user_id: "installer",
		idempotency_key: syncPlanStoredKey(MERGE, ENV),
	};

	it("requests a PENDING approval for a person in the console, and queues nothing", async () => {
		const d = planDeps();
		expect(await advanceAfterSyncPlan(job, "SUCCESS", d)).toBe("requested");
		// No merger: nobody decides it but a person in the console.
		expect(d.requestMergeApproval).toHaveBeenCalledWith(ACTOR, "plan-job", null, expect.stringContaining("#12"));
	});

	it("ignores a failed plan, another plan of the environment, and a plan of an older merge", async () => {
		const d = planDeps();
		expect(await advanceAfterSyncPlan(job, "FAILED", d)).toBe("ignored");
		expect(await advanceAfterSyncPlan({ ...job, idempotency_key: null }, "SUCCESS", d)).toBe("ignored");
		expect(await advanceAfterSyncPlan({ ...job, idempotency_key: syncPlanStoredKey("f".repeat(40), ENV) }, "SUCCESS", d)).toBe("ignored");
		expect(await advanceAfterSyncPlan({ ...job, user_id: "someone-else" }, "SUCCESS", d)).toBe("ignored");
		expect(d.requestMergeApproval).not.toHaveBeenCalled();
	});
});
