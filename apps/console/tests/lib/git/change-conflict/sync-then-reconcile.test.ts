// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// GIT-G9b (#6884) end to end with GIT-G6 (#6880): a change pull request is opened onto the design synced
// at OLD; another pull request merges; G6's REAL sync end commits `last_synced_sha = NEW`; the reconcile
// that the job-status route runs next then
//   - re-renders a change that still applies, and its end updates the SAME pull request on the moved
//     branch, or
//   - marks a change to a component the merge also changed `component_conflict`, writing nothing.
// One in-memory project row is shared by every step, so the reconcile reads exactly what the sync wrote.

import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({ getServiceDb: vi.fn(), withActorScope: vi.fn(), withScope: vi.fn() }));
vi.mock("@/app/server/actions/projects", () => ({
	getProjectAsFormData: vi.fn(),
	planProject: vi.fn(),
	provisionProject: vi.fn(),
}));

import type { Actor } from "@/lib/authz/types";
import { githubChangeHost } from "@/lib/git/change-conflict/branch";
import { type ReconcileDeps, reconcileChangePullRequest } from "@/lib/git/change-conflict/reconcile";
import {
	advanceAfterChangeRender,
	type ChangeEndDeps,
	type ChangeStartDeps,
	startChangePullRequest,
} from "@/lib/git/change-pr/change-pr";
import { changeBranch, parseChangeJobKey } from "@/lib/git/change-pr/keys";
import type { ChangeHistory } from "@/lib/git/change-pr/open-change";
import type { ChangeOutcome } from "@/lib/git/change-pr/outcome";
import type { StagedRow } from "@/lib/git/change-pr/overlay";
import { githubSyncHost } from "@/lib/git/sync/host";
import { syncJobKey } from "@/lib/git/sync/keys";
import type { MergedPullRequest } from "@/lib/git/sync/store";
import { advanceAfterSyncDesignFile, type MergeSyncDeps } from "@/lib/git/sync/sync";
import type { DesignFileInputs } from "@/lib/jobs/design-file-snapshot";
import { type FakeGitHub, fakeGitHub, TEST_APP } from "../pr-loop/fake-github";

const PROJECT = "5e0c7f5e-1f4a-4c55-9a51-6f5b2c0e9d33";
const MERGED_PR = "0b6c7f5e-1f4a-4c55-9a51-6f5b2c0e9d11";
const PROD = "11111111-1111-4111-8111-111111111111";
const OLD = "a".repeat(40);
const NEW = "b".repeat(40);
const ACTOR: Actor = { userId: "u1", orgId: "o1", credential: "cli_session" };

const OLD_FILE = `project: shop
environments:
  - name: prod
    stage: production
    components:
      databases:
        - name: orders
          engine: postgres
        - name: users
          engine: postgres
`;
// The other pull request moved `orders` to aurora; `users` is untouched.
const NEW_FILE = OLD_FILE.replace("engine: postgres\n        - name: users", "engine: aurora\n        - name: users");

/** One in-memory project and the change history its render jobs record. */
interface World {
	gh: FakeGitHub;
	lastSyncedSha: string;
	jobs: Array<{ id: string; userId: string; key: string; outcome: ChangeOutcome | null }>;
	rows: StagedRow[];
}

/** The fake GitHub: OLD and NEW commits, `main` at OLD, the forced ref update and the sync's reads. */
function world(rows: StagedRow[]): World & { moveMain(sha: string): void } {
	const gh = fakeGitHub(
		{
			[OLD]: { "alethia.yaml": { sha: "blob-old", content: OLD_FILE } },
			[NEW]: { "alethia.yaml": { sha: "blob-new", content: NEW_FILE } },
			main: { "alethia.yaml": { sha: "blob-old", content: OLD_FILE } },
		},
		{ main: OLD },
	);
	let mainHead = OLD;
	const inner = gh.fetch;
	gh.fetch = async (input, init) => {
		const url = new URL(input);
		const method = init.method ?? "GET";
		const record = (body: Record<string, unknown> | null = null) => gh.calls.push({ method, path: url.pathname, query: url.search, body });
		if (method === "GET" && url.pathname.endsWith("/git/ref/heads/main")) {
			record();
			return Response.json({ object: { sha: mainHead } });
		}
		const ref = url.pathname.match(/\/git\/refs\/heads\/(.+)$/);
		if (method === "PATCH" && ref) {
			const body: unknown = typeof init.body === "string" ? JSON.parse(init.body) : null;
			const sha = typeof body === "object" && body !== null && "sha" in body ? String(body.sha) : "";
			record({ sha });
			gh.files.set(ref[1].split("/").map(decodeURIComponent).join("/"), new Map(gh.files.get(sha) ?? []));
			return Response.json({ object: { sha } });
		}
		if (/\/branches\//.test(url.pathname)) {
			record();
			return Response.json({ protected: true });
		}
		if (/\/commits\/[^/]+\/check-runs$/.test(url.pathname)) {
			record();
			return Response.json({ check_runs: [] });
		}
		return inner(input, init);
	};
	const w: World & { moveMain(sha: string): void } = {
		gh,
		lastSyncedSha: OLD,
		jobs: [],
		rows,
		moveMain(sha: string) {
			mainHead = sha;
			gh.files.set("main", new Map(gh.files.get(sha) ?? []));
		},
	};
	return w;
}

/** The change history of the world, as open-change.ts reads it from the render jobs. */
function history(w: World, excludeJobId?: string): ChangeHistory {
	const jobs = [...w.jobs].reverse().filter((j) => j.id !== excludeJobId);
	const newest = jobs[0];
	for (const job of jobs) {
		if (job.outcome?.status !== "opened") continue;
		return {
			inFlight: newest !== undefined && newest.outcome === null,
			newestBaseSha: newest ? (parseChangeJobKey(newest.key)?.baseSha ?? null) : null,
			open: {
				jobId: job.id,
				userId: job.userId,
				baseSha: parseChangeJobKey(job.key)?.baseSha ?? "",
				target: { repoRowId: "repo-row", branch: "main", path: "alethia.yaml" },
				outcome: job.outcome,
			},
		};
	}
	return { inFlight: false, newestBaseSha: null, open: null };
}

/** The project's design target, read from the world's row. */
function target(w: World) {
	return {
		orgId: "o1",
		projectName: "shop",
		branch: "main",
		path: "alethia.yaml",
		lastSyncedSha: w.lastSyncedSha,
		repoRowId: "repo-row",
		repo: { installationId: "100", repositoryId: "4242", owner: "acme", name: "shop" },
		registrationId: null,
	};
}

/** Ends render job `jobId` with a file, through the real change end over the world. */
async function endRender(w: World, jobId: string): Promise<ChangeOutcome | null> {
	const job = w.jobs.find((j) => j.id === jobId);
	if (!job) throw new Error(`no job ${jobId}`);
	const deps: ChangeEndDeps = {
		readChangeTarget: async () => target(w),
		loadApp: async () => TEST_APP,
		host: async () => githubChangeHost("https://api.github.test", "tok", w.gh.fetch),
		upsertPullRequest: async () => ({ id: "pr-row", checkRunId: null }),
		recordOutcome: async (id, outcome) => {
			const recorded = w.jobs.find((j) => j.id === id);
			if (recorded) recorded.outcome = outcome;
		},
		readOpenChange: async (_p, exclude) => history(w, exclude),
	};
	const rendered = { design_file_result: { mode: "render", project: "shop", file: `# rendered onto ${job.key.split(":")[2]?.slice(0, 4)}\n` } };
	return advanceAfterChangeRender(jobId, { job_type: "DESIGN_FILE", idempotency_key: job.key, execution_metadata: rendered }, "SUCCESS", deps);
}

/** Starts a change render as `ACTOR` through the real start over the world. */
async function start(w: World) {
	const environments = [{ id: PROD, name: "prod", is_default: true }];
	const inputs: DesignFileInputs = {
		project_id: PROJECT,
		configurations: [],
		project_settings: { id: PROJECT, project_name: "shop", region: "r", iac_version: "1", cloud_identity_id: null, cloud_provider: null },
		cloud_identities: [],
		component_schema: {},
		addon_catalog: {},
		provider_config_keys: {},
		environments,
		environment_reads: {
			[PROD]: { components: [], addons: { environment: "prod", addons: [] }, byo_charts: { environment: "prod", charts: [] }, iac_source: null },
		},
	};
	const deps: ChangeStartDeps = {
		readStartTarget: async () => ({ lastSyncedSha: w.lastSyncedSha }),
		readStagedRows: async () => w.rows,
		readInputs: async () => inputs,
		pack: async () => ({}),
		latestAttempt: async () => null,
		insertJob: async (_a, _p, _s, key) => {
			const id = `job-${w.jobs.length + 1}`;
			w.jobs.push({ id, userId: ACTOR.userId, key, outcome: null });
			return { jobId: id, created: true };
		},
		readOpenChange: async () => history(w),
	};
	return startChangePullRequest(ACTOR, PROJECT, 1, deps);
}

/** Merges another pull request (main moves to NEW) and runs G6's real sync end, which commits NEW. */
async function mergeAndSync(w: World & { moveMain(sha: string): void }) {
	w.moveMain(NEW);
	const merged: MergedPullRequest = {
		pullRequestId: MERGED_PR,
		number: 12,
		repoRowId: "repo-row",
		headSha: "f".repeat(40),
		mergeSha: NEW,
		mergedAt: new Date("2026-12-01T11:59:00Z"),
		mergedById: "555",
		mergedByLogin: "alice",
		repo: { installationId: "100", repositoryId: "4242", owner: "acme", name: "shop" },
		registrationId: null,
		installationActive: true,
		installedBy: "installer",
		orgId: "o1",
		project: { projectId: PROJECT, orgId: "o1", designBranch: "main", designPath: "alethia.yaml" },
		lastSyncedSha: w.lastSyncedSha,
	};
	const deps: MergeSyncDeps = {
		loadMergedPullRequest: async () => merged,
		loadApp: async () => TEST_APP,
		host: async () => githubSyncHost("https://api.github.test", "tok", w.gh.fetch),
		loopActor: async () => ACTOR,
		enqueueSyncPlan: async () => ({ jobId: "sync-job", created: true }),
		commitSync: async (_a, input) => {
			w.lastSyncedSha = input.mergeSha;
			return "written";
		},
		designRevisionOf: async () => "rev",
		reviewedPlansForHead: async () => new Map(),
		linkedAlethiaUser: async () => null,
		environmentNames: async () => new Map(),
		mayEdit: async () => true,
		mayDeploy: async () => false,
		approvalTtlMinutes: async () => 60,
		now: () => new Date("2026-12-01T12:00:00Z"),
		requestMergeApproval: async () => ({ approvalId: "appr", approved: false }),
		voidMergeApproval: async () => {},
		provision: async () => {},
		planSyncedDesign: async () => {},
	};
	const job: Parameters<typeof advanceAfterSyncDesignFile>[0] = {
		job_type: "DESIGN_FILE",
		idempotency_key: syncJobKey(MERGED_PR, NEW),
		execution_metadata: {
			design_file_result: {
				mode: "plan",
				project: "shop",
				has_changes: false,
				refusal: "",
				counts: { environments: 0, components: 0, updates: 0, addon_enables: 0, addon_updates: 0 },
				plan: { project_id: PROJECT, environments: [] },
			},
		},
	};
	return advanceAfterSyncDesignFile(job, "SUCCESS", deps);
}

/** The reconcile the job-status route runs after the sync, over the world. */
function reconcile(w: World) {
	const deps: ReconcileDeps = {
		readChangeTarget: async () => target(w),
		readOpenChange: async () => history(w),
		recordOutcome: async (id, outcome) => {
			const recorded = w.jobs.find((j) => j.id === id);
			if (recorded) recorded.outcome = outcome;
		},
		loadApp: async () => TEST_APP,
		host: async () => githubChangeHost("https://api.github.test", "tok", w.gh.fetch),
		actorFor: async () => ACTOR,
		readStagedRows: async () => w.rows,
		readEnvironments: async () => [{ id: PROD, name: "prod", is_default: true }],
		start: () => start(w),
	};
	return reconcileChangePullRequest(PROJECT, deps);
}

/** A staged change to a prod database. */
function db(name: string, payload: Record<string, unknown>): StagedRow {
	return { environment_id: PROD, component_type: "database", op: "UPDATE", payload: { name, ...payload } };
}

describe("a real sync followed by the reconcile", () => {
	it("brings a change that still applies onto the merged file, updating the same pull request", async () => {
		const w = world([db("users", { engine: "mysql" })]);
		const first = await start(w);
		if (!first.ok) throw new Error(`start refused: ${first.reason}`);
		expect(await endRender(w, first.jobId)).toMatchObject({ status: "opened", number: 1, created: true, branch: changeBranch(PROJECT, OLD) });

		expect(await mergeAndSync(w)).toEqual({ kind: "no_change" });
		expect(w.lastSyncedSha).toBe(NEW);

		w.gh.calls.length = 0;
		const reconciled = await reconcile(w);
		expect(reconciled).toMatchObject({ kind: "rebasing" });
		if (reconciled.kind !== "rebasing") throw new Error("expected a rebase");
		expect(parseChangeJobKey(w.jobs.find((j) => j.id === reconciled.jobId)?.key)).toMatchObject({ baseSha: NEW });

		const rebased = await endRender(w, reconciled.jobId);
		expect(rebased).toMatchObject({ status: "opened", number: 1, created: false, branch: changeBranch(PROJECT, OLD), conflict: "none" });
		expect(w.gh.calls.some((c) => c.method === "PATCH" && c.path.includes("/git/refs/heads/") && c.body?.sha === NEW)).toBe(true);
		expect(w.gh.calls.some((c) => c.method === "POST" && c.path.endsWith("/pulls"))).toBe(false);

		// And the next reconcile has nothing to do.
		expect(await reconcile(w)).toEqual({ kind: "current" });
	});

	it("marks a change to a component the merge also changed, and writes nothing", async () => {
		const w = world([db("orders", { size: "large" })]);
		const first = await start(w);
		if (!first.ok) throw new Error(`start refused: ${first.reason}`);
		await endRender(w, first.jobId);
		await mergeAndSync(w);

		w.gh.calls.length = 0;
		expect(await reconcile(w)).toEqual({ kind: "marked", conflict: "component_conflict", names: ["prod/databases/orders"] });
		expect(w.gh.calls.some((c) => c.method !== "GET")).toBe(false);
		expect(w.jobs).toHaveLength(1);
		expect(await start(w)).toEqual({ ok: false, reason: "component_conflict", kinds: ["prod/databases/orders"] });
	});
});
