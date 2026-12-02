// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// #8482: the change writer records how its pull request was opened, and for whom, against a fake
// GitHub API.
//   - The start records the surface that asked on the render job (the CLI, an MCP client); a re-scan
//     and the board record none.
//   - The end records `board`, `cli` or `mcp:<client>` on the pull request row, with the person who
//     asked; a re-scan records `rescan`, acted for nobody.
//   - A CLI or MCP commit carries the `Alethia-Agent` trailer and the body its hidden marker; the
//     board's carries neither.

import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({ getServiceDb: vi.fn(), withActorScope: vi.fn(), withScope: vi.fn() }));

import type { Actor } from "@/lib/authz/types";
import { githubChangeHost } from "@/lib/git/change-conflict/branch";
import {
	advanceAfterChangeRender,
	type ChangeEndDeps,
	type ChangeStartDeps,
	changeOrigin,
	startChangePullRequest,
} from "@/lib/git/change-pr/change-pr";
import { changeJobKey } from "@/lib/git/change-pr/keys";
import type { RequestedVia } from "@/lib/git/pr-loop/opened-via";
import type { DesignFileInputs } from "@/lib/jobs/design-file-snapshot";
import { fakeGitHub, TEST_APP } from "../pr-loop/fake-github";

const PROJECT = "5e0c7f5e-1f4a-4c55-9a51-6f5b2c0e9d33";
const ENV = "11111111-1111-4111-8111-111111111111";
const SYNCED = "a".repeat(40);
const BRANCH_HEAD = "c".repeat(40);
const SYNCED_FILE = "project: shop\nenvironments:\n  - name: prod\n";
const RENDERED = "project: shop\nenvironments:\n  - name: prod\n    components: {}\n";
const ACTOR: Actor = { userId: "u1", orgId: "o1", credential: "session" };
const CLAUDE_CODE = "https://claude.ai/code/oauth/client-metadata.json";

/** The frozen reads of a one-environment project with no components. */
function inputs(): DesignFileInputs {
	return {
		project_id: PROJECT,
		configurations: [],
		project_settings: { id: PROJECT, project_name: "shop", region: "r", iac_version: "1", cloud_identity_id: null, cloud_provider: null },
		cloud_identities: [],
		component_schema: {},
		addon_catalog: {},
		provider_config_keys: {},
		environments: [{ id: ENV, name: "prod", is_default: true }],
		environment_reads: {
			[ENV]: { components: [], addons: { environment: "prod", addons: [] }, byo_charts: { environment: "prod", charts: [] }, iac_source: null },
		},
	};
}

/** Start dependencies that record the job insert. */
function startDeps() {
	return {
		readStartTarget: vi.fn<ChangeStartDeps["readStartTarget"]>(async () => ({ lastSyncedSha: SYNCED })),
		readStagedRows: vi.fn<ChangeStartDeps["readStagedRows"]>(async () => [
			{ environment_id: ENV, component_type: "database", op: "CREATE", payload: { name: "orders", engine: "postgres" } },
		]),
		readInputs: vi.fn<ChangeStartDeps["readInputs"]>(async () => inputs()),
		pack: vi.fn<ChangeStartDeps["pack"]>(async () => ({ design_file: { mode: "render" } })),
		latestAttempt: vi.fn<ChangeStartDeps["latestAttempt"]>(async () => null),
		insertJob: vi.fn<ChangeStartDeps["insertJob"]>(async () => ({ jobId: "job-1", created: true })),
		readOpenChange: vi.fn<ChangeStartDeps["readOpenChange"]>(async () => ({ inFlight: false, newestBaseSha: null, open: null })),
	} satisfies ChangeStartDeps;
}

describe("the start records who asked", () => {
	it("records the CLI and an MCP client on the render job, and nothing for the board or a re-scan", async () => {
		const cases: Array<[RequestedVia | undefined, "change" | "rescan", RequestedVia | null]> = [
			["cli", "change", "cli"],
			[`mcp:${CLAUDE_CODE}`, "change", `mcp:${CLAUDE_CODE}`],
			[undefined, "change", null],
			["cli", "rescan", null],
		];
		for (const [openedVia, kind, recorded] of cases) {
			const d = startDeps();
			await startChangePullRequest(ACTOR, PROJECT, 1, d, kind, openedVia ? { openedVia } : {});
			expect(d.insertJob.mock.calls[0]?.[4]).toBe(recorded);
		}
	});
});

/** End dependencies over a fresh fake repository, with the render requested via `via`. */
function endDeps(via: RequestedVia | null) {
	const gh = fakeGitHub(
		{
			[SYNCED]: { "alethia.yaml": { sha: "blob-synced", content: SYNCED_FILE } },
			[BRANCH_HEAD]: { "alethia.yaml": { sha: "blob-synced", content: SYNCED_FILE } },
			main: { "alethia.yaml": { sha: "blob-synced", content: SYNCED_FILE } },
		},
		{ main: BRANCH_HEAD },
	);
	const deps = {
		readChangeTarget: vi.fn(async () => ({
			orgId: "o1",
			projectName: "shop",
			branch: "main",
			path: "alethia.yaml",
			lastSyncedSha: SYNCED,
			repoRowId: "repo-row",
			repo: { installationId: "100", repositoryId: "4242", owner: "acme", name: "shop" },
			registrationId: null,
		})),
		loadApp: vi.fn(async () => TEST_APP),
		host: vi.fn(async () => githubChangeHost("https://api.github.test", "tok", gh.fetch)),
		upsertPullRequest: vi.fn<ChangeEndDeps["upsertPullRequest"]>(async () => ({ id: "pr-row", checkRunId: null })),
		recordOutcome: vi.fn(async () => undefined),
		readOpenChange: vi.fn<ChangeEndDeps["readOpenChange"]>(async () => ({ inFlight: false, newestBaseSha: null, open: null })),
		readRequestedVia: vi.fn(async () => via),
	} satisfies ChangeEndDeps;
	return { gh, deps };
}

/** A change render's end, asked by user `u1`. */
function renderJob() {
	return {
		job_type: "DESIGN_FILE",
		idempotency_key: changeJobKey(PROJECT, SYNCED, "d".repeat(32)),
		execution_metadata: { design_file_result: { mode: "render", project: "shop", file: RENDERED } },
		user_id: "u1",
	};
}

/** The commit message and pull request body the end sent. */
function sent(gh: ReturnType<typeof fakeGitHub>): { message: string; body: string } {
	const put = gh.calls.find((c) => c.method === "PUT");
	const pull = gh.calls.find((c) => c.method === "POST" && c.path.endsWith("/pulls"));
	return { message: String(put?.body?.message ?? ""), body: String(pull?.body?.body ?? "") };
}

describe("the end records how the pull request was opened", () => {
	it("board: recorded `board` for the person who asked, with no marker", async () => {
		const { gh, deps } = endDeps(null);
		expect(await advanceAfterChangeRender("job-1", renderJob(), "SUCCESS", deps)).toMatchObject({ status: "opened" });
		expect(deps.upsertPullRequest).toHaveBeenCalledWith(expect.objectContaining({ origin: { openedVia: "board", openedForUserId: "u1" } }));
		const { message, body } = sent(gh);
		expect(message).not.toContain("Alethia-Agent");
		expect(body).not.toContain("alethia-agent");
	});

	it("cli: recorded `cli` for the person, the commit trailer and the body marker naming the CLI", async () => {
		const { gh, deps } = endDeps("cli");
		await advanceAfterChangeRender("job-1", renderJob(), "SUCCESS", deps);
		expect(deps.readRequestedVia).toHaveBeenCalledWith("job-1");
		expect(deps.upsertPullRequest).toHaveBeenCalledWith(expect.objectContaining({ origin: { openedVia: "cli", openedForUserId: "u1" } }));
		const { message, body } = sent(gh);
		expect(message).toBe("chore(alethia): update alethia.yaml\n\nAlethia-Agent: alethia-cli");
		expect(body).toMatch(/\n\n<!-- alethia-agent: alethia-cli -->$/);
	});

	it("mcp: recorded with the OAuth client id, and marked with the catalogue's slug", async () => {
		const { gh, deps } = endDeps(`mcp:${CLAUDE_CODE}`);
		await advanceAfterChangeRender("job-1", renderJob(), "SUCCESS", deps);
		expect(deps.upsertPullRequest).toHaveBeenCalledWith(
			expect.objectContaining({ origin: { openedVia: `mcp:${CLAUDE_CODE}`, openedForUserId: "u1" } }),
		);
		expect(sent(gh).message).toMatch(/\n\nAlethia-Agent: claude-code$/);
	});

	it("a writer that reads no surface is the board's", async () => {
		const { deps } = endDeps("cli");
		const { readRequestedVia: _ignored, ...withoutSurface } = deps;
		await advanceAfterChangeRender("job-1", renderJob(), "SUCCESS", withoutSurface);
		expect(withoutSurface.upsertPullRequest).toHaveBeenCalledWith(expect.objectContaining({ origin: { openedVia: "board", openedForUserId: "u1" } }));
	});

	it("rescan: recorded `rescan`, acted for nobody, whatever the job says", () => {
		expect(changeOrigin("rescan", "cli", "u1")).toEqual({ openedVia: "rescan", openedForUserId: null });
		expect(changeOrigin("change", null, "u1")).toEqual({ openedVia: "board", openedForUserId: "u1" });
		expect(changeOrigin("change", "mcp:c1", "u2")).toEqual({ openedVia: "mcp:c1", openedForUserId: "u2" });
	});
});
