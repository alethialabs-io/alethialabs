// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// GIT-G12 (#6887): the one GitHub read a re-scan makes, against an in-test fake of the REST boundary.
// The token asks for `contents: read` on one repository and nothing that writes; the head is read from
// the branch ref; anything but a full commit id, a refused token or a missing branch reads as null.

import { describe, expect, it } from "vitest";
import { mintPullRequestLoopToken } from "@/lib/git/github-app/app-client";
import { branchHeadFor, readBranchHead } from "@/lib/git/rescan/github-head";
import { fakeGitHub, testApp } from "../github-app/fake-github";

const REPO = { installationId: "99", repositoryId: "5", owner: "acme", name: "shop" };
const SHA = "c".repeat(40);
const EXPIRES = "2026-12-01T13:00:00Z";
const TOKEN = {
	status: 201,
	body: { token: "ghs_s", expires_at: EXPIRES, permissions: { contents: "read", metadata: "read" }, repositories: [{ id: 5 }] },
};

describe("the scan token", () => {
	it("asks for contents read and metadata read on one repository, nothing else", async () => {
		const gh = fakeGitHub({ "POST /app/installations/99/access_tokens": TOKEN });
		const res = await mintPullRequestLoopToken(testApp(), { installationId: "99", repositoryId: "5", access: "scan" }, gh.fetch);
		expect(res.ok).toBe(true);
		expect(gh.requests[0]?.body).toEqual({ repository_ids: [5], permissions: { contents: "read", metadata: "read" } });
	});

	it("refuses a scan token that can write", async () => {
		const gh = fakeGitHub({
			"POST /app/installations/99/access_tokens": {
				status: 201,
				body: { token: "ghs_w", expires_at: EXPIRES, permissions: { contents: "write" }, repositories: [{ id: 5 }] },
			},
		});
		expect(await branchHeadFor(testApp(), REPO, "main", gh.fetch)).toBeNull();
	});
});

describe("reading a branch head", () => {
	it("reads the commit the branch ref points at", async () => {
		const gh = fakeGitHub({
			"POST /app/installations/99/access_tokens": TOKEN,
			"GET /repos/acme/shop/git/ref/heads/release/v2": { body: { object: { sha: SHA } } },
		});
		expect(await branchHeadFor(testApp(), REPO, "release/v2", gh.fetch)).toBe(SHA);
		expect(gh.requests.at(-1)?.method).toBe("GET");
	});

	it("reads nothing for a missing branch, a short id, or a branch name that is not a plain ref", async () => {
		const missing = fakeGitHub({ "POST /app/installations/99/access_tokens": TOKEN });
		expect(await branchHeadFor(testApp(), REPO, "main", missing.fetch)).toBeNull();
		const short = fakeGitHub({ "GET /repos/acme/shop/git/ref/heads/main": { body: { object: { sha: "abc" } } } });
		expect((await readBranchHead("https://api.github.com", "t", REPO, "main", short.fetch)).ok).toBe(false);
		const none = fakeGitHub({});
		expect((await readBranchHead("https://api.github.com", "t", REPO, "../main", none.fetch)).ok).toBe(false);
		expect(none.requests).toEqual([]);
	});
});
