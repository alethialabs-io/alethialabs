// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The post-deploy smoke's `build-id` and `marketing-build-id` checks, separated from the script so a unit test can run it.
//
// post-deploy-smoke.ts calls `main()` at import time — it is a script, and making that conditional
// would risk a smoke that exits 0 having run nothing. So the one piece a test must drive lives here,
// with the browser behind a single-method probe, and tests/unit/post-deploy-smoke-build-id.test.ts
// runs it against the production edge router (deploy/prod/Caddyfile.tunnel).

/** One app whose served build id the smoke asserts, and the page it is read from. */
export interface BuildTarget {
	/** The app's name as the report says it — `console` or `marketing`. */
	app: string;
	/** A path the edge (deploy/prod/Caddyfile.tunnel) hands to THIS app for an anonymous visitor. */
	path: string;
}

/**
 * The page the CONSOLE's build id is read from. It must be one the CONSOLE serves on the public host.
 *
 * NOT `/`. On the public host the edge (deploy/prod/Caddyfile.tunnel, the router production runs
 * behind the tunnel) hands an anonymous `/` to the MARKETING container. Marketing renders its own
 * `<PublicEnvScript />`, so reading `/` asked the marketing app which console build was live —
 * deploy run 37760242162 (merge 87ddeb534) failed exactly so ("unset") after #5621 had already fixed
 * the console's runner stage (#5620). `/login` is outside the marketing path list and is not a
 * docs/blog prefix, so it falls to the console catch-all.
 */
export const BUILD_ID_PATH = "/login";

/** The console, read at {@link BUILD_ID_PATH}. */
export const CONSOLE_BUILD: BuildTarget = { app: "console", path: BUILD_ID_PATH };

/**
 * The marketing site, read at `/` — the path an anonymous visitor to the public host is routed to
 * marketing for (the `@marketing` matcher in Caddyfile.tunnel). Its image sets
 * `NEXT_PUBLIC_APP_VERSION` in the runner stage since #5697; before that this read was always unset.
 */
export const MARKETING_BUILD: BuildTarget = { app: "marketing", path: "/" };

/** What the browser saw on the build-id page. */
export interface ServedBuild {
	/** `window.__ENV.NEXT_PUBLIC_APP_VERSION`, or null when the page carries no such key. */
	version: string | null;
	/** The pathname the browser ended on — a redirect off the console route is a failure, not a read. */
	finalPathname: string;
}

/** The browser, narrowed to the one question this check asks of it. */
export interface BuildIdProbe {
	read(pathname: string): Promise<ServedBuild>;
}

/** Where the check reports — the same `fail`/`note` pair every smoke check is handed. */
export interface BuildIdReport {
	fail(why: string): void;
	note(what: string): void;
}

/**
 * Asserts the build of `target` that the browser is running equals the promoted SHA.
 *
 * `expected` is `SMOKE_EXPECTED_SHA`, empty when the deploy did not rebuild the apps image group —
 * that is reported as NOT ASSERTED, never as a pass. Console and marketing are in the SAME group
 * (deploy-console.yml: `build-amd64` builds both, `retag-unchanged` retags both), so one expected SHA
 * is right for either: rebuilt together at the deploy SHA, or retagged together and not asserted — until
 * the box records a marketing tag from alethialabs-io/web (#7969), when the caller passes that sha for
 * marketing instead (post-deploy-smoke.ts, SMOKE_EXPECTED_MARKETING_SHA). With an expected SHA, only an exact match passes:
 * an absent key ("unset") fails, so the check cannot pass on a page that rendered no build id.
 *
 * `ancestry` widens that for an app another repository deploys on its own schedule (#9148): the
 * expected sha is read back during the deploy, and the other repository can ship a NEWER build before
 * the smoke runs. With an `ancestry` probe, a served sha that DESCENDS from the expected one passes
 * (it is newer, not stale); one that is behind or diverged still fails; and a comparison that could
 * not be made is reported NOT ASSERTED with its reason — never a pass, never a guess.
 */
export async function assertServedBuild(
	target: BuildTarget,
	probe: BuildIdProbe,
	expected: string | undefined,
	report: BuildIdReport,
	ancestry?: AncestryProbe,
): Promise<void> {
	const { version, finalPathname } = await probe.read(target.path);
	if (finalPathname !== target.path) {
		report.fail(
			`${target.path} ended on ${finalPathname}, so the build id read there is not the ${target.app}'s`,
		);
		return;
	}
	if (!expected) {
		// Not every deploy moves the apps images. Saying so is honest; inventing a pass is not.
		report.note(`NOT ASSERTED (apps unchanged) — served ${target.app} build id is ${version ?? "unset"}`);
	} else if (version !== expected && ancestry && version !== null && SHA_SHAPE.test(version)) {
		await judgeNewerBuild(target, version, expected, ancestry, report);
	} else if (version !== expected) {
		report.fail(
			`the ${target.app} at ${target.path} is running build ${version ?? "unset"}, but ${expected} ` +
				`was promoted — stale bytes are being served`,
		);
	} else {
		report.note(`${target.app} build ${version} (read at ${target.path})`);
	}
}

/** A served build id that could name a commit: 7 to 40 lowercase hex characters. Nothing else is compared. */
const SHA_SHAPE = /^[0-9a-f]{7,40}$/;

/** The repository that builds and deploys the marketing image (#7969) — what a marketing sha names a commit in. */
export const MARKETING_REPO = "alethialabs-io/web";

/** How a served build relates to the expected one in the repository that built both. */
export type Ancestry =
	/** The served commit is the expected one or a descendant of it: newer bytes, not stale ones. */
	| { kind: "descendant"; status: string }
	/** The served commit is behind or diverged from the expected one: genuinely not what was recorded. */
	| { kind: "not-descendant"; status: string }
	/** The comparison could not be made; `reason` says why. */
	| { kind: "unknown"; reason: string };

/** Answers whether `served` descends from `expected` in one repository. */
export interface AncestryProbe {
	/** The repository the two shas are commits in, as `owner/name`, for the report. */
	repo: string;
	relate(expected: string, served: string): Promise<Ancestry>;
}

/**
 * Decides a served build that is not the expected sha, for a target with an {@link AncestryProbe}:
 * a descendant passes with a note saying so, anything behind or diverged fails as stale bytes, and an
 * unanswered comparison is NOT ASSERTED with the reason.
 */
async function judgeNewerBuild(
	target: BuildTarget,
	served: string,
	expected: string,
	ancestry: AncestryProbe,
	report: BuildIdReport,
): Promise<void> {
	const rel = await ancestry.relate(expected, served);
	if (rel.kind === "descendant") {
		report.note(
			`${target.app} build ${served} (read at ${target.path}) descends from the recorded ${expected} ` +
				`in ${ancestry.repo} (compare: ${rel.status}) — a newer deploy of ${target.app}, not stale bytes`,
		);
	} else if (rel.kind === "not-descendant") {
		report.fail(
			`the ${target.app} at ${target.path} is running build ${served}, but ${expected} was promoted, ` +
				`and ${served} is ${rel.status} of it in ${ancestry.repo} — stale bytes are being served`,
		);
	} else {
		report.note(
			`NOT ASSERTED (could not compare served ${target.app} build ${served} with the recorded ${expected} ` +
				`in ${ancestry.repo}: ${rel.reason})`,
		);
	}
}

/** The one `fetch` shape {@link githubAncestry} uses, so a test can hand it a fake. */
export type FetchLike = (
	url: string,
	init: { headers: Record<string, string>; signal: AbortSignal },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

/**
 * An {@link AncestryProbe} over GitHub's compare API (`GET /repos/{repo}/compare/{expected}...{served}`).
 * Its `status` is `ahead` when `served` descends from `expected` and `identical` when they are the same
 * commit (a short and a full sha); `behind` and `diverged` are not descendants. Any other answer — an
 * HTTP error, a network failure, a body without a known status — is `unknown`, with the reason.
 */
export function githubAncestry(repo: string, token: string | undefined, fetchImpl: FetchLike): AncestryProbe {
	return {
		repo,
		/** Asks GitHub how `served` relates to `expected` in `repo`. */
		async relate(expected, served) {
			const headers: Record<string, string> = {
				accept: "application/vnd.github+json",
				"x-github-api-version": "2022-11-28",
			};
			if (token) headers.authorization = `Bearer ${token}`;
			const url = `https://api.github.com/repos/${repo}/compare/${expected}...${served}`;
			let status: unknown;
			try {
				const res = await fetchImpl(url, { headers, signal: AbortSignal.timeout(15_000) });
				if (!res.ok) return { kind: "unknown", reason: `the compare API answered HTTP ${res.status}` };
				const body = await res.json();
				status = typeof body === "object" && body !== null && "status" in body ? body.status : undefined;
			} catch (err) {
				return { kind: "unknown", reason: `the compare API call failed: ${err instanceof Error ? err.message : String(err)}` };
			}
			if (status === "ahead" || status === "identical") return { kind: "descendant", status };
			if (status === "behind" || status === "diverged") return { kind: "not-descendant", status };
			return { kind: "unknown", reason: `the compare API returned no known status (${status === undefined ? "none" : JSON.stringify(status)})` };
		},
	};
}

/**
 * Smoke checks whose subject another repository deploys (#9148). Their failure is reported and keeps
 * the run red, but it does not ask for the CONSOLE rollback: rolling back this workflow's console image
 * cannot undo alethialabs-io/web's marketing deploy, and on run 48350714182 it reverted a healthy console.
 */
export const OTHER_REPO_CHECKS: ReadonlySet<string> = new Set(["marketing-build-id"]);

/** One finished smoke check, as far as {@link consoleChecksVerdict} reads it. */
export interface CheckOutcome {
	id: string;
	failures: readonly string[];
}

/**
 * Whether the checks that speak for the console passed: `passed` only when every check in the
 * manifest ran and each failed one is in {@link OTHER_REPO_CHECKS}; otherwise `failed`. An aborted
 * run (fewer results than checks) is `failed`, so the rollback's default stays "roll back".
 */
export function consoleChecksVerdict(results: readonly CheckOutcome[], manifestLength: number): "passed" | "failed" {
	if (results.length !== manifestLength) return "failed";
	return results.every((r) => r.failures.length === 0 || OTHER_REPO_CHECKS.has(r.id)) ? "passed" : "failed";
}
