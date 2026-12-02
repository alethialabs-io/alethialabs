// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// #8485: closing a cancelled switch's pull request, against a fake GitHub API at the fetch boundary.
// The token asked for is the loop's `comment` token (pull requests write) for the one repository; the
// pull request is read first and closed only when it is open AND its head is the expected branch.

import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({ getServiceDb: vi.fn(), withActorScope: vi.fn() }));

import { closeSwitchPullRequest } from "@/lib/git/sync/switch-close";
import { TEST_APP } from "../pr-loop/fake-github";

const REPO = { installationId: "100", repositoryId: "4242", owner: "acme", name: "shop" };
const HEAD_REF = "alethia/proposal-7c1d2e3f";

/** A fake GitHub: the token mint, and pull request 3 in `state` with head `head`. */
function github(opts: { state?: string; head?: string; mint?: number; read?: number; close?: number } = {}) {
	const calls: Array<{ method: string; path: string; body: unknown }> = [];
	const fetchImpl = async (input: string, init: RequestInit): Promise<Response> => {
		const url = new URL(input);
		const method = init.method ?? "GET";
		calls.push({ method, path: url.pathname, body: typeof init.body === "string" ? JSON.parse(init.body) : null });
		if (url.pathname.endsWith("/access_tokens")) {
			if (opts.mint) return Response.json({ message: "no" }, { status: opts.mint });
			return Response.json(
				{ token: "tok", expires_at: "2099-01-01T00:00:00Z", permissions: { pull_requests: "write", metadata: "read" }, repository_selection: "selected", repositories: [{ id: 4242 }] },
				{ status: 201 },
			);
		}
		if (url.pathname === "/repos/acme/shop/pulls/3") {
			if (method === "GET" && opts.read) return Response.json({ message: "no" }, { status: opts.read });
			if (method === "PATCH" && opts.close) return Response.json({ message: "no" }, { status: opts.close });
			return Response.json({ state: method === "PATCH" ? "closed" : (opts.state ?? "open"), head: { ref: opts.head ?? HEAD_REF } });
		}
		return Response.json({ message: "unexpected" }, { status: 500 });
	};
	return { calls, fetchImpl };
}

describe("closing a cancelled switch's pull request", () => {
	it("mints a pull-requests token for the one repository, reads the pull request, then closes it", async () => {
		const gh = github();
		expect(await closeSwitchPullRequest(TEST_APP, { repo: REPO, number: 3, headRef: HEAD_REF }, gh.fetchImpl)).toBe("closed");
		const mint = gh.calls.find((c) => c.path.endsWith("/access_tokens"));
		expect(mint?.body).toEqual(expect.objectContaining({ repository_ids: [4242], permissions: { pull_requests: "write", metadata: "read" } }));
		expect(gh.calls.filter((c) => c.path.endsWith("/pulls/3")).map((c) => [c.method, c.body])).toEqual([
			["GET", null],
			["PATCH", { state: "closed" }],
		]);
	});

	it("leaves alone a pull request that is not open, or whose head is another branch", async () => {
		const closed = github({ state: "closed" });
		expect(await closeSwitchPullRequest(TEST_APP, { repo: REPO, number: 3, headRef: HEAD_REF }, closed.fetchImpl)).toBe("not_open");
		const other = github({ head: "feature/x" });
		expect(await closeSwitchPullRequest(TEST_APP, { repo: REPO, number: 3, headRef: HEAD_REF }, other.fetchImpl)).toBe("not_ours");
		for (const gh of [closed, other]) expect(gh.calls.some((c) => c.method === "PATCH")).toBe(false);
	});

	it("answers failed for a refused mint, read or close", async () => {
		for (const opts of [{ mint: 403 }, { read: 404 }, { close: 403 }]) {
			const gh = github(opts);
			expect(await closeSwitchPullRequest(TEST_APP, { repo: REPO, number: 3, headRef: HEAD_REF }, gh.fetchImpl)).toBe("failed");
		}
	});
});
