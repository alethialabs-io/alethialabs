// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// requestChangePullRequest (#8481): the CLI route and the MCP tool reach the board's writer through
// it. These pin that it hands the writer the surface's marker, names an already-opened pull request
// only when it is the one this staged state rendered, and words every refusal.

import { describe, expect, it, vi } from "vitest";
import type { Actor } from "@/lib/authz/types";
import type { ChangePullRequestState, ChangeStart } from "@/lib/git/change-pr/change-pr";
import { CHANGE_PULL_REQUEST_REFUSALS } from "@/lib/git/change-pr/outcome";
import { changeRefusalText } from "@/lib/git/change-pr/refusal-message";
import { type ChangeRequestDeps, requestChangePullRequest } from "@/lib/git/change-pr/request";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/git/change-pr/change-pr", () => ({
	defaultStartDeps: {},
	readChangePullRequestState: vi.fn(),
	startChangePullRequest: vi.fn(),
}));

const ACTOR: Actor = { userId: "u-1", orgId: "org-a", credential: "cli_session" };
const PROJECT = "p-1";

/** Deps answering `start` and `state`, recording the origin the writer was handed. */
function deps(start: ChangeStart, state: ChangePullRequestState = { phase: "none" }) {
	const seen: unknown[] = [];
	const d: ChangeRequestDeps = {
		start: async (_actor, _projectId, origin) => {
			seen.push(origin);
			return start;
		},
		readState: vi.fn(async () => state),
	};
	return { d, seen };
}

const OPENED: ChangePullRequestState = {
	phase: "done",
	jobId: "job-1",
	status: "opened",
	number: 12,
	url: "https://github.com/o/r/pull/12",
	branch: "alethia/change-p-1-abc",
	head_sha: "h",
	created: true,
	conflict: "none",
};

describe("requestChangePullRequest", () => {
	it("hands the writer the surface's marker", async () => {
		const { d, seen } = deps({ ok: true, jobId: "job-1", branch: "b", created: true });
		await requestChangePullRequest(ACTOR, PROJECT, { openedVia: "mcp:client-9" }, d);
		expect(seen).toEqual([{ openedVia: "mcp:client-9" }]);
	});

	it("answers a newly queued render as rendering, without reading the state", async () => {
		const { d } = deps({ ok: true, jobId: "job-1", branch: "b", created: true }, OPENED);
		expect(await requestChangePullRequest(ACTOR, PROJECT, { openedVia: "cli" }, d)).toEqual({
			ok: true, jobId: "job-1", branch: "b", created: true, state: "rendering", pullRequest: null,
		});
		expect(d.readState).not.toHaveBeenCalled();
	});

	it("names the pull request an earlier render of the same staged state opened", async () => {
		const { d } = deps({ ok: true, jobId: "job-1", branch: "b", created: false }, OPENED);
		expect(await requestChangePullRequest(ACTOR, PROJECT, { openedVia: "cli" }, d)).toEqual({
			ok: true, jobId: "job-1", branch: "b", created: false, state: "opened",
			pullRequest: { number: 12, url: "https://github.com/o/r/pull/12", conflict: "none" },
		});
	});

	it("does not name a pull request another render opened", async () => {
		const { d } = deps({ ok: true, jobId: "job-2", branch: "b", created: false }, OPENED);
		expect(await requestChangePullRequest(ACTOR, PROJECT, { openedVia: "cli" }, d)).toMatchObject({
			state: "rendering", pullRequest: null,
		});
	});

	it("words a refusal, naming what conflicts", async () => {
		const { d } = deps({ ok: false, reason: "component_conflict", kinds: ["prod/database"] });
		const got = await requestChangePullRequest(ACTOR, PROJECT, { openedVia: "cli" }, d);
		expect(got).toMatchObject({ ok: false, reason: "component_conflict", kinds: ["prod/database"] });
		expect(got.ok === false && got.message).toContain("prod/database");
		expect(got.ok === false && got.hint).toBeTruthy();
	});

	it("has a sentence for every refusal the writer can answer", () => {
		for (const reason of CHANGE_PULL_REQUEST_REFUSALS) {
			expect({ reason, empty: changeRefusalText(reason).message.length === 0 }).toEqual({ reason, empty: false });
		}
	});
});
