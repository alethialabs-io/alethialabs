// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// GIT-G11 (#6886): the one plan-summary comment on a pull request, against an in-test fake of GitHub's
// issue-comment endpoints.
//   - Three pushes produce ONE comment: created on the first head, edited in place on the next two.
//   - A comment a person deleted is created again; a person's comment that quotes the marker is never
//     edited.
//   - The body is rendered from an allow-list only: an extra field is refused, a name loses its
//     Markdown, and the cost is what the plan's Infracost estimate states, formatted by @repo/format.
//   - A fork, a closed pull request or a stale head posts nothing.

import { formatMonthlyDelta, formatMonthlyRate } from "@repo/format";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({ getServiceDb: vi.fn(), withActorScope: vi.fn(), withScope: vi.fn() }));

import { generateKeyPairSync } from "node:crypto";
import type { GitHubAppCredentials } from "@/lib/git/github-app/credentials";
import { planCostFromBreakdown } from "@/lib/git/pr-comment/cost";
import { commentMarker, githubCommentHost } from "@/lib/git/pr-comment/github-comment-host";
import {
	PLAN_COMMENT_KEY,
	type PlanCommentDeps,
	type PlanCommentLine,
	markPlanCommentNotManaged,
	updatePlanComment,
} from "@/lib/git/pr-comment/plan-comment";
import { PlanCommentRefusedError, renderPlanComment } from "@/lib/git/pr-comment/render";
import type { LockedCommentStore } from "@/lib/git/pr-comment/store";
import type { LoopContext } from "@/lib/git/pr-loop/store";

const API = "https://api.github.test";
const SLUG = "alethia-test";
const BOT = `${SLUG}[bot]`;
const PR_ID = "0b6c7f5e-1f4a-4c55-9a51-6f5b2c0e9d11";
const DIGEST = "fedcba9876543210".repeat(4);
const MARKER = commentMarker(PLAN_COMMENT_KEY);

const APP: GitHubAppCredentials = {
	registrationId: null,
	webHost: "github.com",
	apiBaseUrl: API,
	appId: "1",
	slug: SLUG,
	clientId: "c",
	clientSecret: "s",
	webhookSecret: "w",
	privateKey: generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey,
};

/** One comment the fake holds. */
interface FakeComment {
	id: number;
	body: string;
	user: { login: string; type: string };
}

/** A recorded request. */
interface FakeCall {
	method: string;
	path: string;
}

/** A fake of GitHub's issue-comment endpoints on pull request #7 of acme/shop. */
function fakeComments(initial: FakeComment[] = []) {
	const comments: FakeComment[] = [...initial];
	const calls: FakeCall[] = [];
	let nextId = 500;
	/** A JSON response. */
	const json = (status: number, value: unknown) =>
		new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
	return {
		comments,
		calls,
		async fetch(input: string, init: RequestInit): Promise<Response> {
			const url = new URL(input);
			const method = init.method ?? "GET";
			calls.push({ method, path: url.pathname });
			const parsed: unknown = typeof init.body === "string" ? JSON.parse(init.body) : null;
			const body =
				typeof parsed === "object" && parsed !== null && "body" in parsed && typeof parsed.body === "string"
					? parsed.body
					: "";
			if (url.pathname === "/repos/acme/shop/issues/7/comments") {
				if (method === "GET") {
					const page = Number(url.searchParams.get("page") ?? "1");
					const size = Number(url.searchParams.get("per_page") ?? "30");
					return json(200, comments.slice((page - 1) * size, page * size));
				}
				if (method === "POST") {
					const created = { id: nextId++, body, user: { login: BOT, type: "Bot" } };
					comments.push(created);
					return json(201, created);
				}
			}
			const edit = url.pathname.match(/^\/repos\/acme\/shop\/issues\/comments\/(\d+)$/);
			if (edit && method === "PATCH") {
				const found = comments.find((c) => c.id === Number(edit[1]));
				if (!found) return json(404, { message: "Not Found" });
				found.body = body;
				return json(200, found);
			}
			return json(404, { message: "Not Found" });
		},
		/** The comments carrying the plan marker. */
		planComments: () => comments.filter((c) => c.body.startsWith(MARKER)),
	};
}

/** The live loop context of PR row `PR_ID` at `headSha`. */
function context(headSha: string, over: Partial<LoopContext> = {}): LoopContext {
	return {
		pullRequestId: PR_ID,
		headSha,
		checkRunId: "9001",
		state: "open",
		isFork: false,
		repo: { installationId: "100", repositoryId: "4242", owner: "acme", name: "shop" },
		registrationId: null,
		installationActive: true,
		installedBy: "installer",
		orgId: "org-a",
		project: { projectId: "proj-1", orgId: "org-a", designBranch: "main", designPath: "alethia.yaml" },
		...over,
	};
}

/** The pull request row, held in memory. */
interface Row {
	headSha: string;
	commentId: string | null;
}

/** A row at `headSha` carrying `commentId`. */
function newRow(headSha: string, commentId: string | null = null): Row {
	return { headSha, commentId };
}

/** Dependencies over the fake, with the pull request row held in memory. */
function deps(gh: ReturnType<typeof fakeComments>, row: Row) {
	const breakdowns = new Map<string, unknown>([
		["plan-prod", { currency: "USD", totalMonthlyCost: "250.5", diffTotalMonthlyCost: "12.25" }],
		["plan-stage", { currency: "USD", totalMonthlyCost: "40", diffTotalMonthlyCost: "-5" }],
	]);
	const store: LockedCommentStore = {
		target: async () => ({ number: 7, headSha: row.headSha, commentId: row.commentId }),
		record: async (id) => {
			row.commentId = id;
		},
	};
	return {
		loadApp: vi.fn(async () => APP),
		host: vi.fn(async () => githubCommentHost(API, "tok", SLUG, gh.fetch)),
		planCostBreakdowns: vi.fn(async () => breakdowns),
		withCommentLock: <T>(_id: string, fn: (s: LockedCommentStore) => Promise<T>) => fn(store),
	} satisfies PlanCommentDeps;
}

/** Two planned environments with a verdict and a digest. */
const LINES: PlanCommentLine[] = [
	{ prPlanId: "plan-prod", line: { name: "prod", state: "planned", verdict: "pass", digest: DIGEST } },
	{ prPlanId: "plan-stage", line: { name: "stage", state: "planned", verdict: "warn", digest: DIGEST } },
];

describe("updatePlanComment", () => {
	it("keeps ONE comment across three pushes: created once, then edited in place", async () => {
		const gh = fakeComments([{ id: 1, body: "LGTM", user: { login: "octocat", type: "User" } }]);
		const row = newRow("a".repeat(40));
		const d = deps(gh, row);
		for (const sha of ["a", "b", "c"]) {
			row.headSha = sha.repeat(40);
			await updatePlanComment(context(row.headSha), LINES, d);
		}
		expect(gh.planComments()).toHaveLength(1);
		expect(gh.calls.filter((c) => c.method === "POST")).toHaveLength(1);
		expect(gh.calls.filter((c) => c.method === "PATCH")).toHaveLength(2);
		const [comment] = gh.planComments();
		expect(row.commentId).toBe(String(comment?.id));
		expect(comment?.body).toContain(`\`${"c".repeat(12)}\``);
		// The person's comment is untouched.
		expect(gh.comments[0]?.body).toBe("LGTM");
	});

	it("states each plan's cost as its estimate says, formatted by @repo/format", async () => {
		const gh = fakeComments();
		await updatePlanComment(context("a".repeat(40)), LINES, deps(gh, newRow("a".repeat(40))));
		const body = gh.planComments()[0]?.body ?? "";
		expect(body).toContain(formatMonthlyDelta(12.25, "exact", "USD"));
		expect(body).toContain(formatMonthlyRate(250.5, "exact", "USD"));
		expect(body).toContain(formatMonthlyDelta(-5, "exact", "USD"));
		expect(body).toContain(`**Total monthly cost change:** ${formatMonthlyDelta(7.25, "exact", "USD")}`);
		expect(body).toContain(`planned \`${DIGEST.slice(0, 12)}\``);
	});

	it("creates the comment again when a person deleted it", async () => {
		const gh = fakeComments();
		const row = newRow("a".repeat(40), "999");
		await updatePlanComment(context(row.headSha), LINES, deps(gh, row));
		expect(gh.planComments()).toHaveLength(1);
		expect(row.commentId).toBe(String(gh.planComments()[0]?.id));
	});

	it("finds its own earlier comment by the marker when no id was recorded", async () => {
		const gh = fakeComments([{ id: 42, body: `${MARKER}\nold`, user: { login: BOT, type: "Bot" } }]);
		const row = newRow("a".repeat(40));
		await updatePlanComment(context(row.headSha), LINES, deps(gh, row));
		expect(gh.calls.some((c) => c.method === "POST")).toBe(false);
		expect(row.commentId).toBe("42");
		expect(gh.comments[0]?.body).not.toContain("old");
	});

	it("never edits a person's comment that quotes the marker", async () => {
		const planted = { id: 43, body: `${MARKER}\nplanted`, user: { login: "mallory", type: "User" } };
		const gh = fakeComments([planted]);
		const row = newRow("a".repeat(40));
		await updatePlanComment(context(row.headSha), LINES, deps(gh, row));
		expect(planted.body).toBe(`${MARKER}\nplanted`);
		expect(gh.calls.filter((c) => c.method === "POST")).toHaveLength(1);
		expect(row.commentId).not.toBe("43");
	});

	it("posts nothing for a fork, a closed pull request, or a head the pull request moved past", async () => {
		const gh = fakeComments();
		const row = newRow("b".repeat(40));
		const d = deps(gh, row);
		await updatePlanComment(context("b".repeat(40), { isFork: true }), LINES, d);
		await updatePlanComment(context("b".repeat(40), { state: "closed" }), LINES, d);
		await updatePlanComment(context("a".repeat(40)), LINES, d);
		expect(gh.calls).toHaveLength(0);
		expect(d.host).toHaveBeenCalledTimes(1); // only the stale head got as far as the lock
	});

	it("never throws when GitHub refuses", async () => {
		const d = deps(fakeComments(), newRow("a".repeat(40)));
		d.host.mockImplementation(async () => ({
			upsertComment: async () => {
				throw new Error("boom");
			},
		}));
		await expect(updatePlanComment(context("a".repeat(40)), LINES, d)).resolves.toBeUndefined();
	});
});

describe("markPlanCommentNotManaged (#8501)", () => {
	it("rewrites the existing comment to say the project left git, in fixed words, and again identically", async () => {
		const gh = fakeComments();
		const row = newRow("a".repeat(40));
		const d = deps(gh, row);
		await updatePlanComment(context(row.headSha), LINES, d);
		const notManaged = context(row.headSha, { project: null });
		expect(await markPlanCommentNotManaged(notManaged, d)).toBe(true);
		const first = gh.planComments()[0]?.body ?? "";
		expect(await markPlanCommentNotManaged(notManaged, d)).toBe(true);
		expect(gh.planComments()).toHaveLength(1);
		expect(gh.planComments()[0]?.body).toBe(first);
		expect(first).toContain("this project is no longer managed in git, so this pull request is no longer planned");
		expect(first).not.toContain("prod");
		expect(first).not.toContain(DIGEST.slice(0, 12));
	});

	it("posts no comment on a pull request that never had one", async () => {
		const gh = fakeComments();
		expect(await markPlanCommentNotManaged(context("a".repeat(40), { project: null }), deps(gh, newRow("a".repeat(40))))).toBe(false);
		expect(gh.calls).toHaveLength(0);
	});

	it("changes nothing while a git-managed project still reads the branch, or for a fork", async () => {
		const gh = fakeComments();
		const d = deps(gh, newRow("a".repeat(40), "500"));
		expect(await markPlanCommentNotManaged(context("a".repeat(40)), d)).toBe(false);
		expect(await markPlanCommentNotManaged(context("a".repeat(40), { project: null, isFork: true }), d)).toBe(false);
		expect(gh.calls).toHaveLength(0);
	});
});

describe("renderPlanComment", () => {
	const base = { head_sha: "a".repeat(40) };

	it("refuses a field outside the allow-list", () => {
		expect(() =>
			renderPlanComment({ ...base, environments: [{ name: "prod", state: "planned", log: "secret output" }] }),
		).toThrow(PlanCommentRefusedError);
		expect(() => renderPlanComment({ ...base, environments: [], raw_plan: "x" })).toThrow(PlanCommentRefusedError);
		expect(() =>
			renderPlanComment({
				...base,
				environments: [{ name: "prod", state: "planned", cost: { currency: "USD", delta: 1, total: 2, note: "x" } }],
			}),
		).toThrow(PlanCommentRefusedError);
	});

	it("strips Markdown, links and table pipes from a name", () => {
		const body = renderPlanComment({
			...base,
			environments: [{ name: "prod | [x](https://evil.test) <img>", state: "failed" }],
		});
		expect(body).not.toContain("](");
		expect(body).not.toContain("<img>");
		expect(body).not.toContain("https://");
		const rowLine = body.split("\n").find((l) => l.includes("prod"));
		expect(rowLine?.split("|")).toHaveLength(7);
	});

	it("says a plan whose job never started was not started", () => {
		const body = renderPlanComment({ ...base, environments: [{ name: "prod", state: "failed", failure: "not_started" }] });
		expect(body).toContain("not started");
	});

	it("says 'not estimated' for a planned environment without a cost, and no total", () => {
		const body = renderPlanComment({ ...base, environments: [{ name: "prod", state: "planned" }] });
		expect(body).toContain("not estimated");
		expect(body).not.toContain("Total monthly cost change");
	});

	it("does not sum costs across currencies", () => {
		const body = renderPlanComment({
			...base,
			environments: [
				{ name: "a", state: "planned", cost: { currency: "USD", delta: 1, total: 2 } },
				{ name: "b", state: "planned", cost: { currency: "EUR", delta: 1, total: 2 } },
			],
		});
		expect(body).not.toContain("Total monthly cost change");
	});
});

describe("planCostFromBreakdown", () => {
	it("reads the headline totals only", () => {
		expect(planCostFromBreakdown({ currency: "EUR", totalMonthlyCost: "10.5", diffTotalMonthlyCost: "-1" })).toEqual({
			currency: "EUR",
			delta: -1,
			total: 10.5,
		});
		expect(planCostFromBreakdown({ totalMonthlyCost: "3" })).toEqual({ currency: "USD", delta: null, total: 3 });
	});

	it("states nothing for an absent, unpriced or odd breakdown", () => {
		expect(planCostFromBreakdown(undefined)).toBeNull();
		expect(planCostFromBreakdown({})).toBeNull();
		expect(planCostFromBreakdown({ currency: "dollars", totalMonthlyCost: "1" })).toBeNull();
		expect(planCostFromBreakdown({ totalMonthlyCost: "1e400" })).toBeNull();
	});
});

// #8483: the changed environments the project's setting does not plan on a pull request.
describe("environments skipped by the pull-request plan setting", () => {
	const base = { head_sha: "a".repeat(40) };

	it("gives each a row with the fixed reason and no cost, after the planned rows", () => {
		const body = renderPlanComment({
			...base,
			environments: [{ name: "staging", state: "planned" }],
			skipped_environments: ["prod"],
		});
		const rows = body.split("\n").filter((l) => l.startsWith("| staging") || l.startsWith("| prod"));
		expect(rows).toEqual([
			expect.stringContaining("| staging | planned"),
			"| prod | skipped: this project's settings plan it after the merge, not on a pull request | – | – | – |",
		]);
	});

	it("says the settings skip everything when no environment planned", () => {
		const body = renderPlanComment({ ...base, environments: [], skipped_environments: ["prod", "staging"] });
		expect(body).toContain("this project's settings do not plan any environment this change touches on a pull request");
		expect(body).not.toContain("no existing environment is planned");
		expect(body).toContain("| staging | skipped:");
	});

	it("strips a skipped name like any other and refuses a non-string", () => {
		const body = renderPlanComment({ ...base, environments: [], skipped_environments: ["pr|od](http://x)"] });
		expect(body).toContain("| prodhttpx | skipped:");
		expect(() => renderPlanComment({ ...base, environments: [], skipped_environments: [{ name: "prod" }] })).toThrow(
			PlanCommentRefusedError,
		);
	});

	it("counts skipped rows past the row cap", () => {
		const environments = Array.from({ length: 50 }, (_, i) => ({ name: `env-${i}`, state: "planned" }));
		const body = renderPlanComment({ ...base, environments, skipped_environments: ["prod", "qa"] });
		expect(body).toContain("2 more environment(s) are listed in the console.");
		expect(body).not.toContain("| prod |");
	});

	it("carries the skipped names from the loop into the posted comment", async () => {
		const gh = fakeComments();
		const row = newRow("a".repeat(40));
		await updatePlanComment(context(row.headSha), LINES, deps(gh, row), ["qa"]);
		const body = gh.planComments()[0]?.body ?? "";
		expect(body).toContain("| prod | planned");
		expect(body).toContain("| qa | skipped:");
	});
});
