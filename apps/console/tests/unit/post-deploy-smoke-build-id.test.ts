// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The post-deploy smoke's `build-id` check must read the CONSOLE (#5620).
//
// Deploy run 37760242162 (merge 87ddeb534) failed with "the browser is running build unset" after
// #5621 had fixed the console's runner stage, because the check visited `/` — and on the public host
// an anonymous `/` is routed to the MARKETING container, whose image never sets
// NEXT_PUBLIC_APP_VERSION. Nothing in a unit suite could have said so, because nothing asked WHICH
// app serves the path the check visits.
//
// This test asks. It runs the real check (scripts/e2e/build-id-check.ts) against a fake browser that
// records the path visited, then resolves that path through the edge router production actually
// runs — deploy/prod/Caddyfile.tunnel, mounted by deploy/prod/docker-compose.tunnel.yml, which
// .github/workflows/deploy-console.yml layers on every production deploy — for an ANONYMOUS request
// to the public host, and requires the console upstream.
//
// WHAT THE RESOLVER RANGES OVER, stated so nobody reads it as Caddy:
//   - only the `handle` blocks directly inside the `:80` site, and only their `reverse_proxy`. Any
//     other site-level directive except `encode` (`handle_path`, `route`, `redir`, …) THROWS.
//   - NOT the browser probe in post-deploy-smoke.ts: that it passes its `pathname` to `ctx.visit`
//     is read there, not tested here.
//   - matchers: `path` (exact, `prefix*`, `*suffix`), `host`, and `header` / `header_regexp`, which an
//     anonymous request with no cookies never satisfies. Any other matcher type THROWS, so a new
//     routing rule the resolver cannot read fails this test rather than being silently skipped.
//   - Caddy orders `handle` blocks by its own directive-sort rules. The resolver does not model them:
//     it refuses (throws) when more than one matcher-bearing block matches, and falls to the bare
//     `handle {}` only when none does. That makes order irrelevant for every answer it gives.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
	type Ancestry,
	type AncestryProbe,
	assertServedBuild,
	BUILD_ID_PATH,
	CONSOLE_BUILD,
	consoleChecksVerdict,
	type FetchLike,
	githubAncestry,
	MARKETING_BUILD,
	MARKETING_REPO,
	OTHER_REPO_CHECKS,
	type BuildTarget,
	type ServedBuild,
} from "../../scripts/e2e/build-id-check";

const CONSOLE = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const REPO = join(CONSOLE, "..", "..");
const CADDYFILE = readFileSync(join(REPO, "deploy/prod/Caddyfile.tunnel"), "utf8");
const PROD_COMPOSE = readFileSync(join(REPO, "deploy/prod/docker-compose.prod.yml"), "utf8");
const PUBLIC_HOST = "alethialabs.io";

/** One matcher condition; a matcher is the AND of its conditions. */
type Condition =
	| { kind: "path"; patterns: string[] }
	| { kind: "path_regexp"; pattern: RegExp }
	| { kind: "host"; hosts: string[] }
	| { kind: "header" };

/** A `handle` block: its conditions (empty for the catch-all) and the upstream it proxies to — or
 * {@link REDIRECT} for a block that answers with `redir` and proxies nowhere. */
interface Route {
	label: string;
	conditions: Condition[] | null;
	upstream: string;
}

/** The upstream recorded for a `handle` block that redirects instead of proxying. */
const REDIRECT = "(redirect)";

/** Parses one matcher line (`path /a /b`, `path_regexp [name] re`, `host x`, `header_regexp …`) into a condition. */
function parseCondition(line: string): Condition {
	const [kind, ...args] = line.trim().split(/\s+/);
	if (kind === "path") return { kind: "path", patterns: args };
	if (kind === "path_regexp") {
		// Caddy's form is `path_regexp [<name>] <regexp>`: the regexp is always the last argument.
		const source = args.at(-1);
		if (!source) throw new Error("Caddyfile.tunnel has a path_regexp matcher with no pattern");
		return { kind: "path_regexp", pattern: new RegExp(source) };
	}
	if (kind === "host") return { kind: "host", hosts: args };
	if (kind === "header" || kind === "header_regexp") return { kind: "header" };
	throw new Error(`Caddyfile.tunnel uses matcher "${kind}", which this resolver cannot read`);
}

/** Reads the `handle` routes of the `:80` site in a Caddyfile, in source order. */
function parseRoutes(caddyfile: string): Route[] {
	const lines = caddyfile
		.split("\n")
		.map((l) => l.replace(/#.*$/, "").trimEnd())
		.filter((l) => l.trim() !== "");
	const matchers = new Map<string, Condition[]>();
	const routes: Route[] = [];
	let depth = 0;
	let i = 0;
	while (i < lines.length) {
		const line = lines[i].trim();
		if (depth === 1 && line.startsWith("@")) {
			const [name, ...rest] = line.split(/\s+/);
			if (rest.join(" ") === "{") {
				const conds: Condition[] = [];
				i += 1;
				while (lines[i].trim() !== "}") {
					conds.push(parseCondition(lines[i]));
					i += 1;
				}
				matchers.set(name, conds);
			} else {
				matchers.set(name, [parseCondition(rest.join(" "))]);
			}
			i += 1;
			continue;
		}
		const handle = depth === 1 ? /^handle(?:\s+(\S+))?\s*\{$/.exec(line) : null;
		if (handle) {
			const arg = handle[1];
			let upstream: string | null = null;
			let redirects = false;
			i += 1;
			while (lines[i].trim() !== "}") {
				const proxy = /^reverse_proxy\s+(\S+)$/.exec(lines[i].trim());
				if (proxy) upstream = proxy[1];
				if (/^redir\s/.test(lines[i].trim())) redirects = true;
				i += 1;
			}
			if (upstream && redirects) throw new Error(`handle ${arg ?? "{}"} both proxies and redirects`);
			if (!upstream && redirects) upstream = REDIRECT;
			if (!upstream) throw new Error(`handle ${arg ?? "{}"} has no reverse_proxy`);
			let conditions: Condition[] | null = null;
			if (arg?.startsWith("@")) {
				const named = matchers.get(arg);
				if (!named) throw new Error(`handle ${arg} names an undefined matcher`);
				conditions = named;
			} else if (arg) {
				conditions = [{ kind: "path", patterns: [arg] }];
			}
			routes.push({ label: arg ?? "{catch-all}", conditions, upstream });
			i += 1;
			continue;
		}
		// Any other site-level directive (`handle_path`, `route`, `redir`, …) could route a path this
		// resolver would then misattribute, so it is refused rather than walked past.
		if (depth === 1 && !/^encode\s/.test(line) && line !== "}") {
			throw new Error(`Caddyfile.tunnel has site-level directive "${line}", which this resolver cannot read`);
		}
		if (line.endsWith("{")) depth += 1;
		if (line === "}") depth -= 1;
		i += 1;
	}
	return routes;
}

/** Caddy path matching for the three shapes the resolver supports. */
function pathMatches(pattern: string, pathname: string): boolean {
	if (pattern.endsWith("*")) return pathname.startsWith(pattern.slice(0, -1));
	if (pattern.startsWith("*")) return pathname.endsWith(pattern.slice(1));
	return pathname === pattern;
}

/** Whether an anonymous request (no cookies) for `host` + `pathname` satisfies a condition. */
function conditionHolds(c: Condition, host: string, pathname: string): boolean {
	if (c.kind === "path") return c.patterns.some((p) => pathMatches(p, pathname));
	if (c.kind === "path_regexp") return c.pattern.test(pathname);
	if (c.kind === "host") return c.hosts.includes(host);
	return false;
}

/** The upstream an anonymous request to the public host is proxied to. Throws when ambiguous. */
function upstreamFor(pathname: string): string {
	const routes = parseRoutes(CADDYFILE);
	const hits = routes.filter(
		(r) => r.conditions !== null && r.conditions.every((c) => conditionHolds(c, PUBLIC_HOST, pathname)),
	);
	if (hits.length > 1) {
		throw new Error(`${pathname} matches ${hits.map((h) => h.label).join(", ")} — order would decide`);
	}
	if (hits.length === 1) return hits[0].upstream;
	const fallback = routes.find((r) => r.conditions === null);
	if (!fallback) throw new Error("Caddyfile.tunnel has no catch-all handle");
	return fallback.upstream;
}

/** Runs the real build-id check against a fake browser; returns what it visited and reported. */
async function runCheck(
	served: ServedBuild,
	expected: string | undefined,
	target: BuildTarget = CONSOLE_BUILD,
	ancestry?: AncestryProbe,
) {
	const visited: string[] = [];
	const failures: string[] = [];
	const notes: string[] = [];
	await assertServedBuild(
		target,
		{
			/** Records the visit and answers with the canned page. */
			async read(pathname) {
				visited.push(pathname);
				return served;
			},
		},
		expected,
		{ fail: (why) => failures.push(why), note: (what) => notes.push(what) },
		ancestry,
	);
	return { visited, failures, notes };
}

const SHA = "87ddeb5348b9c0ffee0000000000000000000000";

describe("the edge resolver can tell the apps apart (the controls)", () => {
	it("routes an anonymous / to marketing — the route the check used to read", () => {
		expect(upstreamFor("/")).toBe("marketing:3000");
	});

	it("routes the other zones to their own upstreams", () => {
		expect(upstreamFor("/pricing")).toBe("marketing:3000");
		expect(upstreamFor("/legal/dpa")).toBe("marketing:3000");
		expect(upstreamFor("/docs/cli")).toBe("docs:3000");
		expect(upstreamFor("/dashboard")).toBe("app:3000");
	});

	it("serves News from the blog app and redirects only the old /blog segment", () => {
		expect(upstreamFor("/news")).toBe("blog:3000");
		expect(upstreamFor("/news/feed.xml")).toBe("blog:3000");
		expect(upstreamFor("/blog")).toBe(REDIRECT);
		expect(upstreamFor("/blog/feed.xml")).toBe(REDIRECT);
		// The anchored pattern must not swallow a path that merely starts with "blog".
		expect(upstreamFor("/blogroll")).not.toBe(REDIRECT);
	});

	it("names the console image as the `app` service production runs", () => {
		expect(PROD_COMPOSE).toMatch(/^ {2}app:\n {4}image: "ghcr\.io\/alethialabs-io\/console:/m);
	});

	it("names the marketing image as the `marketing` service production runs", () => {
		expect(PROD_COMPOSE).toMatch(
			/^ {2}marketing:\n(?: {4}\S.*\n)*? {4}image: "ghcr\.io\/alethialabs-io\/marketing:/m,
		);
	});
});

describe("post-deploy smoke: build-id", () => {
	it("reads the build id from exactly one page, and the console serves it", async () => {
		const { visited } = await runCheck({ version: SHA, finalPathname: BUILD_ID_PATH }, SHA);
		expect(visited).toEqual([BUILD_ID_PATH]);
		expect(upstreamFor(visited[0])).toBe("app:3000");
	});

	it("passes only on an exact match", async () => {
		const r = await runCheck({ version: SHA, finalPathname: BUILD_ID_PATH }, SHA);
		expect(r.failures).toEqual([]);
		expect(r.notes.join()).toContain(SHA);
	});

	it("fails when the page carries no build id — it cannot pass on a page that rendered none", async () => {
		const r = await runCheck({ version: null, finalPathname: BUILD_ID_PATH }, SHA);
		expect(r.failures).toHaveLength(1);
		expect(r.failures[0]).toContain("unset");
	});

	it("fails on a different build", async () => {
		const r = await runCheck({ version: "0".repeat(40), finalPathname: BUILD_ID_PATH }, SHA);
		expect(r.failures).toHaveLength(1);
		expect(r.failures[0]).toContain("stale bytes");
	});

	it("fails when the browser was redirected off the console route, even on a matching id", async () => {
		const r = await runCheck({ version: SHA, finalPathname: "/" }, SHA);
		expect(r.failures).toHaveLength(1);
		expect(r.notes).toEqual([]);
	});

	it("says NOT ASSERTED, rather than passing silently, when no SHA was promoted", async () => {
		const r = await runCheck({ version: SHA, finalPathname: BUILD_ID_PATH }, undefined);
		expect(r.failures).toEqual([]);
		expect(r.notes.join()).toContain("NOT ASSERTED");
	});
});

// #5697: the same check, aimed at the marketing site. Its image now sets NEXT_PUBLIC_APP_VERSION in
// the runner stage (dockerfile-runtime-public-env.test.ts), so `/` has a build id worth asserting.
describe("post-deploy smoke: marketing-build-id", () => {
	it("reads the build id from exactly one page, and marketing serves it", async () => {
		const { visited } = await runCheck({ version: SHA, finalPathname: "/" }, SHA, MARKETING_BUILD);
		expect(visited).toEqual([MARKETING_BUILD.path]);
		expect(upstreamFor(visited[0])).toBe("marketing:3000");
	});

	it("passes only on an exact match, and names marketing", async () => {
		const r = await runCheck({ version: SHA, finalPathname: "/" }, SHA, MARKETING_BUILD);
		expect(r.failures).toEqual([]);
		expect(r.notes.join()).toContain(`marketing build ${SHA}`);
	});

	it("fails when marketing's page carries no build id", async () => {
		const r = await runCheck({ version: null, finalPathname: "/" }, SHA, MARKETING_BUILD);
		expect(r.failures).toHaveLength(1);
		expect(r.failures[0]).toContain("the marketing at / is running build unset");
	});

	it("fails on a different marketing build", async () => {
		const r = await runCheck({ version: "0".repeat(40), finalPathname: "/" }, SHA, MARKETING_BUILD);
		expect(r.failures).toHaveLength(1);
		expect(r.failures[0]).toContain("stale bytes");
	});

	it("fails when `/` redirected elsewhere, even on a matching id", async () => {
		const r = await runCheck({ version: SHA, finalPathname: "/login" }, SHA, MARKETING_BUILD);
		expect(r.failures).toHaveLength(1);
		expect(r.notes).toEqual([]);
	});

	it("says NOT ASSERTED when the apps group was retagged rather than rebuilt", async () => {
		const r = await runCheck({ version: "0".repeat(40), finalPathname: "/" }, undefined, MARKETING_BUILD);
		expect(r.failures).toEqual([]);
		expect(r.notes.join()).toContain("NOT ASSERTED");
	});

	it("the two checks read different apps — neither can stand in for the other", () => {
		expect(upstreamFor(CONSOLE_BUILD.path)).toBe("app:3000");
		expect(upstreamFor(MARKETING_BUILD.path)).toBe("marketing:3000");
	});
});

// #9148: web deployed a NEWER marketing build between our read-back of marketing.image.env and the
// smoke. A served sha that descends from the recorded one is newer bytes, not stale ones.
const NEWER = "97457d34aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const RECORDED = "2cf78802bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

/** An ancestry probe with a canned answer that records every comparison it is asked for. */
function cannedAncestry(answer: Ancestry) {
	const asked: Array<[string, string]> = [];
	const probe: AncestryProbe = {
		repo: MARKETING_REPO,
		/** Records the pair and answers with the canned relation. */
		async relate(expected, served) {
			asked.push([expected, served]);
			return answer;
		},
	};
	return { probe, asked };
}

describe("post-deploy smoke: marketing-build-id against a newer web deploy (#9148)", () => {
	it("passes a served sha that descends from the recorded one, and says it is newer", async () => {
		const { probe, asked } = cannedAncestry({ kind: "descendant", status: "ahead" });
		const r = await runCheck({ version: NEWER, finalPathname: "/" }, RECORDED, MARKETING_BUILD, probe);
		expect(asked).toEqual([[RECORDED, NEWER]]);
		expect(r.failures).toEqual([]);
		expect(r.notes.join()).toContain(`descends from the recorded ${RECORDED}`);
	});

	it.each(["behind", "diverged"])("fails a served sha that is %s of the recorded one", async (status) => {
		const { probe } = cannedAncestry({ kind: "not-descendant", status });
		const r = await runCheck({ version: NEWER, finalPathname: "/" }, RECORDED, MARKETING_BUILD, probe);
		expect(r.failures).toHaveLength(1);
		expect(r.failures[0]).toContain("stale bytes");
		expect(r.failures[0]).toContain(status);
	});

	it("says NOT ASSERTED, with the reason, when the comparison could not be made — never a pass", async () => {
		const { probe } = cannedAncestry({ kind: "unknown", reason: "the compare API answered HTTP 502" });
		const r = await runCheck({ version: NEWER, finalPathname: "/" }, RECORDED, MARKETING_BUILD, probe);
		expect(r.failures).toEqual([]);
		expect(r.notes).toHaveLength(1);
		expect(r.notes[0]).toMatch(/^NOT ASSERTED/);
		expect(r.notes[0]).toContain("HTTP 502");
	});

	it("does not ask about an exact match", async () => {
		const { probe, asked } = cannedAncestry({ kind: "not-descendant", status: "behind" });
		const r = await runCheck({ version: RECORDED, finalPathname: "/" }, RECORDED, MARKETING_BUILD, probe);
		expect(asked).toEqual([]);
		expect(r.failures).toEqual([]);
	});

	it("still fails a page with no build id, or one that is not a sha, without asking", async () => {
		const { probe, asked } = cannedAncestry({ kind: "descendant", status: "ahead" });
		for (const version of [null, "unset", "v1.2.3", "HEAD"]) {
			const r = await runCheck({ version, finalPathname: "/" }, RECORDED, MARKETING_BUILD, probe);
			expect(r.failures).toHaveLength(1);
			expect(r.failures[0]).toContain("stale bytes");
		}
		expect(asked).toEqual([]);
	});

	it("still fails a redirect off `/`, even when the comparison would pass", async () => {
		const { probe } = cannedAncestry({ kind: "descendant", status: "ahead" });
		const r = await runCheck({ version: NEWER, finalPathname: "/login" }, RECORDED, MARKETING_BUILD, probe);
		expect(r.failures).toHaveLength(1);
	});

	it("keeps NOT ASSERTED for an empty expectation, without asking", async () => {
		const { probe, asked } = cannedAncestry({ kind: "descendant", status: "ahead" });
		const r = await runCheck({ version: NEWER, finalPathname: "/" }, "", MARKETING_BUILD, probe);
		expect(asked).toEqual([]);
		expect(r.notes.join()).toContain("NOT ASSERTED (apps unchanged)");
	});
});

/** A fake fetch that records the request and answers with `res`, or throws `res` when it is an Error. */
function fakeFetch(res: { ok: boolean; status: number; body: unknown } | Error) {
	const calls: Array<{ url: string; headers: Record<string, string> }> = [];
	const fetchImpl: FetchLike = async (url, init) => {
		calls.push({ url, headers: init.headers });
		if (res instanceof Error) throw res;
		return { ok: res.ok, status: res.status, json: async () => res.body };
	};
	return { fetchImpl, calls };
}

describe("githubAncestry — the compare API, read", () => {
	it("asks compare/<recorded>...<served> on alethialabs-io/web, with the token when there is one", async () => {
		const { fetchImpl, calls } = fakeFetch({ ok: true, status: 200, body: { status: "ahead" } });
		await githubAncestry(MARKETING_REPO, "tkn", fetchImpl).relate(RECORDED, NEWER);
		expect(calls[0].url).toBe(`https://api.github.com/repos/alethialabs-io/web/compare/${RECORDED}...${NEWER}`);
		expect(calls[0].headers.authorization).toBe("Bearer tkn");
	});

	it("sends no authorization header without a token", async () => {
		const { fetchImpl, calls } = fakeFetch({ ok: true, status: 200, body: { status: "ahead" } });
		await githubAncestry(MARKETING_REPO, undefined, fetchImpl).relate(RECORDED, NEWER);
		expect(calls[0].headers.authorization).toBeUndefined();
	});

	it.each([
		["ahead", "descendant"],
		["identical", "descendant"],
		["behind", "not-descendant"],
		["diverged", "not-descendant"],
	])("maps status %s to %s", async (status, kind) => {
		const { fetchImpl } = fakeFetch({ ok: true, status: 200, body: { status } });
		expect((await githubAncestry(MARKETING_REPO, undefined, fetchImpl).relate(RECORDED, NEWER)).kind).toBe(kind);
	});

	it.each([
		["an HTTP error", { ok: false, status: 404, body: { message: "Not Found" } }, "HTTP 404"],
		["a body with no status", { ok: true, status: 200, body: { message: "?" } }, "no known status"],
		["an unknown status", { ok: true, status: 200, body: { status: "sideways" } }, "sideways"],
		["a non-object body", { ok: true, status: 200, body: null }, "no known status"],
		["a network failure", new Error("ECONNRESET"), "ECONNRESET"],
	])("is unknown, with the reason, on %s", async (_label, res, reason) => {
		const { fetchImpl } = fakeFetch(res);
		const rel = await githubAncestry(MARKETING_REPO, undefined, fetchImpl).relate(RECORDED, NEWER);
		expect(rel.kind).toBe("unknown");
		expect(rel.kind === "unknown" ? rel.reason : "").toContain(reason);
	});
});

describe("consoleChecksVerdict — what the console rollback reads (#9148)", () => {
	const ok = (id: string) => ({ id, failures: [] });
	const bad = (id: string) => ({ id, failures: ["x"] });

	it("names marketing-build-id, and only it, as another repository's check", () => {
		expect([...OTHER_REPO_CHECKS]).toEqual(["marketing-build-id"]);
	});

	it("is `passed` when only marketing-build-id failed — the run 48350714182 case", () => {
		expect(consoleChecksVerdict([ok("build-id"), bad("marketing-build-id"), ok("health")], 3)).toBe("passed");
	});

	it("is `failed` when a console check failed, with or without marketing", () => {
		expect(consoleChecksVerdict([bad("build-id"), ok("marketing-build-id")], 2)).toBe("failed");
		expect(consoleChecksVerdict([bad("health"), bad("marketing-build-id")], 2)).toBe("failed");
	});

	it("is `failed` for a run that did not finish the manifest — the rollback's default stands", () => {
		expect(consoleChecksVerdict([bad("controls")], 13)).toBe("failed");
		expect(consoleChecksVerdict([ok("controls")], 13)).toBe("failed");
	});

	it("is `passed` when everything passed", () => {
		expect(consoleChecksVerdict([ok("build-id"), ok("marketing-build-id")], 2)).toBe("passed");
	});
});
