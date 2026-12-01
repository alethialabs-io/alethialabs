// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// A minimal in-test stand-in for the GitHub REST calls the pull-request loop makes: the contents read
// and write, the check-run create and update, a branch create, and the pull request list, open and
// update. It answers through the `fetch` seam of lib/git/github-app/api.ts
// and records every request, so a test asserts on what the loop SENT to GitHub. It is not the fake
// GitHub server of GIT-G13 (#6888) — only the boundary these unit tests need.

import { generateKeyPairSync } from "node:crypto";
import type { GitHubAppCredentials } from "@/lib/git/github-app/credentials";

/** An App's credentials for a test: nothing here signs a real request. */
export const TEST_APP: GitHubAppCredentials = {
	registrationId: null,
	webHost: "github.com",
	apiBaseUrl: "https://api.github.test",
	appId: "1",
	slug: "alethia-test",
	clientId: "c",
	clientSecret: "s",
	webhookSecret: "w",
	privateKey: generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey,
};

/** One recorded request. */
export interface FakeGitHubCall {
	method: string;
	path: string;
	query: string;
	body: Record<string, unknown> | null;
}

/** A file the fake serves at a ref. */
export interface FakeFile {
	sha: string;
	content: string;
}

/** The fake: its `fetch`, the files it serves by `ref → path`, and the calls it saw. */
export interface FakeGitHub {
	fetch: (input: string, init: RequestInit) => Promise<Response>;
	files: Map<string, Map<string, FakeFile>>;
	calls: FakeGitHubCall[];
	/** The check-run bodies sent, create and update, in order. */
	checks(): Array<Record<string, unknown>>;
}

/** Narrows a parsed JSON body to an object. */
function asObject(value: unknown): Record<string, unknown> | null {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
	return Object.fromEntries(Object.entries(value));
}

/**
 * Builds a fake serving `files` (ref → path → file) and the branches `refs` (name → commit). A branch
 * created through the fake starts with the files of the commit it was created at.
 */
export function fakeGitHub(
	files: Record<string, Record<string, FakeFile>> = {},
	refs: Record<string, string> = {},
): FakeGitHub {
	const served = new Map(Object.entries(files).map(([ref, byPath]) => [ref, new Map(Object.entries(byPath))]));
	const calls: FakeGitHubCall[] = [];
	const branches = new Map<string, string>(Object.entries(refs));
	const pulls: Array<{ number: number; head: string; url: string }> = [];
	let nextCheckId = 9000;
	const fake: FakeGitHub = {
		files: served,
		calls,
		checks: () =>
			calls.filter((c) => c.path.includes("/check-runs")).map((c) => c.body ?? {}),
		async fetch(input, init) {
			const url = new URL(input);
			const body = typeof init.body === "string" ? asObject(JSON.parse(init.body)) : null;
			const method = init.method ?? "GET";
			calls.push({ method, path: url.pathname, query: url.search, body });
			const contents = url.pathname.match(/^\/repos\/[^/]+\/[^/]+\/contents\/(.+)$/);
			if (method === "GET" && contents) {
				const path = contents[1].split("/").map(decodeURIComponent).join("/");
				const file = served.get(url.searchParams.get("ref") ?? "")?.get(path);
				if (!file) return Response.json({ message: "Not Found" }, { status: 404 });
				const encoded = Buffer.from(file.content, "utf8").toString("base64");
				return Response.json({ type: "file", sha: file.sha, size: file.content.length, encoding: "base64", content: encoded });
			}
			if (method === "POST" && /\/check-runs$/.test(url.pathname)) {
				nextCheckId += 1;
				return Response.json({ id: nextCheckId }, { status: 201 });
			}
			const patch = url.pathname.match(/\/check-runs\/(\d+)$/);
			if (method === "PATCH" && patch) return Response.json({ id: Number(patch[1]) });
			const ref = url.pathname.match(/\/git\/ref\/heads\/(.+)$/);
			if (method === "GET" && ref) {
				const branch = ref[1].split("/").map(decodeURIComponent).join("/");
				return branches.has(branch)
					? Response.json({ object: { sha: branches.get(branch) } })
					: Response.json({ message: "Not Found" }, { status: 404 });
			}
			if (method === "POST" && /\/git\/refs$/.test(url.pathname)) {
				const name = String(body?.ref ?? "").replace(/^refs\/heads\//, "");
				if (branches.has(name)) return Response.json({ message: "Reference already exists" }, { status: 422 });
				branches.set(name, String(body?.sha ?? ""));
				served.set(name, new Map(served.get(String(body?.sha ?? "")) ?? []));
				return Response.json({ ref: body?.ref }, { status: 201 });
			}
			if (method === "PUT" && contents) {
				const path = contents[1].split("/").map(decodeURIComponent).join("/");
				const branch = String(body?.branch ?? "");
				const content = Buffer.from(String(body?.content ?? ""), "base64").toString("utf8");
				const files = served.get(branch) ?? new Map<string, FakeFile>();
				files.set(path, { sha: `blob-${calls.length}`, content });
				served.set(branch, files);
				const commit = `${calls.length}`.padStart(40, "e");
				branches.set(branch, commit);
				return Response.json({ commit: { sha: commit } });
			}
			if (method === "GET" && /\/pulls$/.test(url.pathname)) {
				const head = (url.searchParams.get("head") ?? "").split(":")[1] ?? "";
				return Response.json(pulls.filter((p) => p.head === head).map((p) => ({ number: p.number, html_url: p.url })));
			}
			if (method === "POST" && /\/pulls$/.test(url.pathname)) {
				const number = pulls.length + 1;
				pulls.push({ number, head: String(body?.head ?? ""), url: `https://github.test/pull/${number}` });
				return Response.json({ number, html_url: `https://github.test/pull/${number}` }, { status: 201 });
			}
			const pull = url.pathname.match(/\/pulls\/(\d+)$/);
			if (method === "PATCH" && pull) return Response.json({ number: Number(pull[1]), html_url: `https://github.test/pull/${pull[1]}` });
			return Response.json({ message: "unexpected call" }, { status: 500 });
		},
	};
	return fake;
}
