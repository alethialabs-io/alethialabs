// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// #8485: switching who writes a project's design (lib/management-mode/switch.ts). The reads behind it
// (lib/git/sync/last-merge.ts), the proposal and the PDP are recording fakes; the database answers
// each query from a queue and records every update.
//   - The state says where a switch stands, from its render, its pull request and its first sync.
//   - ui → git is refused for a git project, a switch already waiting, staged changes or a running job,
//     and otherwise starts the proposal with the target as given; the project stays `ui`.
//   - A cancel closes the switch's pull request when open (checking its head branch on GitHub) and
//     clears the target, even when GitHub cannot be asked.
//   - git → ui needs `project:leave_git_mode` on the project (the PDP, #8500) and a confirmation, and
//     clears the target. `org:manage_agents`, #8493's stand-in for "org owner", is no longer enough.

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const db = vi.hoisted(() => {
	const results: unknown[][] = [];
	const updates: unknown[] = [];
	return { results, updates };
});

/** A query chain that answers the next queued result, whichever terminal it ends on. */
function chain() {
	const rows = db.results.shift() ?? [];
	const c = {
		from: () => c,
		innerJoin: () => c,
		leftJoin: () => c,
		where: () => c,
		limit: async () => rows,
		then: (resolve: (v: unknown[]) => unknown, reject?: (e: unknown) => unknown) => Promise.resolve(rows).then(resolve, reject),
	};
	return c;
}

vi.mock("@/lib/db", () => ({
	getServiceDb: () => ({ select: () => chain() }),
	withActorScope: vi.fn(async (_actor: unknown, fn: (tx: unknown) => Promise<unknown>) =>
		fn({
			update: () => ({
				set: (values: unknown) => {
					db.updates.push(values);
					return { where: async () => [] };
				},
			}),
		}),
	),
}));

const lastMerge = vi.hoisted(() => ({
	readDesignSource: vi.fn(),
	latestProposalRender: vi.fn(),
	latestSwitchPullRequest: vi.fn(),
	latestMergedPullRequest: vi.fn(),
	syncAttempts: vi.fn(),
}));
vi.mock("@/lib/git/sync/last-merge", () => lastMerge);

const proposal = vi.hoisted(() => ({ startProposal: vi.fn() }));
vi.mock("@/lib/git/pr-loop/proposal", () => ({
	startProposal: proposal.startProposal,
	proposalBranch: (projectId: string) => `alethia/proposal-${projectId.slice(0, 8)}`,
}));

const leaveGit = vi.hoisted(() => ({ settleLoopOnLeavingGit: vi.fn() }));
vi.mock("@/lib/git/pr-loop/leave-git", () => leaveGit);

// The PDP fake answers `allowed` for every question, or, with `only` set, allows that one action
// alone; it records each question as [action, resource].
const pdp = vi.hoisted(() => {
	const state: { allowed: boolean; only: string | null; asked: [string, { type: string; id?: string }][] } = {
		allowed: true,
		only: null,
		asked: [],
	};
	return state;
});
vi.mock("@/lib/authz", () => ({
	getPdp: () => ({
		can: async (_actor: unknown, action: string, resource: { type: string; id?: string }) => {
			pdp.asked.push([action, resource]);
			return { allowed: pdp.only === null ? pdp.allowed : action === pdp.only };
		},
	}),
}));

import { ActionRefusal } from "@/lib/actions/result";
import { type Actor, ForbiddenError } from "@/lib/authz/types";
import type { DesignSource } from "@/lib/git/sync/last-merge";
import {
	type CancelDeps,
	cancelSwitchToGit,
	readManagementState,
	SWITCH_REFUSAL_CODES,
	startSwitchToGit,
	switchToUi,
} from "@/lib/management-mode/switch";
import { TEST_APP } from "../git/pr-loop/fake-github";

const PROJECT = "7c1d2e3f-0000-4000-8000-000000000001";
const PR = "0b6c7f5e-1f4a-4c55-9a51-6f5b2c0e9d11";
const MERGE = "c".repeat(40);
const ACTOR: Actor = { userId: "u-1", orgId: "org-a", credential: "session" };
const RENDERED_AT = new Date("2026-12-02T09:00:00Z");
const TARGET = { repoRowId: "6a1b2c3d-0000-4000-8000-000000000002", branch: "main", path: "alethia.yaml" };

/** A project's design source. */
function source(overrides: Partial<DesignSource> = {}): DesignSource {
	return {
		projectId: PROJECT,
		mode: "ui",
		repoRowId: "repo-row",
		repository: "acme/shop",
		branch: "main",
		path: "alethia.yaml",
		lastSyncedSha: null,
		...overrides,
	};
}

/** A plan result of the switch's first sync. */
function plan(hasChanges: boolean) {
	return {
		design_file_result: {
			mode: "plan",
			project: "shop",
			has_changes: hasChanges,
			refusal: "",
			counts: { environments: 0, components: 0, updates: 0, addon_enables: 0, addon_updates: 0 },
			plan: { project_id: PROJECT, environments: [] },
		},
	};
}

/** The code of the refusal `run` throws. */
async function codeOf(run: Promise<unknown>): Promise<string | undefined> {
	const err = await run.then(
		() => null,
		(e: unknown) => e,
	);
	expect(err).toBeInstanceOf(ActionRefusal);
	return err instanceof ActionRefusal ? err.code : undefined;
}

beforeEach(() => {
	db.results.length = 0;
	db.updates.length = 0;
	pdp.allowed = true;
	pdp.only = null;
	pdp.asked.length = 0;
	for (const fn of Object.values(lastMerge)) fn.mockReset();
	proposal.startProposal.mockReset();
	leaveGit.settleLoopOnLeavingGit.mockReset();
	lastMerge.readDesignSource.mockResolvedValue(source());
	lastMerge.latestProposalRender.mockResolvedValue({ status: "SUCCESS", createdAt: RENDERED_AT });
	lastMerge.latestSwitchPullRequest.mockResolvedValue({ id: PR, number: 3, state: "open", mergeSha: null });
	lastMerge.syncAttempts.mockResolvedValue({ count: 0, latest: null });
});

describe("the management state", () => {
	it("is a plain UI-managed project with no switch", async () => {
		lastMerge.readDesignSource.mockResolvedValue(source({ repoRowId: null, repository: null, branch: null, path: null }));
		expect(await readManagementState(ACTOR, PROJECT)).toEqual({
			project_id: PROJECT,
			mode: "ui",
			repository: null,
			branch: null,
			path: null,
			last_synced_sha: null,
			switch: null,
			last_sync: null,
		});
		expect(lastMerge.readDesignSource).toHaveBeenCalledWith(PROJECT, "org-a");
	});

	it("says where a switch stands: rendering, awaiting its merge, closed, syncing, not started, refused", async () => {
		const cases: Array<[() => void, string, string | null]> = [
			[() => {
				lastMerge.latestProposalRender.mockResolvedValue({ status: "PROCESSING", createdAt: RENDERED_AT });
				lastMerge.latestSwitchPullRequest.mockResolvedValue(null);
			}, "opening_pull_request", null],
			[() => lastMerge.latestSwitchPullRequest.mockResolvedValue(null), "pull_request_not_opened", null],
			[() => {}, "awaiting_merge", null],
			[() => lastMerge.latestSwitchPullRequest.mockResolvedValue({ id: PR, number: 3, state: "closed", mergeSha: null }), "pull_request_closed", null],
			[() => lastMerge.latestSwitchPullRequest.mockResolvedValue({ id: PR, number: 3, state: "merged", mergeSha: MERGE }), "sync_not_started", null],
			[() => {
				lastMerge.latestSwitchPullRequest.mockResolvedValue({ id: PR, number: 3, state: "merged", mergeSha: MERGE });
				lastMerge.syncAttempts.mockResolvedValue({ count: 1, latest: { id: "j", status: "QUEUED", metadata: null } });
			}, "syncing", null],
			[() => {
				lastMerge.latestSwitchPullRequest.mockResolvedValue({ id: PR, number: 3, state: "merged", mergeSha: MERGE });
				lastMerge.syncAttempts.mockResolvedValue({ count: 1, latest: { id: "j", status: "SUCCESS", metadata: plan(true) } });
			}, "refused", "plans_change"],
			[() => {
				lastMerge.latestSwitchPullRequest.mockResolvedValue({ id: PR, number: 3, state: "merged", mergeSha: MERGE });
				lastMerge.syncAttempts.mockResolvedValue({ count: 1, latest: { id: "j", status: "FAILED", metadata: null } });
			}, "refused", "design_failed"],
			[() => {
				lastMerge.latestSwitchPullRequest.mockResolvedValue({ id: PR, number: 3, state: "merged", mergeSha: MERGE });
				lastMerge.syncAttempts.mockResolvedValue({ count: 1, latest: { id: "j", status: "SUCCESS", metadata: plan(false) } });
			}, "refused", "no_actor"],
		];
		for (const [arrange, status, reason] of cases) {
			lastMerge.latestProposalRender.mockResolvedValue({ status: "SUCCESS", createdAt: RENDERED_AT });
			lastMerge.latestSwitchPullRequest.mockResolvedValue({ id: PR, number: 3, state: "open", mergeSha: null });
			lastMerge.syncAttempts.mockResolvedValue({ count: 0, latest: null });
			arrange();
			const state = await readManagementState(ACTOR, PROJECT);
			expect(state.mode).toBe("ui");
			expect(state.switch).toEqual(expect.objectContaining({ status, reason }));
		}
		expect(lastMerge.latestSwitchPullRequest).toHaveBeenCalledWith("repo-row", "main", RENDERED_AT);
	});

	it("says whether a git-managed project's last merge is synced, syncing or failed", async () => {
		lastMerge.readDesignSource.mockResolvedValue(source({ mode: "git", lastSyncedSha: MERGE }));
		lastMerge.latestMergedPullRequest.mockResolvedValue({ id: PR, number: 9, state: "merged", mergeSha: MERGE });
		expect((await readManagementState(ACTOR, PROJECT)).last_sync).toEqual({ status: "synced", merge_sha: MERGE, pull_request_number: 9 });

		lastMerge.readDesignSource.mockResolvedValue(source({ mode: "git", lastSyncedSha: "d".repeat(40) }));
		lastMerge.syncAttempts.mockResolvedValue({ count: 1, latest: { id: "j", status: "CLAIMED", metadata: null } });
		expect((await readManagementState(ACTOR, PROJECT)).last_sync?.status).toBe("syncing");
		lastMerge.syncAttempts.mockResolvedValue({ count: 1, latest: { id: "j", status: "FAILED", metadata: null } });
		const failed = await readManagementState(ACTOR, PROJECT);
		expect(failed.last_sync?.status).toBe("failed");
		expect(failed.switch).toBeNull();

		lastMerge.latestMergedPullRequest.mockResolvedValue(null);
		expect((await readManagementState(ACTOR, PROJECT)).last_sync).toBeNull();
	});

	it("refuses a project outside the caller's org as not found", async () => {
		lastMerge.readDesignSource.mockResolvedValue(null);
		expect(await codeOf(readManagementState(ACTOR, PROJECT))).toBe(SWITCH_REFUSAL_CODES.notFound);
	});
});

describe("starting a switch to git", () => {
	const plain = () => source({ repoRowId: null, repository: null, branch: null, path: null });

	it("starts the proposal with the target as given, and leaves the project UI-managed", async () => {
		lastMerge.readDesignSource.mockResolvedValueOnce(plain());
		db.results.push([{ n: 0 }], [{ n: 0 }]);
		proposal.startProposal.mockResolvedValue({ ok: true, jobId: "render-job" });
		lastMerge.latestSwitchPullRequest.mockResolvedValue(null);
		lastMerge.latestProposalRender.mockResolvedValue({ status: "QUEUED", createdAt: RENDERED_AT });
		const state = await startSwitchToGit(ACTOR, PROJECT, TARGET);
		expect(proposal.startProposal).toHaveBeenCalledWith(ACTOR, PROJECT, TARGET);
		expect(state.mode).toBe("ui");
		expect(state.switch?.status).toBe("opening_pull_request");
	});

	it("is refused for a git project, a waiting switch, staged changes and a running job", async () => {
		lastMerge.readDesignSource.mockResolvedValueOnce(source({ mode: "git" }));
		expect(await codeOf(startSwitchToGit(ACTOR, PROJECT, TARGET))).toBe(SWITCH_REFUSAL_CODES.alreadyGit);
		lastMerge.readDesignSource.mockResolvedValueOnce(source());
		expect(await codeOf(startSwitchToGit(ACTOR, PROJECT, TARGET))).toBe(SWITCH_REFUSAL_CODES.switchPending);
		lastMerge.readDesignSource.mockResolvedValueOnce(plain());
		db.results.push([{ n: 2 }]);
		expect(await codeOf(startSwitchToGit(ACTOR, PROJECT, TARGET))).toBe(SWITCH_REFUSAL_CODES.stagedChanges);
		lastMerge.readDesignSource.mockResolvedValueOnce(plain());
		db.results.push([{ n: 0 }], [{ n: 1 }]);
		expect(await codeOf(startSwitchToGit(ACTOR, PROJECT, TARGET))).toBe(SWITCH_REFUSAL_CODES.runningJob);
		expect(proposal.startProposal).not.toHaveBeenCalled();
	});

	it("passes the proposal's refusals on by code", async () => {
		for (const [reason, code] of [
			["repository_not_available", SWITCH_REFUSAL_CODES.repositoryNotAvailable],
			["not_ui_managed", SWITCH_REFUSAL_CODES.alreadyGit],
			["not_found", SWITCH_REFUSAL_CODES.notFound],
		] as const) {
			lastMerge.readDesignSource.mockResolvedValueOnce(plain());
			db.results.push([{ n: 0 }], [{ n: 0 }]);
			proposal.startProposal.mockResolvedValueOnce({ ok: false, reason });
			expect(await codeOf(startSwitchToGit(ACTOR, PROJECT, TARGET))).toBe(code);
		}
	});
});

describe("cancelling a switch", () => {
	/** Cancel collaborators whose close answers `outcome`. */
	function cancelDeps(outcome: "closed" | "not_open" | "not_ours" | "failed" = "closed") {
		return {
			loadSwitchRepo: vi.fn(async () => ({ repo: { installationId: "100", repositoryId: "4242", owner: "acme", name: "shop" }, registrationId: null })),
			loadApp: vi.fn(async () => TEST_APP),
			closePullRequest: vi.fn(async () => outcome),
		} satisfies CancelDeps;
	}

	it("closes the open switch pull request, naming the project's proposal branch, and clears the target", async () => {
		const d = cancelDeps();
		const result = await cancelSwitchToGit(ACTOR, PROJECT, d);
		expect(d.closePullRequest).toHaveBeenCalledWith(TEST_APP, {
			repo: { installationId: "100", repositoryId: "4242", owner: "acme", name: "shop" },
			number: 3,
			headRef: `alethia/proposal-${PROJECT.slice(0, 8)}`,
		});
		expect(result.pull_request).toBe("closed");
		expect(result.pull_request_number).toBe(3);
		expect(db.updates).toEqual([expect.objectContaining({ design_repo_id: null, design_branch: null, design_path: null })]);
	});

	it("clears the target even when GitHub cannot close the pull request, and says it was left open", async () => {
		for (const outcome of ["failed", "not_ours"] as const) {
			db.updates.length = 0;
			const result = await cancelSwitchToGit(ACTOR, PROJECT, cancelDeps(outcome));
			expect(result.pull_request).toBe("left_open");
			expect(db.updates).toHaveLength(1);
		}
		const already = await cancelSwitchToGit(ACTOR, PROJECT, cancelDeps("not_open"));
		expect(already).toEqual(expect.objectContaining({ pull_request: "none", pull_request_number: null }));
	});

	it("touches GitHub only while the pull request is open", async () => {
		lastMerge.latestSwitchPullRequest.mockResolvedValue({ id: PR, number: 3, state: "merged", mergeSha: MERGE });
		const d = cancelDeps();
		const result = await cancelSwitchToGit(ACTOR, PROJECT, d);
		expect(d.closePullRequest).not.toHaveBeenCalled();
		expect(result.pull_request).toBe("none");
		expect(db.updates).toHaveLength(1);
	});

	it("is refused when no switch is waiting", async () => {
		lastMerge.readDesignSource.mockResolvedValueOnce(source({ mode: "git" }));
		expect(await codeOf(cancelSwitchToGit(ACTOR, PROJECT, cancelDeps()))).toBe(SWITCH_REFUSAL_CODES.notSwitching);
		lastMerge.readDesignSource.mockResolvedValueOnce(source({ repoRowId: null }));
		expect(await codeOf(cancelSwitchToGit(ACTOR, PROJECT, cancelDeps()))).toBe(SWITCH_REFUSAL_CODES.notSwitching);
		expect(db.updates).toEqual([]);
	});
});

describe("switching back to the console", () => {
	beforeEach(() => {
		lastMerge.readDesignSource.mockResolvedValue(source({ mode: "git", lastSyncedSha: MERGE }));
		lastMerge.latestMergedPullRequest.mockResolvedValue(null);
	});

	it("clears the target and the synced commit for a confirmed owner", async () => {
		await switchToUi(ACTOR, PROJECT, true);
		expect(db.updates).toEqual([
			expect.objectContaining({ management_mode: "ui", design_repo_id: null, design_branch: null, design_path: null, last_synced_sha: null }),
		]);
	});

	it("ends the loop on the open pull requests of the branch it read, after the write (#8501)", async () => {
		leaveGit.settleLoopOnLeavingGit.mockImplementation(async () => {
			expect(db.updates).toHaveLength(1);
		});
		await switchToUi(ACTOR, PROJECT, true);
		expect(leaveGit.settleLoopOnLeavingGit).toHaveBeenCalledWith(ACTOR, { projectId: PROJECT, repoRowId: "repo-row", branch: "main" });
	});

	it("asks the PDP for project:leave_git_mode on this project, and nothing else", async () => {
		await switchToUi(ACTOR, PROJECT, true);
		expect(pdp.asked).toEqual([["leave_git_mode", { type: "project", id: PROJECT }]]);
	});

	it("is refused to someone without project:leave_git_mode, before any confirmation", async () => {
		pdp.allowed = false;
		await expect(switchToUi(ACTOR, PROJECT, true)).rejects.toBeInstanceOf(ForbiddenError);
		await expect(switchToUi(ACTOR, PROJECT, false)).rejects.toBeInstanceOf(ForbiddenError);
		await expect(switchToUi(ACTOR, PROJECT, true)).rejects.toMatchObject({
			action: "leave_git_mode",
			resource: { type: "project", id: PROJECT },
		});
		expect(db.updates).toEqual([]);
		expect(leaveGit.settleLoopOnLeavingGit).not.toHaveBeenCalled();
	});

	it("is refused to someone who holds org:manage_agents but not project:leave_git_mode (#8500)", async () => {
		pdp.only = "manage_agents";
		await expect(switchToUi(ACTOR, PROJECT, true)).rejects.toBeInstanceOf(ForbiddenError);
		expect(db.updates).toEqual([]);
	});

	it("is allowed to someone who holds project:leave_git_mode alone", async () => {
		pdp.only = "leave_git_mode";
		await switchToUi(ACTOR, PROJECT, true);
		expect(db.updates).toEqual([expect.objectContaining({ management_mode: "ui" })]);
	});

	it("is refused without a confirmation", async () => {
		expect(await codeOf(switchToUi(ACTOR, PROJECT, false))).toBe(SWITCH_REFUSAL_CODES.confirmationRequired);
		expect(db.updates).toEqual([]);
		expect(leaveGit.settleLoopOnLeavingGit).not.toHaveBeenCalled();
	});

	it("is refused for a project that is not git-managed", async () => {
		lastMerge.readDesignSource.mockResolvedValue(source());
		expect(await codeOf(switchToUi(ACTOR, PROJECT, true))).toBe(SWITCH_REFUSAL_CODES.switchPending);
		lastMerge.readDesignSource.mockResolvedValue(source({ repoRowId: null }));
		expect(await codeOf(switchToUi(ACTOR, PROJECT, true))).toBe(SWITCH_REFUSAL_CODES.alreadyUi);
	});
});
