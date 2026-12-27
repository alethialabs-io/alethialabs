// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// GIT-G7b (#6937): what a git-managed board says. One case per artboard of the signed-off canvas
// (management/design/git-board-g7b-2026-12-02), with the canvas's example data: acme/shop-infra@main,
// alethia.yaml, synced 3f9c2e1, change pull request #42.

import { describe, expect, it } from "vitest";
import {
	bannerState,
	bannerView,
	designTarget,
	fileUrl,
	type GitBarFacts,
	gitBarState,
	mergeSummary,
	NOTHING_STAGED,
	planCheck,
	planLineView,
	pullRequestAuthor,
	pullRequestOrigin,
	pullRequestUrl,
	RESOLVE_CONFLICT_FIRST,
	refusalNotice,
	renderRefusal,
} from "@/components/design-project/canvas/git-mode/git-board-state";
import { CHANGE_PULL_REQUEST_REFUSALS } from "@/lib/git/change-pr/outcome";
import type { GitBoardState, GitDesignPullRequest, GitLastMerge, GitOpenChange, GitPlanLine } from "@/lib/rpc/procedures/canvas";
import { formatRelative } from "@repo/format";

const SYNCED = "3f9c2e1aa0b1c2d3e4f5";
const MERGE = "8d41b07ff0e1d2c3b4a5";
const TARGET = { repository: "acme/shop-infra", branch: "main", path: "alethia.yaml" };

/** A git-managed project's management state; `last_sync` and the synced commit overridable. */
function management(overrides: Partial<GitBoardState["management"]> = {}): GitBoardState["management"] {
	return {
		project_id: "p-1",
		mode: "git",
		repository: "acme/shop-infra",
		branch: "main",
		path: "alethia.yaml",
		last_synced_sha: SYNCED,
		switch: null,
		last_sync: { status: "synced", merge_sha: SYNCED, pull_request_number: 41 },
		...overrides,
	};
}

/** An opened change pull request #42, as the board reads it. */
const OPENED: GitBoardState["change"] = {
	phase: "done",
	jobId: "job-1",
	status: "opened",
	number: 42,
	url: "https://github.com/acme/shop-infra/pull/42",
	branch: "alethia/change-p-1-3f9c2e1",
	head_sha: "abc",
	created: true,
	conflict: "none",
};

/** Pull request #42, open, with `overrides` (its conflict, its plan lines). */
function open42(overrides: Partial<GitOpenChange> = {}): GitOpenChange {
	return { number: 42, url: "https://github.com/acme/shop-infra/pull/42", conflict: "none", names: [], plan: [], ...overrides };
}

/** A plan line of `environment` in `status`. */
function line(environment: string, status: GitPlanLine["status"], extra: Partial<GitPlanLine> = {}): GitPlanLine {
	return { environment, status, counts: null, verdict: null, ...extra };
}

/** The bar's facts: nothing staged, nothing opened, synced. */
function facts(overrides: Partial<GitBarFacts> = {}): GitBarFacts {
	return {
		target: TARGET,
		lastSyncedSha: SYNCED,
		staged: 0,
		summary: "",
		change: { phase: "none" },
		open: null,
		syncing: false,
		draftMoved: true,
		...overrides,
	};
}

describe("designTarget", () => {
	it("names the repository, branch and file of a git-managed project", () => {
		expect(designTarget(management())).toEqual(TARGET);
	});

	it("is null for a UI-managed project, so nothing git is drawn", () => {
		expect(designTarget(management({ mode: "ui" }))).toBeNull();
	});
});

describe("the banner (canvas section 1)", () => {
	it("synced: the board shows the file at the synced commit", () => {
		const state = bannerState(management());
		expect(state).toEqual({ kind: "synced", sha: SYNCED });
		expect(bannerView(state, TARGET)).toMatchObject({ tier: "active", status: "Synced 3f9c2e1" });
	});

	it("syncing: names the merge being synced and the commit the board still shows", () => {
		const state = bannerState(management({ last_sync: { status: "syncing", merge_sha: MERGE, pull_request_number: 42 } }));
		const view = bannerView(state, TARGET);
		expect(view.status).toBe("Syncing 8d41b07");
		expect(view.detail).toBe("from #42. The board shows 3f9c2e1 until the sync finishes.");
		expect(view.tier).toBe("pending");
	});

	it("sync failed: the board and the file on the branch differ until a sync succeeds", () => {
		const state = bannerState(management({ last_sync: { status: "failed", merge_sha: MERGE, pull_request_number: 42 } }));
		const view = bannerView(state, TARGET);
		expect(state.kind).toBe("failed");
		expect(view.status).toBe("Sync failed at 8d41b07");
		expect(view.detail).toContain("The board still shows 3f9c2e1, so it and the file on main differ until a sync succeeds.");
		expect(view.tier).toBe("failed");
	});

	it("never synced: pull requests open after the first sync", () => {
		const state = bannerState(management({ last_synced_sha: null, last_sync: null }));
		expect(state).toEqual({ kind: "never-synced" });
		expect(bannerView(state, TARGET)).toMatchObject({
			status: "Not synced yet",
			detail: "Pull requests from this board open after the first sync of the file.",
		});
	});

	it("a first sync in flight reads as syncing, not as never synced", () => {
		const state = bannerState(
			management({ last_synced_sha: null, last_sync: { status: "syncing", merge_sha: MERGE, pull_request_number: 12 } }),
		);
		expect(state.kind).toBe("syncing");
	});

	it("links GitHub at the file and the pull request, path segments encoded", () => {
		expect(fileUrl("acme/shop-infra", SYNCED, "deploy/my file.yaml")).toBe(
			`https://github.com/acme/shop-infra/blob/${SYNCED}/deploy/my%20file.yaml`,
		);
		expect(pullRequestUrl("acme/shop-infra", 42)).toBe("https://github.com/acme/shop-infra/pull/42");
	});
});

/** The last merge, #42 at MERGE, with `overrides`. */
function merge42(overrides: Partial<GitLastMerge> = {}): GitLastMerge {
	return { number: 42, mergeSha: MERGE, outcome: "synced", failure: null, environments: [], checkUrl: null, syncedAt: null, ...overrides };
}

/** An environment's road after the merge. */
function road(environment: string, route: GitLastMerge["environments"][number]["route"]): GitLastMerge["environments"][number] {
	return { environment, route, text: route, blockers: [] };
}

describe("the banner, with what the sync recorded (founder ruling 2026-12-04)", () => {
	it("synced: says when, relative to now", () => {
		const view = bannerView(
			bannerState(management({ last_synced_sha: MERGE, last_sync: { status: "synced", merge_sha: MERGE, pull_request_number: 42 } })),
			TARGET,
			merge42({ syncedAt: "2026-12-04T08:00:00.000Z" }),
			(at) => formatRelative(at, new Date("2026-12-04T10:00:00.000Z")),
		);
		expect(view.status).toMatch(/^Synced 8d41b07 · .+/);
	});

	it("sync failed: the check's sentence for the reason, before the drift sentence", () => {
		const view = bannerView(
			bannerState(management({ last_sync: { status: "failed", merge_sha: MERGE, pull_request_number: 42 } })),
			TARGET,
			merge42({ outcome: "failed", failure: { reason: "write_refused", text: "A component in the merged file could not be written as declared." } }),
		);
		expect(view.detail).toBe(
			"A component in the merged file could not be written as declared. The board still shows 3f9c2e1, so it and the file on main differ until a sync succeeds.",
		);
	});

	it("a recorded reason for ANOTHER merge is not borrowed", () => {
		const view = bannerView(
			bannerState(management({ last_sync: { status: "failed", merge_sha: MERGE, pull_request_number: 42 } })),
			TARGET,
			merge42({ mergeSha: "aaaaaaa", failure: { reason: "no_actor", text: "nope" } }),
		);
		expect(view.detail).toContain("The merged file could not be synced.");
	});
});

describe("after the merge (canvas section 6)", () => {
	const synced = bannerState(management());

	it("syncing, deploying, awaiting approval, and the result once settled", () => {
		const syncing = bannerState(management({ last_sync: { status: "syncing", merge_sha: MERGE, pull_request_number: 42 } }));
		expect(mergeSummary(merge42(), syncing)?.label).toBe("#42 merged · Syncing");
		expect(mergeSummary(merge42({ environments: [road("production", "deploying"), road("staging", "deployed")] }), synced)?.label).toBe(
			"#42 merged · Deploying production",
		);
		expect(mergeSummary(merge42({ environments: [road("production", "awaiting_approval")] }), synced)).toMatchObject({
			label: "#42 merged · Awaiting approval",
			awaitingApproval: true,
		});
		expect(
			mergeSummary(merge42({ environments: [road("production", "deployed"), road("staging", "deploy_failed")] }), synced),
		).toMatchObject({ label: "#42 merged · 1 deployed · 1 failed", tier: "failed" });
	});

	it("nothing to say for a failed sync (the banner says it) or before any merge", () => {
		expect(mergeSummary(merge42({ outcome: "failed" }), synced)).toBeNull();
		expect(mergeSummary(null, synced)).toBeNull();
	});
});

describe("the bar (canvas sections 2 and 3)", () => {
	it("nothing staged: matches the file, and Open pull request says why it cannot be pressed", () => {
		const bar = gitBarState(facts());
		expect(bar).toMatchObject({ kind: "idle", label: "Matches alethia.yaml", detail: "3f9c2e1", canDiscard: false });
		expect(bar.primary).toEqual({ action: "open", label: "Open pull request", disabledReason: NOTHING_STAGED });
	});

	it("staged: counts the changes and offers Discard and Open pull request", () => {
		const bar = gitBarState(facts({ staged: 2, summary: "1 added · 1 edited" }));
		expect(bar).toMatchObject({ kind: "staged", label: "2 staged changes", detail: "1 added · 1 edited", canDiscard: true });
		expect(bar.primary).toEqual({ action: "open", label: "Open pull request", disabledReason: null });
	});

	it("staged before the first sync: the button carries the not_synced sentence (refused before the click)", () => {
		const bar = gitBarState(facts({ staged: 1, lastSyncedSha: null }));
		expect(bar.primary.disabledReason).toBe(
			"alethia.yaml hasn't synced to this project yet, so there is no file to change. Pull requests open after the first sync.",
		);
	});

	it("rendering: writing the file, the button pending with its own verb, Discard hidden", () => {
		const bar = gitBarState(facts({ staged: 2, change: { phase: "rendering", jobId: "job-9" } }));
		expect(bar).toMatchObject({
			kind: "rendering",
			label: "Writing alethia.yaml",
			detail: "from 3f9c2e1 and 2 staged changes",
			jobId: "job-9",
			canDiscard: false,
		});
		expect(bar.primary).toMatchObject({ action: "wait", label: "Opening pull request…" });
	});

	it("open, nothing new staged: the primary is View on GitHub", () => {
		const bar = gitBarState(facts({ staged: 2, change: OPENED, open: open42(), draftMoved: false }));
		expect(bar).toMatchObject({ kind: "opened", label: "#42", detail: null, plan: "waiting" });
		expect(bar.pullRequest).toEqual({ number: 42, url: "https://github.com/acme/shop-infra/pull/42" });
		expect(bar.primary.action).toBe("view");
	});

	it("open, the draft moved since: the primary is Update pull request", () => {
		const bar = gitBarState(facts({ staged: 3, change: OPENED, open: open42(), draftMoved: true }));
		expect(bar.primary).toEqual({ action: "update", label: "Update pull request", disabledReason: null });
		expect(bar.detail).toBe("3 staged changes since it was opened");
	});

	it("a refused update does not hide the pull request that is still open", () => {
		const refused: GitBoardState["change"] = { phase: "done", jobId: "job-4", status: "refused", reason: "github_unavailable", conflict: "none" };
		expect(gitBarState(facts({ staged: 1, change: refused, open: open42(), draftMoved: true })).kind).toBe("opened");
	});

	it("no pull request open (merged, closed, or never opened): the bar is back to its staged or idle state", () => {
		expect(gitBarState(facts({ change: OPENED, open: null })).kind).toBe("idle");
		expect(gitBarState(facts({ staged: 1, change: OPENED, open: null })).kind).toBe("staged");
	});
});

describe("the plan check on an open pull request (canvas section 3)", () => {
	it("sums the environments: planning, failed, not planned, passed, or not started", () => {
		expect(planCheck([])).toBe("waiting");
		expect(planCheck([line("production", "running"), line("staging", "queued")])).toBe("planning");
		expect(planCheck([line("production", "succeeded"), line("staging", "failed")])).toBe("failed");
		expect(planCheck([line("production", "succeeded", { verdict: "fail" })])).toBe("failed");
		expect(planCheck([line("production", "skipped"), line("staging", "superseded")])).toBe("not-planned");
		expect(planCheck([line("production", "succeeded", { verdict: "pass" }), line("staging", "skipped")])).toBe("passed");
	});

	it("a planned line says what it changes and whether it verified", () => {
		expect(
			planLineView(line("production", "succeeded", { verdict: "pass", counts: { create: 1, update: 1, delete: 0, replace: 0 } })),
		).toEqual({ environment: "production", status: "Planned", tier: "active", detail: "1 to add · 1 to change · 0 to destroy · verified" });
		expect(planLineView(line("production", "succeeded", { verdict: "fail" }))).toMatchObject({ status: "Failed", detail: "verification failed" });
		expect(planLineView(line("staging", "queued"))).toMatchObject({ status: "Queued", detail: null });
	});

	it("the chip's dot follows the check", () => {
		const bar = gitBarState(facts({ change: OPENED, open: open42({ plan: [line("production", "failed")] }), draftMoved: false }));
		expect(bar).toMatchObject({ plan: "failed", tier: "failed" });
	});
});

describe("conflicts (canvas section 4, GIT-G9b)", () => {
	it("component_conflict: counts the conflicts; Update waits until the draft changes", () => {
		const open = open42({ conflict: "component_conflict", names: ["production/databases/orders", "production/cluster"] });
		const stuck = gitBarState(facts({ staged: 2, change: OPENED, open, draftMoved: false }));
		expect(stuck).toMatchObject({ kind: "conflict", label: "#42 · 2 conflicts", tier: "failed" });
		expect(stuck.primary).toEqual({ action: "update", label: "Update pull request", disabledReason: RESOLVE_CONFLICT_FIRST });
		expect(gitBarState(facts({ staged: 2, change: OPENED, open, draftMoved: true })).primary.disabledReason).toBeNull();
	});

	it("target_moved: the old file; a new pull request waits for the old one to be closed", () => {
		const bar = gitBarState(facts({ staged: 2, change: OPENED, open: open42({ conflict: "target_moved", names: ["path"] }) }));
		expect(bar).toMatchObject({ kind: "conflict", label: "#42 · Old file" });
		expect(bar.primary.label).toBe("Open new pull request");
		expect(bar.primary.disabledReason).toContain("Close #42 on GitHub first");
	});

	it("base_moved: the branch moved; Update waits while the board syncs the new file", () => {
		const refused: GitBoardState["change"] = { phase: "done", jobId: "job-5", status: "refused", reason: "base_moved", conflict: "base_moved" };
		const syncing = gitBarState(facts({ staged: 2, change: refused, open: open42(), syncing: true }));
		expect(syncing).toMatchObject({ kind: "conflict", label: "#42 · main moved", detail: "2 staged changes" });
		expect(syncing.primary.disabledReason).toBe("The board is syncing the new alethia.yaml.");
		expect(gitBarState(facts({ staged: 2, change: refused, open: open42(), syncing: false })).primary.disabledReason).toBeNull();
	});
});

describe("refusals (canvas section 5 and the copy sheet)", () => {
	it("every refusal code has a decided answer: a notice, or null where the board handles it elsewhere", () => {
		const silent = CHANGE_PULL_REQUEST_REFUSALS.filter((reason) => refusalNotice(reason, TARGET) === null);
		expect(silent).toEqual(["not_found", "not_git_managed"]);
		const shown = CHANGE_PULL_REQUEST_REFUSALS.filter((reason) => !silent.includes(reason));
		expect(shown.map((reason) => refusalNotice(reason, TARGET)?.sentence ?? "").filter((s) => s.length === 0)).toEqual([]);
	});

	it("repository_not_available names the repository and leads to Connectors › GitHub", () => {
		expect(refusalNotice("repository_not_available", TARGET)).toMatchObject({
			sentence: "Alethia can't reach acme/shop-infra. The repository was removed or the GitHub app installation isn't active.",
			steps: ["connectors"],
		});
	});

	it("unsupported_component names the change the file has no section for, and offers Discard", () => {
		expect(refusalNotice("unsupported_component", TARGET, ["production/observability"])).toMatchObject({
			title: "The pull request wasn't opened",
			sentence: "alethia.yaml has no section for one of your staged changes:",
			names: ["production/observability"],
			footer: "Discard that change to open the pull request with the rest. Nothing was written.",
			steps: ["discard"],
		});
	});

	it("render_failed and github_unavailable say nothing was pushed, and offer to try again", () => {
		expect(refusalNotice("render_failed", TARGET)).toMatchObject({
			sentence: "alethia.yaml couldn't be written from your changes. Nothing was pushed.",
			steps: ["view-job", "try-again"],
		});
		expect(refusalNotice("github_unavailable", TARGET)?.steps).toEqual(["try-again"]);
	});

	it("base_moved names the branch that moved", () => {
		expect(refusalNotice("base_moved", TARGET)?.title).toBe("main moved");
	});

	it("renderRefusal reads a refused render's reason and names, and nothing else", () => {
		expect(
			renderRefusal({ phase: "done", jobId: "job-2", status: "refused", reason: "component_conflict", conflict: "component_conflict", names: ["production/databases/orders"] }),
		).toEqual({ reason: "component_conflict", names: ["production/databases/orders"], jobId: "job-2" });
		expect(renderRefusal(OPENED)).toBeNull();
		expect(renderRefusal({ phase: "rendering", jobId: "job-3" })).toBeNull();
		expect(renderRefusal(null)).toBeNull();
	});
});

describe("pull requests from anywhere (canvas section 8)", () => {
	/** An open pull request on the design file, with `overrides`. */
	function pr(overrides: Partial<GitDesignPullRequest> = {}): GitDesignPullRequest {
		return {
			number: 43,
			url: "https://github.com/acme/shop-infra/pull/43",
			kind: "external",
			attribution: { openedVia: null, source: null, agent: null, actedForUserId: null, advisoryAgent: null },
			author: { login: "boris-gh", memberName: null },
			openedForName: null,
			plan: [],
			...overrides,
		};
	}

	it("names the origin on every row", () => {
		expect(pullRequestOrigin(pr({ attribution: { openedVia: "board", source: "board", agent: null, actedForUserId: "u", advisoryAgent: null } }))).toBe("from this board");
		expect(pullRequestOrigin(pr({ attribution: { openedVia: "cli", source: "cli", agent: null, actedForUserId: "u", advisoryAgent: null } }))).toBe("from the CLI");
		expect(
			pullRequestOrigin(
				pr({ attribution: { openedVia: "mcp:abc", source: "mcp", agent: { clientId: "abc", name: "Claude Code", known: true }, actedForUserId: "u", advisoryAgent: null } }),
			),
		).toBe("from Claude Code");
		expect(pullRequestOrigin(pr({ attribution: { openedVia: "rescan", source: "rescan", agent: null, actedForUserId: null, advisoryAgent: null } }))).toBe("re-scan");
		expect(pullRequestOrigin(pr())).toBe("pushed to a branch");
		expect(pullRequestOrigin(pr({ kind: "proposal" }))).toBe("switch to git");
	});

	it("names who opened it: the member acted for, a linked login, a bot, or an unlinked login", () => {
		expect(pullRequestAuthor(pr({ openedForName: "Boris Borisov" }))).toEqual({ text: "Boris Borisov", linked: true });
		expect(pullRequestAuthor(pr({ author: { login: "boris-gh", memberName: "Boris Borisov" } }))).toEqual({
			text: "@boris-gh (Boris Borisov)",
			linked: true,
		});
		expect(pullRequestAuthor(pr({ author: { login: "helper[bot]", memberName: null } }))).toEqual({ text: "@helper[bot] · a bot", linked: false });
		expect(pullRequestAuthor(pr())).toEqual({ text: "@boris-gh · not linked to a member", linked: false });
	});
});
