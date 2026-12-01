// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// #8435: the approval request a merge's sync leaves in the console.
//   - Approved by a person → exactly one DEPLOY through `provisionProject`, as the loop's actor,
//     presenting (and so consuming) that approval, under the merge's deploy key.
//   - Rejected → nothing queued.
//   - A re-delivered decision (sequential or racing) → still one DEPLOY.
//   - Only the sync's own requests of the project's LAST merge are acted on.
//   - The "Alethia sync" check is re-read from state and set when the fallback plan ends, when the
//     request is decided, and when the deploy ends.

import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({ getServiceDb: vi.fn(), withActorScope: vi.fn(), withScope: vi.fn() }));
vi.mock("@/app/server/actions/projects", () => ({
	getProjectAsFormData: vi.fn(),
	planProject: vi.fn(),
	provisionProject: vi.fn(),
}));

import type { Actor } from "@/lib/authz/types";
import type { ReviewedPlanFacts } from "@/lib/git/sync/conditions";
import { advanceAfterSyncApprovalDecided, type SyncDecisionDeps } from "@/lib/git/sync/decided";
import { githubSyncHost } from "@/lib/git/sync/host";
import { syncApprovalKey, syncDeployStoredKey, syncPlanStoredKey } from "@/lib/git/sync/keys";
import { refreshSyncCheck, refreshSyncCheckAfterJob, routeOfState, type SyncRefreshDeps } from "@/lib/git/sync/refresh";
import type { MergedPullRequest, SyncApprovalFacts, SyncApprovalState, SyncEnvironmentState } from "@/lib/git/sync/store";
import { renderSyncCheck } from "@/lib/git/sync/summary";
import { type FakeGitHub, fakeGitHub, TEST_APP } from "../pr-loop/fake-github";

const PR = "0b6c7f5e-1f4a-4c55-9a51-6f5b2c0e9d11";
const HEAD = "a".repeat(40);
const MERGE = "c".repeat(40);
const ENV = "11111111-1111-4111-8111-111111111111";
const FALLBACK_PLAN = "33333333-3333-4333-8333-333333333333";
const REVIEWED_PLAN = "22222222-2222-4222-8222-222222222222";
const APPROVAL = "44444444-4444-4444-8444-444444444444";
const ACTOR: Actor = { userId: "installer", orgId: "org-a", credential: "cli_session" };

/** The merged pull request, synced to its merge commit. */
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
		lastSyncedSha: MERGE,
		...overrides,
	};
}

/** The reviewed plan of `ENV` at the merged head. */
function reviewed(): ReviewedPlanFacts {
	return {
		status: "succeeded",
		planJobId: REVIEWED_PLAN,
		planSha256: "f".repeat(64),
		verdict: "pass",
		fileBlobSha: "b".repeat(40),
		designRevision: "rev-1",
		plannedAt: new Date("2026-12-01T11:50:00Z"),
	};
}

/** The fallback request for the sync's own PLAN of `ENV`, in `status`. */
function fallbackApproval(overrides: Partial<SyncApprovalFacts> = {}): SyncApprovalFacts {
	return {
		approvalId: APPROVAL,
		status: "approved",
		operation: "deploy",
		projectId: "proj-1",
		environmentId: ENV,
		planJobId: FALLBACK_PLAN,
		requesterUserId: "installer",
		requesterCredential: "cli_session",
		consumed: false,
		planJobKey: syncPlanStoredKey(MERGE, ENV),
		planJobUserId: "installer",
		...overrides,
	};
}

/**
 * A small world standing in for the queue: `provision` behaves as `provisionProject` + the gate do —
 * a repeat of the key returns the job already queued, a consumed approval is refused, and the first
 * DEPLOY consumes the approval.
 */
function world(approval: SyncApprovalFacts) {
	const state = { approval: { ...approval }, deploys: new Map<string, { approvalId: string; planJobId: string }>() };
	const deps = {
		loadSyncApproval: vi.fn(async (): Promise<SyncApprovalFacts | null> => ({ ...state.approval })),
		pullRequestOfLastSync: vi.fn(async (): Promise<string | null> => PR),
		loadMergedPullRequest: vi.fn(async (): Promise<MergedPullRequest | null> => merged()),
		loopActor: vi.fn(async (): Promise<Actor | null> => ACTOR),
		reviewedPlansForHead: vi.fn(async () => new Map([[ENV, reviewed()]])),
		provision: vi.fn(
			async (
				_actor: Actor,
				input: { projectId: string; environmentId: string; planJobId: string; approvalId: string; key: string },
			) => {
				if (state.deploys.has(input.key)) return;
				if (state.approval.consumed) throw new Error("approval already used");
				state.deploys.set(input.key, { approvalId: input.approvalId, planJobId: input.planJobId });
				state.approval.consumed = true;
			},
		),
		refreshCheck: vi.fn(async () => null),
	} satisfies SyncDecisionDeps;
	return { state, deps };
}

describe("a person decides the sync's fallback approval request", () => {
	it("approve → exactly one DEPLOY of the approved plan, as the loop, consuming the approval", async () => {
		const { state, deps } = world(fallbackApproval());
		expect(await advanceAfterSyncApprovalDecided(APPROVAL, deps)).toBe("deploying");
		expect(deps.provision).toHaveBeenCalledTimes(1);
		expect(deps.provision).toHaveBeenCalledWith(ACTOR, {
			projectId: "proj-1",
			environmentId: ENV,
			planJobId: FALLBACK_PLAN,
			approvalId: APPROVAL,
			key: syncApprovalKey(MERGE, ENV),
		});
		expect([...state.deploys.values()]).toEqual([{ approvalId: APPROVAL, planJobId: FALLBACK_PLAN }]);
		expect(deps.refreshCheck).toHaveBeenCalledWith(PR);
	});

	it("reject → nothing is queued, and the check is refreshed", async () => {
		const { state, deps } = world(fallbackApproval({ status: "rejected" }));
		expect(await advanceAfterSyncApprovalDecided(APPROVAL, deps)).toBe("rejected");
		expect(deps.provision).not.toHaveBeenCalled();
		expect(state.deploys.size).toBe(0);
		expect(deps.refreshCheck).toHaveBeenCalledWith(PR);
	});

	it("a re-delivered approval queues nothing more", async () => {
		const { state, deps } = world(fallbackApproval());
		expect(await advanceAfterSyncApprovalDecided(APPROVAL, deps)).toBe("deploying");
		expect(await advanceAfterSyncApprovalDecided(APPROVAL, deps)).toBe("already_consumed");
		expect(await advanceAfterSyncApprovalDecided(APPROVAL, deps)).toBe("already_consumed");
		expect(deps.provision).toHaveBeenCalledTimes(1);
		expect(state.deploys.size).toBe(1);
	});

	it("two racing deliveries of one approval still leave one DEPLOY (the merge's deploy key)", async () => {
		const { state, deps } = world(fallbackApproval());
		const outcomes = await Promise.all([
			advanceAfterSyncApprovalDecided(APPROVAL, deps),
			advanceAfterSyncApprovalDecided(APPROVAL, deps),
		]);
		expect(state.deploys.size).toBe(1);
		for (const o of outcomes) expect(["deploying", "already_consumed"]).toContain(o);
		// Both deliveries present the same key, so a second call is answered by the first job.
		for (const call of deps.provision.mock.calls) expect(call[1].key).toBe(syncApprovalKey(MERGE, ENV));
	});

	it("deploys an approved request for the reviewed plan (the merger's approval was refused by policy)", async () => {
		const { deps } = world(fallbackApproval({ planJobId: REVIEWED_PLAN, planJobKey: "git-pr-plan:x", planJobUserId: "installer" }));
		expect(await advanceAfterSyncApprovalDecided(APPROVAL, deps)).toBe("deploying");
		expect(deps.provision).toHaveBeenCalledWith(ACTOR, expect.objectContaining({ planJobId: REVIEWED_PLAN }));
	});

	it("a refused deploy queues nothing and leaves the approval for the console", async () => {
		const { state, deps } = world(fallbackApproval());
		deps.provision.mockRejectedValueOnce(new Error("quota"));
		expect(await advanceAfterSyncApprovalDecided(APPROVAL, deps)).toBe("not_queued");
		expect(state.approval.consumed).toBe(false);
		expect(deps.refreshCheck).toHaveBeenCalledWith(PR);
	});

	it.each<[string, Partial<SyncApprovalFacts>, Partial<SyncDecisionDeps>]>([
		["still pending", { status: "pending" }, {}],
		["expired", { status: "expired" }, {}],
		["a destroy", { operation: "destroy" }, {}],
		["requested by another credential", { requesterCredential: "agent_oauth" }, {}],
		["for another plan", { planJobId: "55555555-5555-4555-8555-555555555555", planJobKey: "other" }, {}],
		["for an older merge's plan", { planJobKey: syncPlanStoredKey("f".repeat(40), ENV) }, {}],
		["for a plan someone else queued", { planJobUserId: "someone-else" }, {}],
		["of a project not git-synced", {}, { pullRequestOfLastSync: vi.fn(async () => null) }],
		["after a later merge superseded it", {}, { loadMergedPullRequest: vi.fn(async () => merged({ lastSyncedSha: "d".repeat(40) })) }],
		["requested by someone the loop no longer acts as", {}, { loopActor: vi.fn(async () => ({ ...ACTOR, userId: "new-installer" })) }],
	])("ignores an approval %s", async (_name, approval, overrides) => {
		const { deps } = world(fallbackApproval(approval));
		const d = { ...deps, ...overrides };
		expect(await advanceAfterSyncApprovalDecided(APPROVAL, d)).toBe("ignored");
		expect(deps.provision).not.toHaveBeenCalled();
		expect(deps.refreshCheck).not.toHaveBeenCalled();
	});
});

describe("where an environment stands, re-read from its jobs and approval", () => {
	const job = (status: "QUEUED" | "PROCESSING" | "SUCCESS" | "FAILED" | "CANCELLED") => ({ id: "j", status });
	const approval = (status: SyncApprovalState["status"], decidedInConsole = true): SyncApprovalState => ({
		status,
		consumed: false,
		decidedInConsole,
	});
	it.each<[string, SyncEnvironmentState | undefined, string]>([
		["nothing", undefined, "not_queued"],
		["the fallback plan running", { plan: job("PROCESSING"), deploy: null, approval: null }, "planning"],
		["the fallback plan failed", { plan: job("FAILED"), deploy: null, approval: null }, "plan_failed"],
		["the fallback plan cancelled", { plan: job("CANCELLED"), deploy: null, approval: null }, "plan_failed"],
		["the request pending", { plan: job("SUCCESS"), deploy: null, approval: approval("pending") }, "awaiting_approval"],
		["the request rejected", { plan: job("SUCCESS"), deploy: null, approval: approval("rejected") }, "rejected"],
		["the request expired", { plan: job("SUCCESS"), deploy: null, approval: approval("expired") }, "approval_lapsed"],
		["approved, no deploy", { plan: job("SUCCESS"), deploy: null, approval: approval("approved") }, "approved_not_queued"],
		["approved and deploying", { plan: job("SUCCESS"), deploy: job("QUEUED"), approval: approval("consumed") }, "deploying_approved"],
		["the merge's own deploy", { plan: null, deploy: job("QUEUED"), approval: approval("consumed", false) }, "deploying"],
		["deployed", { plan: job("SUCCESS"), deploy: job("SUCCESS"), approval: approval("consumed") }, "deployed"],
		["the deploy failed", { plan: job("SUCCESS"), deploy: job("FAILED"), approval: approval("consumed") }, "deploy_failed"],
		["a reviewed-plan request pending", { plan: null, deploy: null, approval: approval("pending") }, "awaiting_approval"],
	])("%s", (_name, state, route) => {
		expect(routeOfState(state)).toBe(route);
	});
});

describe("the sync check after the fallback moves", () => {
	/** The sync DESIGN_FILE job's metadata: `ENV` changed. */
	const metadata = {
		design_file_result: {
			mode: "plan",
			project: "shop",
			has_changes: true,
			refusal: "",
			counts: { environments: 0, components: 0, updates: 1, addon_enables: 0, addon_updates: 0 },
			plan: {
				project_id: "proj-1",
				environments: [
					{
						name: "prod",
						action: "unchanged",
						id: ENV,
						problems: [],
						components: [{ kind: "cluster", action: "update", changes: [{ field: "node_desired_size", to: 3 }] }],
						addons: [],
					},
				],
			},
		},
	};

	/** A fake GitHub where the merge commit already carries the sync check (id 77). */
	function github(): FakeGitHub {
		const base = fakeGitHub();
		const inner = base.fetch;
		base.fetch = async (input, init) => {
			const url = new URL(input);
			if ((init.method ?? "GET") === "GET" && /\/commits\/[^/]+\/check-runs$/.test(url.pathname)) {
				base.calls.push({ method: "GET", path: url.pathname, query: url.search, body: null });
				return Response.json({ check_runs: [{ id: 77 }] });
			}
			return inner(input, init);
		};
		return base;
	}

	/** Refresh collaborators over `gh`, with `ENV` in `state`. */
	function refreshDeps(gh: FakeGitHub, state: SyncEnvironmentState, overrides: Partial<SyncRefreshDeps> = {}) {
		return {
			pullRequestOfLastSync: vi.fn(async (): Promise<string | null> => PR),
			loadMergedPullRequest: vi.fn(async (): Promise<MergedPullRequest | null> => merged()),
			loadApp: vi.fn(async () => TEST_APP),
			host: vi.fn(async () => githubSyncHost("https://api.github.test", "tok", gh.fetch)),
			loopActor: vi.fn(async (): Promise<Actor | null> => ACTOR),
			syncDesignFileMetadata: vi.fn(async (): Promise<unknown> => metadata),
			reviewedPlansForHead: vi.fn(async () => new Map([[ENV, reviewed()]])),
			syncEnvironmentStates: vi.fn(async () => new Map([[ENV, state]])),
			environmentNames: vi.fn(async () => new Map([[ENV, "prod"]])),
			...overrides,
		} satisfies SyncRefreshDeps;
	}

	/** The check-run updates sent (not lookups). */
	const sent = (gh: FakeGitHub) => gh.calls.filter((c) => c.method !== "GET" && c.path.includes("/check-runs"));

	it("says the deploy is queued after a person approved, updating the merge commit's existing check", async () => {
		const gh = github();
		const d = refreshDeps(gh, {
			plan: { id: FALLBACK_PLAN, status: "SUCCESS" },
			deploy: { id: "deploy-1", status: "QUEUED" },
			approval: { status: "consumed", consumed: true, decidedInConsole: true },
		});
		expect(await refreshSyncCheck(PR, d)).toEqual([{ name: "prod", route: "deploying_approved" }]);
		const calls = sent(gh);
		expect(calls).toHaveLength(1);
		expect(calls[0].method).toBe("PATCH");
		expect(calls[0].path).toMatch(/\/check-runs\/77$/);
		expect(calls[0].body).toEqual(
			expect.objectContaining({
				conclusion: "success",
				output: expect.objectContaining({
					title: "Synced and deploying",
					summary: expect.stringContaining("approved in the console"),
				}),
			}),
		);
		expect(d.syncEnvironmentStates).toHaveBeenCalledWith({
			projectId: "proj-1",
			actorUserId: "installer",
			mergeSha: MERGE,
			environmentIds: [ENV],
			reviewedPlanJobIds: new Map([[ENV, REVIEWED_PLAN]]),
		});
	});

	it("says rejected, and that nothing was deployed", async () => {
		const gh = github();
		await refreshSyncCheck(
			PR,
			refreshDeps(gh, {
				plan: { id: FALLBACK_PLAN, status: "SUCCESS" },
				deploy: null,
				approval: { status: "rejected", consumed: false, decidedInConsole: true },
			}),
		);
		expect(sent(gh)[0].body).toEqual(
			expect.objectContaining({
				conclusion: "neutral",
				output: expect.objectContaining({ summary: expect.stringContaining("rejected; nothing was deployed") }),
			}),
		);
	});

	it("leaves a superseded merge's check, and a merge with no host, alone", async () => {
		const gh = github();
		const state: SyncEnvironmentState = { plan: null, deploy: null, approval: null };
		expect(
			await refreshSyncCheck(PR, refreshDeps(gh, state, { loadMergedPullRequest: vi.fn(async () => merged({ lastSyncedSha: "d".repeat(40) })) })),
		).toBeNull();
		expect(await refreshSyncCheck(PR, refreshDeps(gh, state, { host: vi.fn(async () => null) }))).toBeNull();
		expect(gh.calls).toEqual([]);
	});

	it("is reached by the end of the sync's fallback PLAN and DEPLOY, and of nothing else", async () => {
		const gh = github();
		const d = refreshDeps(gh, { plan: { id: FALLBACK_PLAN, status: "FAILED" }, deploy: null, approval: null });
		const ended = (job_type: "PLAN" | "DEPLOY" | "DESTROY", idempotency_key: string | null) => ({
			job_type,
			project_id: "proj-1",
			environment_id: ENV,
			idempotency_key,
		});
		expect(await refreshSyncCheckAfterJob(ended("PLAN", syncPlanStoredKey(MERGE, ENV)), d)).toBe(true);
		expect(sent(gh)[0].body).toEqual(
			expect.objectContaining({ output: expect.objectContaining({ summary: expect.stringContaining("did not succeed") }) }),
		);
		expect(await refreshSyncCheckAfterJob(ended("DEPLOY", syncDeployStoredKey(MERGE, ENV)), d)).toBe(true);
		expect(await refreshSyncCheckAfterJob(ended("PLAN", null), d)).toBe(false);
		expect(await refreshSyncCheckAfterJob(ended("PLAN", syncDeployStoredKey(MERGE, ENV)), d)).toBe(false);
		expect(await refreshSyncCheckAfterJob(ended("PLAN", syncPlanStoredKey("f".repeat(40), ENV)), d)).toBe(false);
		expect(await refreshSyncCheckAfterJob(ended("DESTROY", syncDeployStoredKey(MERGE, ENV)), d)).toBe(false);
		expect(sent(gh)).toHaveLength(2);
	});

	it("renders a failed deploy as a failure and every route from fixed words", () => {
		const out = renderSyncCheck({
			outcome: "synced",
			environments: [
				{ name: "prod", route: "deploy_failed" },
				{ name: "stage", route: "deployed" },
			],
		});
		expect(out.conclusion).toBe("failure");
		expect(out.title).toBe("Synced; a deploy failed");
		expect(renderSyncCheck({ outcome: "synced", environments: [{ name: "prod", route: "deployed" }] }).title).toBe(
			"Synced and deployed",
		);
	});
});
