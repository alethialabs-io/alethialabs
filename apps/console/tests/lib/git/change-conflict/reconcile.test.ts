// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// GIT-G9b (#6884): an open change pull request after `alethia.yaml` moved, against a fake GitHub API.
//   - Reconcile after a sync: a change that still applies is rendered again as the person who asked
//     for it; one that touches a component the move also changed is marked `component_conflict`,
//     naming it, with nothing written; a moved repository, branch or path is marked `target_moved`
//     and not followed. Each is decided once.
//   - The render's end carries the open pull request forward: the SAME branch is moved onto the
//     design branch's head and the new file committed there, so the same pull request is updated.
//     One open on another target is refused `target_moved`, with nothing written.
//   - A start is refused while a conflict stands and its staged rows are as they were; re-staging
//     them lifts it.

import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({ getServiceDb: vi.fn(), withActorScope: vi.fn(), withScope: vi.fn() }));

import type { Actor } from "@/lib/authz/types";
import { githubChangeHost } from "@/lib/git/change-conflict/branch";
import { stagedRowKey } from "@/lib/git/change-conflict/identity";
import { type ReconcileDeps, reconcileChangePullRequest } from "@/lib/git/change-conflict/reconcile";
import {
	advanceAfterChangeRender,
	type ChangeEndDeps,
	type ChangeStartDeps,
	type ChangeTarget,
	startChangePullRequest,
} from "@/lib/git/change-pr/change-pr";
import { changeBranch, changeJobKey } from "@/lib/git/change-pr/keys";
import type { ChangeHistory, OpenChange } from "@/lib/git/change-pr/open-change";
import type { OpenedChangeOutcome } from "@/lib/git/change-pr/outcome";
import type { StagedRow } from "@/lib/git/change-pr/overlay";
import type { DesignFileInputs } from "@/lib/jobs/design-file-snapshot";
import { type FakeGitHub, fakeGitHub, TEST_APP } from "../pr-loop/fake-github";

const PROJECT = "5e0c7f5e-1f4a-4c55-9a51-6f5b2c0e9d33";
const PROD = "11111111-1111-4111-8111-111111111111";
const OLD = "a".repeat(40);
const NEW = "b".repeat(40);
const OLD_HEAD = "1".repeat(40);
const NEW_HEAD = "2".repeat(40);
const DIGEST = "d".repeat(32);
const ACTOR: Actor = { userId: "u1", orgId: "o1", credential: "cli_session" };
const ENVS = [{ id: PROD, name: "prod", is_default: true }];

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
// Another pull request merged: `orders` moved to aurora. `users` is untouched.
const NEW_FILE = OLD_FILE.replace("engine: postgres\n        - name: users", "engine: aurora\n        - name: users");
const RENDERED = `${NEW_FILE}# rendered\n`;

const TARGET = { repoRowId: "repo-row", branch: "main", path: "alethia.yaml" };

/** The project's design target, synced at `lastSyncedSha`; `over` moves any part. */
function changeTarget(lastSyncedSha: string, over: Partial<ChangeTarget> = {}): ChangeTarget {
	return {
		orgId: "o1",
		projectName: "shop",
		branch: "main",
		path: "alethia.yaml",
		lastSyncedSha,
		repoRowId: "repo-row",
		repo: { installationId: "100", repositoryId: "4242", owner: "acme", name: "shop" },
		registrationId: null,
		...over,
	};
}

/** The opened outcome of the change pull request #1, rendered onto `OLD`. */
function openedOutcome(over: Partial<OpenedChangeOutcome> = {}): OpenedChangeOutcome {
	return {
		status: "opened",
		number: 1,
		url: "https://github.test/pull/1",
		branch: changeBranch(PROJECT, OLD),
		head_sha: "e".repeat(40),
		created: true,
		conflict: "none",
		target: { repo_row_id: "repo-row", branch: "main", path: "alethia.yaml" },
		...over,
	};
}

/** The project's open change pull request #1, rendered onto `OLD` by u1. */
function openChange(outcome: OpenedChangeOutcome = openedOutcome()): OpenChange {
	return { jobId: "job-old", userId: "u1", baseSha: OLD, target: TARGET, outcome };
}

/** A staged row of a prod database. */
function db(name: string, payload: Record<string, unknown> = {}): StagedRow {
	return { environment_id: PROD, component_type: "database", op: "UPDATE", payload: { name, ...payload } };
}

/**
 * The fake GitHub, plus a design branch `main` whose head can move and the forced ref update a rebase
 * sends (which the shared fake does not answer): a moved branch then holds the files of its new commit.
 */
function repo(): FakeGitHub & { moveMain(sha: string): void } {
	const gh = fakeGitHub(
		{
			[OLD]: { "alethia.yaml": { sha: "blob-old", content: OLD_FILE } },
			[OLD_HEAD]: { "alethia.yaml": { sha: "blob-old", content: OLD_FILE } },
			[NEW]: { "alethia.yaml": { sha: "blob-new", content: NEW_FILE } },
			[NEW_HEAD]: { "alethia.yaml": { sha: "blob-new", content: NEW_FILE } },
			main: { "alethia.yaml": { sha: "blob-old", content: OLD_FILE } },
		},
		{ main: OLD_HEAD },
	);
	let mainHead = OLD_HEAD;
	const inner = gh.fetch;
	return {
		...gh,
		moveMain(sha: string) {
			mainHead = sha;
			gh.files.set("main", new Map(gh.files.get(sha) ?? []));
		},
		async fetch(input, init) {
			const url = new URL(input);
			const method = init.method ?? "GET";
			if (method === "GET" && url.pathname.endsWith("/git/ref/heads/main")) {
				gh.calls.push({ method, path: url.pathname, query: url.search, body: null });
				return Response.json({ object: { sha: mainHead } });
			}
			const ref = url.pathname.match(/\/git\/refs\/heads\/(.+)$/);
			if (method === "PATCH" && ref) {
				const body: unknown = typeof init.body === "string" ? JSON.parse(init.body) : null;
				const sha = typeof body === "object" && body !== null && "sha" in body ? String(body.sha) : "";
				const force = typeof body === "object" && body !== null && "force" in body ? body.force === true : false;
				gh.calls.push({ method, path: url.pathname, query: url.search, body: { sha, force } });
				gh.files.set(ref[1].split("/").map(decodeURIComponent).join("/"), new Map(gh.files.get(sha) ?? []));
				return Response.json({ object: { sha } });
			}
			return inner(input, init);
		},
	};
}

/** Recording end dependencies over `gh`, the project synced at `lastSyncedSha`. */
function endDeps(gh: FakeGitHub, lastSyncedSha: string, history: ChangeHistory, target: Partial<ChangeTarget> = {}) {
	return {
		readChangeTarget: vi.fn(async () => changeTarget(lastSyncedSha, target)),
		loadApp: vi.fn(async () => TEST_APP),
		host: vi.fn(async () => githubChangeHost("https://api.github.test", "tok", gh.fetch)),
		upsertPullRequest: vi.fn(async () => ({ id: "pr-row", checkRunId: null })),
		recordOutcome: vi.fn(async () => undefined),
		readOpenChange: vi.fn<ChangeEndDeps["readOpenChange"]>(async () => history),
	} satisfies ChangeEndDeps;
}

/** A change render's end onto `baseSha`. */
function renderJob(baseSha: string) {
	return {
		job_type: "DESIGN_FILE",
		idempotency_key: changeJobKey(PROJECT, baseSha, DIGEST),
		execution_metadata: { design_file_result: { mode: "render", project: "shop", file: RENDERED } },
	};
}

/** Recording reconcile dependencies over `gh`; `over` replaces any of them. */
function reconcileDeps(gh: FakeGitHub, over: Partial<ReconcileDeps> = {}) {
	return {
		readChangeTarget: vi.fn<ReconcileDeps["readChangeTarget"]>(over.readChangeTarget ?? (async () => changeTarget(NEW))),
		readOpenChange: vi.fn<ReconcileDeps["readOpenChange"]>(over.readOpenChange ?? (async () => ({ inFlight: false, newestBaseSha: OLD, open: openChange() }))),
		recordOutcome: vi.fn<ReconcileDeps["recordOutcome"]>(async () => undefined),
		loadApp: vi.fn<ReconcileDeps["loadApp"]>(async () => TEST_APP),
		host: vi.fn<ReconcileDeps["host"]>(async () => githubChangeHost("https://api.github.test", "tok", gh.fetch)),
		actorFor: vi.fn<ReconcileDeps["actorFor"]>(over.actorFor ?? (async () => ACTOR)),
		readStagedRows: vi.fn<ReconcileDeps["readStagedRows"]>(over.readStagedRows ?? (async () => [db("users", { engine: "mysql" })])),
		readEnvironments: vi.fn<ReconcileDeps["readEnvironments"]>(async () => ENVS),
		start: vi.fn<ReconcileDeps["start"]>(async () => ({ ok: true, jobId: "job-rebase", branch: "b", created: true })),
	} satisfies ReconcileDeps;
}

/** True when `gh` saw any write. */
function wrote(gh: FakeGitHub): boolean {
	return gh.calls.some((c) => c.method !== "GET");
}

describe("reconciling after a sync", () => {
	it("re-renders a change that still applies, as the person who asked for it", async () => {
		const gh = repo();
		const d = reconcileDeps(gh);
		expect(await reconcileChangePullRequest(PROJECT, d)).toEqual({ kind: "rebasing", jobId: "job-rebase" });
		expect(d.actorFor).toHaveBeenCalledWith("u1", "o1", PROJECT);
		expect(d.start).toHaveBeenCalledWith(ACTOR, PROJECT);
		expect(d.recordOutcome).not.toHaveBeenCalled();
		expect(wrote(gh)).toBe(false);
	});

	it("marks a change to a component the move also changed `component_conflict`, keeps the rows, writes nothing", async () => {
		const gh = repo();
		const hit = db("orders", { size: "large" });
		const d = reconcileDeps(gh, { readStagedRows: async () => [hit, db("users")] });
		expect(await reconcileChangePullRequest(PROJECT, d)).toEqual({
			kind: "marked",
			conflict: "component_conflict",
			names: ["prod/databases/orders"],
		});
		expect(d.recordOutcome).toHaveBeenCalledWith(
			"job-old",
			expect.objectContaining({
				status: "opened",
				number: 1,
				conflict: "component_conflict",
				conflicts: ["prod/databases/orders"],
				conflict_keys: [stagedRowKey(hit)],
				conflict_rows: expect.stringMatching(/^[0-9a-f]{32}$/),
			}),
		);
		expect(d.start).not.toHaveBeenCalled();
		expect(wrote(gh)).toBe(false);

		// Decided once: a pull request already marked is not looked at again.
		const again = reconcileDeps(gh, {
			readOpenChange: async () => ({ inFlight: false, newestBaseSha: OLD, open: openChange(openedOutcome({ conflict: "component_conflict" })) }),
		});
		expect(await reconcileChangePullRequest(PROJECT, again)).toEqual({ kind: "current" });
		expect(again.recordOutcome).not.toHaveBeenCalled();
	});

	it("marks a moved design branch or path `target_moved` and does not follow it", async () => {
		const gh = repo();
		const d = reconcileDeps(gh, { readChangeTarget: async () => changeTarget(NEW, { branch: "trunk", path: "infra/alethia.yaml" }) });
		expect(await reconcileChangePullRequest(PROJECT, d)).toEqual({ kind: "marked", conflict: "target_moved", names: ["branch", "path"] });
		expect(d.recordOutcome).toHaveBeenCalledWith("job-old", expect.objectContaining({ conflict: "target_moved", moved: ["branch", "path"] }));
		expect(d.start).not.toHaveBeenCalled();
		expect(gh.calls).toEqual([]);

		const again = reconcileDeps(gh, {
			readChangeTarget: async () => changeTarget(NEW, { repoRowId: "other-repo" }),
			readOpenChange: async () => ({ inFlight: false, newestBaseSha: OLD, open: openChange(openedOutcome({ conflict: "target_moved" })) }),
		});
		expect(await reconcileChangePullRequest(PROJECT, again)).toEqual({ kind: "current" });
		expect(again.recordOutcome).not.toHaveBeenCalled();
	});

	it("does nothing without an open change, while a render is in flight, or when the change is current", async () => {
		const gh = repo();
		expect(await reconcileChangePullRequest(PROJECT, reconcileDeps(gh, { readOpenChange: async () => ({ inFlight: false, newestBaseSha: OLD, open: null }) }))).toEqual({
			kind: "none",
		});
		expect(await reconcileChangePullRequest(PROJECT, reconcileDeps(gh, { readOpenChange: async () => ({ inFlight: true, newestBaseSha: OLD, open: openChange() }) }))).toEqual({
			kind: "in_flight",
		});
		expect(await reconcileChangePullRequest(PROJECT, reconcileDeps(gh, { readChangeTarget: async () => changeTarget(OLD) }))).toEqual({
			kind: "current",
		});
		expect(await reconcileChangePullRequest(PROJECT, reconcileDeps(gh, { readChangeTarget: async () => "not_git_managed" }))).toEqual({
			kind: "none",
		});
		expect(gh.calls).toEqual([]);
	});

	it("re-renders at most once per synced commit: a render onto it that did not open is not retried", async () => {
		const gh = repo();
		const d = reconcileDeps(gh, { readOpenChange: async () => ({ inFlight: false, newestBaseSha: NEW, open: openChange() }) });
		expect(await reconcileChangePullRequest(PROJECT, d)).toEqual({ kind: "deferred", reason: "already_attempted" });
		expect(d.start).not.toHaveBeenCalled();
		expect(gh.calls).toEqual([]);
	});

	it("defers, writing nothing, when the person who asked can no longer edit the project", async () => {
		const gh = repo();
		const d = reconcileDeps(gh, { actorFor: async () => null });
		expect(await reconcileChangePullRequest(PROJECT, d)).toEqual({ kind: "deferred", reason: "no_actor" });
		expect(d.start).not.toHaveBeenCalled();
		expect(wrote(gh)).toBe(false);
	});
});

describe("the render's end after a sync", () => {
	it("moves the same branch onto the design branch's head and updates the same pull request", async () => {
		const gh = repo();
		const branch = changeBranch(PROJECT, OLD);
		// The change pull request, opened onto the design synced at OLD.
		const first = await advanceAfterChangeRender("job-old", renderJob(OLD), "SUCCESS", endDeps(gh, OLD, { inFlight: false, newestBaseSha: OLD, open: null }));
		expect(first).toMatchObject({ status: "opened", number: 1, branch, created: true });
		if (first?.status !== "opened") throw new Error("expected an opened outcome");

		// Another pull request merges; the project syncs NEW; the reconcile re-rendered onto NEW.
		gh.moveMain(NEW_HEAD);
		gh.calls.length = 0;
		const d = endDeps(gh, NEW, { inFlight: false, newestBaseSha: OLD, open: openChange(first) });
		const outcome = await advanceAfterChangeRender("job-rebase", renderJob(NEW), "SUCCESS", d);
		expect(outcome).toMatchObject({ status: "opened", number: 1, branch, created: false, conflict: "none" });

		const resetAt = gh.calls.findIndex((c) => c.method === "PATCH" && c.path.includes("/git/refs/heads/"));
		const putAt = gh.calls.findIndex((c) => c.method === "PUT");
		expect(gh.calls[resetAt]?.path).toContain(`/git/refs/heads/${branch}`);
		expect(gh.calls[resetAt]?.body).toEqual({ sha: NEW_HEAD, force: true });
		expect(gh.calls[putAt]?.body).toMatchObject({ branch, sha: "blob-new" });
		expect(resetAt).toBeGreaterThanOrEqual(0);
		expect(resetAt).toBeLessThan(putAt);
		expect(gh.calls.some((c) => c.method === "POST" && c.path.endsWith("/pulls"))).toBe(false);
		expect(gh.calls.some((c) => c.method === "PATCH" && c.path.endsWith("/pulls/1"))).toBe(true);
	});

	it("refuses `base_moved` and moves nothing when the design branch is past the synced file", async () => {
		const gh = repo();
		gh.moveMain(OLD_HEAD); // the design branch still holds the OLD file, the project synced NEW
		const d = endDeps(gh, NEW, { inFlight: false, newestBaseSha: OLD, open: openChange() });
		expect(await advanceAfterChangeRender("job-rebase", renderJob(NEW), "SUCCESS", d)).toEqual({
			status: "refused",
			reason: "base_moved",
			conflict: "base_moved",
		});
		expect(wrote(gh)).toBe(false);
	});

	it("refuses `target_moved`, writing nothing, while a change pull request is open on another target", async () => {
		const gh = repo();
		gh.moveMain(NEW_HEAD);
		const d = endDeps(gh, NEW, { inFlight: false, newestBaseSha: OLD, open: openChange() }, { path: "infra/alethia.yaml" });
		expect(await advanceAfterChangeRender("job-new", renderJob(NEW), "SUCCESS", d)).toEqual({
			status: "refused",
			reason: "target_moved",
			conflict: "target_moved",
			names: ["path"],
		});
		expect(wrote(gh)).toBe(false);
		expect(d.recordOutcome).toHaveBeenCalledOnce();
	});
});

describe("starting while a conflict stands", () => {
	/** The frozen reads of the project: prod with no components. */
	function inputs(): DesignFileInputs {
		const environments = [{ id: PROD, name: "prod", is_default: true }];
		return {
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
	}

	/** Start dependencies with `rows` staged and `open` as the open change. */
	function startDeps(rows: StagedRow[], open: OpenChange) {
		return {
			readStartTarget: vi.fn<ChangeStartDeps["readStartTarget"]>(async () => ({ lastSyncedSha: NEW })),
			readStagedRows: vi.fn<ChangeStartDeps["readStagedRows"]>(async () => rows),
			readInputs: vi.fn<ChangeStartDeps["readInputs"]>(async () => inputs()),
			pack: vi.fn<ChangeStartDeps["pack"]>(async () => ({})),
			latestAttempt: vi.fn<ChangeStartDeps["latestAttempt"]>(async () => null),
			insertJob: vi.fn<ChangeStartDeps["insertJob"]>(async () => ({ jobId: "job-new", created: true })),
			readOpenChange: vi.fn<ChangeStartDeps["readOpenChange"]>(async () => ({ inFlight: false, newestBaseSha: OLD, open })),
		} satisfies ChangeStartDeps;
	}

	it("is refused, naming the components, until the conflicting rows are re-staged", async () => {
		const hit = db("orders", { size: "large" });
		const gh = repo();
		const r = reconcileDeps(gh, { readStagedRows: async () => [hit] });
		await reconcileChangePullRequest(PROJECT, r);
		const marked = r.recordOutcome.mock.calls[0]?.[1];
		if (marked?.status !== "opened") throw new Error("expected the pull request marked");
		const open = openChange(marked);

		const blocked = startDeps([hit, db("users")], open);
		expect(await startChangePullRequest(ACTOR, PROJECT, 1, blocked)).toEqual({
			ok: false,
			reason: "component_conflict",
			kinds: ["prod/databases/orders"],
		});
		expect(blocked.insertJob).not.toHaveBeenCalled();

		// The person re-staged `orders` after seeing the synced file: the conflict is lifted.
		const restaged = startDeps([db("orders", { size: "large", engine: "aurora" })], open);
		expect(await startChangePullRequest(ACTOR, PROJECT, 1, restaged)).toMatchObject({ ok: true, jobId: "job-new" });
	});

	it("is refused while the open change pull request's target moved", async () => {
		const d = startDeps([db("users")], openChange(openedOutcome({ conflict: "target_moved", moved: ["branch"] })));
		expect(await startChangePullRequest(ACTOR, PROJECT, 1, d)).toEqual({ ok: false, reason: "target_moved", kinds: ["branch"] });
		expect(d.insertJob).not.toHaveBeenCalled();
	});
});
