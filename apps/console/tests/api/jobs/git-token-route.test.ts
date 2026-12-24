// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// Pins which provider's token POST /api/jobs/[id]/git-token hands a runner (#6600). The provider is
// resolved from the job repo's exact host against the configured ones; a repo on any other host gets a
// 422 and NO token — the route never looks up an account link or asks Better Auth for a token, so no
// provider's token can be sent toward a host that is not that provider's.
//
// A github.com repository is read only through the org's GitHub App installation (#8231): the job
// owner's OAuth token is never read for one. Every seeded job belongs to org-1, and by default the
// App's installation lists every github.com repository asked for, so the repo-selection tests below
// see a token for GitHub too; the GIT-G4 block at the end turns that off.

import { beforeEach, describe, expect, it, vi } from "vitest";
import { jobs, projectAddons, projectRepositories, runners } from "@/lib/db/schema";

const RUNNER = "11111111-1111-1111-1111-111111111111";
const TOKEN = "CANARY-git-token-5d1e";

const verifyRunnerToken = vi.fn();
vi.mock("@/lib/runners/auth", () => ({
	verifyRunnerToken: (req: Request) => verifyRunnerToken(req),
}));

const resolveAccountId = vi.fn();
vi.mock("@/lib/auth/accounts", () => ({
	resolveAccountId: (userId: string, providerId: string) =>
		resolveAccountId(userId, providerId),
}));

const getAccessToken = vi.fn();
vi.mock("@/lib/auth", () => ({
	auth: { api: { getAccessToken: (input: unknown) => getAccessToken(input) } },
}));

const logError = vi.fn();
vi.mock("@/lib/observability/log", () => {
	const l = { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: logError, child: () => l };
	return { log: l };
});

const githubReadTokenForOrg = vi.fn();
vi.mock("@/lib/git/runtime-token", () => ({
	githubReadTokenForOrg: (orgId: string, repoUrl: string) => githubReadTokenForOrg(orgId, repoUrl),
}));

/** The org's GitLab/Bitbucket bot credential (#9434); by default none covers any repo. */
const botReadTokenForOrg = vi.fn();
vi.mock("@/lib/git/bot-token/mint", () => ({
	botReadTokenForOrg: (orgId: string, repoUrl: string) => botReadTokenForOrg(orgId, repoUrl),
}));

vi.mock("@/lib/config/auth", () => ({
	getGitlabBaseUrl: () => "https://code.acme.example",
}));

/** The rows each table's SELECT resolves to. */
let rowsByTable = new Map<unknown, unknown[]>();

/** A drizzle stand-in: `from(table)` picks the rows; `.limit()` and an awaited `.where()` resolve them. */
const fakeDb = {
	select: () => ({
		from: (table: unknown) => {
			const rows = rowsByTable.get(table) ?? [];
			return {
				where: () => {
					const terminal = { limit: () => Promise.resolve(rows) };
					return Object.assign(Promise.resolve(rows), terminal);
				},
			};
		},
	}),
};
vi.mock("@/lib/db", () => ({ getServiceDb: () => fakeDb }));

/**
 * Seeds a job owned by RUNNER whose project's apps-destination repo is `appsRepo`. RUNNER reports
 * `runnerVersion` (null: no runners row, so no recorded version).
 */
function seed(
	appsRepo: string | null,
	chartRepos: string[] = [],
	job: { job_type: string; config_snapshot: Record<string, unknown> } = {
		job_type: "DEPLOY",
		config_snapshot: {},
	},
	runnerVersion: string | null = "0.10.0",
) {
	rowsByTable = new Map<unknown, unknown[]>([
		[jobs, [{ user_id: "user-1", org_id: "org-1", project_id: "proj-1", runner_id: RUNNER, ...job }]],
		[projectRepositories, appsRepo === null ? [] : [{ apps_destination_repo: appsRepo }]],
		[projectAddons, chartRepos.map((chart_repo) => ({ chart_repo }))],
		[runners, runnerVersion === null ? [] : [{ version: runnerVersion }]],
	]);
}

/** The `User-Agent` the next request sends (every runner release sends `runner/<version>`); null sends none. */
let userAgent: string | null = "runner/0.10.0";

/** Invokes the route, optionally asking for a specific repo's token. */
async function post(repo?: string) {
	const { POST } = await import("@/app/api/jobs/[id]/git-token/route");
	const query = repo ? `?repo=${encodeURIComponent(repo)}` : "";
	const headers: Record<string, string> = userAgent === null ? {} : { "user-agent": userAgent };
	return POST(new Request(`https://console.local/api/jobs/job-1/git-token${query}`, { method: "POST", headers }), {
		params: Promise.resolve({ id: "job-1" }),
	});
}

beforeEach(() => {
	userAgent = "runner/0.10.0";
	vi.clearAllMocks();
	verifyRunnerToken.mockResolvedValue({ runnerId: RUNNER, tokenHash: "h" });
	resolveAccountId.mockResolvedValue("account-1");
	getAccessToken.mockResolvedValue({ accessToken: TOKEN });
	githubReadTokenForOrg.mockResolvedValue({ kind: "token", token: TOKEN });
	botReadTokenForOrg.mockResolvedValue({ kind: "not_connected" });
});

describe("POST /api/jobs/[id]/git-token", () => {
	it.each([
		["https://bitbucket.org/acme/apps", "bitbucket"],
		["https://code.acme.example/acme/apps", "gitlab"],
	])("mints the token for %s from the %s link, and names that provider", async (repo, provider) => {
		seed(repo);
		const res = await post();
		expect(res.status).toBe(200);
		// The provider rides back so the runner sends that provider's git username (#6599).
		expect(await res.json()).toEqual({ token: TOKEN, provider });
		expect(resolveAccountId).toHaveBeenCalledWith("user-1", provider);
		expect(githubReadTokenForOrg).not.toHaveBeenCalled();
	});

	it("answers github.com from the App's installation, names GitHub, and never reads the OAuth link", async () => {
		seed("https://github.com/acme/apps");
		const res = await post();
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ token: TOKEN, provider: "github", source: "installation" });
		expect(githubReadTokenForOrg).toHaveBeenCalledWith("org-1", "https://github.com/acme/apps");
		expect(resolveAccountId).not.toHaveBeenCalled();
		expect(getAccessToken).not.toHaveBeenCalled();
	});

	it.each([
		"https://git.example.net/acme/apps",
		"https://code.acme.example.evil.io/acme/apps",
		"https://gitlab.com/acme/apps",
		"https://my-gitlab.evil.io/acme/apps",
	])("refuses %s with a 422 and no token", async (repo) => {
		seed(repo);
		const res = await post();
		expect(res.status).toBe(422);
		const body = await res.text();
		expect(body).not.toContain(TOKEN);
		expect(JSON.parse(body)).toMatchObject({ code: "git_provider_unresolved", reason: "unknown_host" });
		expect(resolveAccountId).not.toHaveBeenCalled();
		expect(getAccessToken).not.toHaveBeenCalled();
	});

	it.each([
		["https://code.acme.example:8443/acme/apps", "8443", "code.acme.example:443"],
		["https://github.com:8443/acme/apps", "8443", "only served on port 443"],
	])("refuses %s as a port mismatch, naming the port rather than an unknown host", async (repo, port, expected) => {
		seed(repo);
		const res = await post();
		expect(res.status).toBe(422);
		const body = JSON.parse(await res.text());
		expect(body).toMatchObject({ code: "git_provider_unresolved", reason: "port_mismatch" });
		expect(body.error).toContain(`on port ${port}`);
		expect(body.error).toContain(expected);
		expect(body.error).toContain("no git token was issued");
		expect(body.error).not.toContain("Cannot tell which git provider");
		expect(getAccessToken).not.toHaveBeenCalled();
	});

	it("refuses a per-repo request for a BYO chart on an unknown host", async () => {
		seed("https://github.com/acme/apps", ["https://charts.example.net/acme/chart"]);
		const res = await post("https://charts.example.net/acme/chart");
		expect(res.status).toBe(422);
		expect(await res.text()).not.toContain(TOKEN);
		expect(getAccessToken).not.toHaveBeenCalled();
	});

	it("refuses a requested repo the job does not reference, instead of answering with the default repo's token", async () => {
		seed("https://github.com/acme/apps");
		const res = await post("https://github.com/someone-else/repo");
		expect(res.status).toBe(403);
		const body = await res.text();
		expect(body).not.toContain(TOKEN);
		expect(JSON.parse(body)).toMatchObject({ code: "git_repo_not_authorized" });
		expect(resolveAccountId).not.toHaveBeenCalled();
		expect(getAccessToken).not.toHaveBeenCalled();
	});

	/** A BUILD job whose snapshot carries one repo-sourced and one image-sourced service. */
	function buildJob(serviceRepo: string) {
		return {
			job_type: "BUILD",
			config_snapshot: {
				services: [
					{ name: "api", source: { kind: "repo", repo_url: serviceRepo, path: "." } },
					{ name: "db", source: { kind: "image", image: "postgres:16" } },
				],
			},
		};
	}

	it("mints the token for a BUILD job's service source repo on github.com", async () => {
		seed("https://bitbucket.org/acme/apps", [], buildJob("https://github.com/acme/api"));
		const res = await post("https://github.com/acme/api");
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ token: TOKEN, provider: "github", source: "installation" });
		expect(githubReadTokenForOrg).toHaveBeenCalledWith("org-1", "https://github.com/acme/api");
		expect(resolveAccountId).not.toHaveBeenCalled();
	});

	it("refuses a BUILD job's service source repo on an unknown host", async () => {
		seed("https://github.com/acme/apps", [], buildJob("https://git.example.net/acme/api"));
		const res = await post("https://git.example.net/acme/api");
		expect(res.status).toBe(422);
		expect(await res.text()).not.toContain(TOKEN);
		expect(getAccessToken).not.toHaveBeenCalled();
	});

	it("does not authorize service repos for a job that is not a BUILD", async () => {
		seed("https://github.com/acme/apps", [], {
			...buildJob("https://github.com/acme/api"),
			job_type: "DEPLOY",
		});
		const res = await post("https://github.com/acme/api");
		expect(res.status).toBe(403);
		expect(getAccessToken).not.toHaveBeenCalled();
	});

	describe("each runner path names its repo and gets that repo's provider", () => {
		const IAC = "https://bitbucket.org/acme/infra";
		const APPS = "https://github.com/acme/apps";
		const iacDeploy = { job_type: "DEPLOY", config_snapshot: { iac_source: { repo_url: IAC } } };

		it("deploy: mints the token for the BYO IaC module from its own provider", async () => {
			seed(APPS, [], iacDeploy);
			const res = await post(IAC);
			expect(res.status).toBe(200);
			expect(resolveAccountId).toHaveBeenCalledWith("user-1", "bitbucket");
			expect(githubReadTokenForOrg).not.toHaveBeenCalled();
		});

		it("deploy: answers the GitHub apps repo from the App's installation, never the OAuth link", async () => {
			seed(APPS, [], iacDeploy);
			const res = await post(APPS);
			expect(res.status).toBe(200);
			expect(githubReadTokenForOrg).toHaveBeenCalledWith("org-1", APPS);
			expect(resolveAccountId).not.toHaveBeenCalled();
		});

		it("deploy: mints a BYO chart's token from the chart repo's provider", async () => {
			seed(APPS, ["https://code.acme.example/acme/chart"]);
			const res = await post("https://code.acme.example/acme/chart");
			expect(res.status).toBe(200);
			expect(resolveAccountId).toHaveBeenCalledWith("user-1", "gitlab");
		});

		it.each(["CHART_SCAN", "IAC_SCAN"])(
			"%s: mints the token for the scan target, not for the project's apps repo",
			async (jobType) => {
				seed(APPS, [], { job_type: jobType, config_snapshot: { repo_url: IAC } });
				const res = await post(IAC);
				expect(res.status).toBe(200);
				expect(resolveAccountId).toHaveBeenCalledWith("user-1", "bitbucket");
			},
		);
	});

	describe("a request that names no repo (runners up to 0.10.0)", () => {
		const APPS = "https://github.com/acme/apps";
		const IAC = "https://bitbucket.org/acme/infra";
		const TARGET = "https://github.com/acme/chart";
		const CHART = "https://code.acme.example/acme/byo-chart";

		/** What one unnamed request did: its status, its code, and whether any account was read or token minted. */
		async function unnamedOutcome() {
			const res = await post();
			const body = await res.text();
			const parsed: { code?: string } = JSON.parse(body);
			return {
				status: res.status,
				code: parsed.code ?? null,
				tokenInBody: body.includes(TOKEN),
				accountLookups: resolveAccountId.mock.calls,
				mints: getAccessToken.mock.calls.length,
			};
		}

		/** A 400 git_repo_required that minted nothing and looked up no account. */
		const REFUSED = { status: 400, code: "git_repo_required", tokenInBody: false, accountLookups: [], mints: 0 };

		/**
		 * A 200 carrying the token: minted once from `provider`'s link, or for GitHub from the App's
		 * installation, with no account read at all.
		 */
		function minted(provider: string) {
			return provider === "github"
				? { status: 200, code: null, tokenInBody: true, accountLookups: [], mints: 0 }
				: { status: 200, code: null, tokenInBody: true, accountLookups: [["user-1", provider]], mints: 1 };
		}

		it("tells the operator the consequence and the fix, and names no repo", async () => {
			seed(APPS, [], { job_type: "DEPLOY", config_snapshot: { iac_source: { repo_url: IAC } } });
			const res = await post();
			const { error } = await res.json();
			expect(error).toContain("will fail to clone");
			expect(error).toContain("Upgrade the runner");
			expect(error).not.toContain("github.com/acme");
			expect(error).not.toContain("bitbucket");
		});

		describe.each(["CHART_SCAN", "IAC_SCAN", "ANALYZE_REPO"])("%s", (jobType) => {
			it("is answered for the scan target even when the project has a different apps repo", async () => {
				seed(APPS, [], {
					job_type: jobType,
					config_snapshot: { repo_url: IAC, repositories: { apps_destination_repo: APPS } },
				});
				expect(await unnamedOutcome()).toEqual(minted("bitbucket"));
			});

			it("answers no token when the snapshot names no scan target", async () => {
				seed(APPS, [], { job_type: jobType, config_snapshot: {} });
				const res = await post();
				expect(res.status).toBe(200);
				expect(await res.json()).toEqual({ token: null });
				expect(resolveAccountId).not.toHaveBeenCalled();
			});
		});

		describe.each(["PLAN", "DETECT_DRIFT"])("%s", (jobType) => {
			it("is answered for the IaC module even when the apps repo differs", async () => {
				seed(APPS, [CHART], {
					job_type: jobType,
					config_snapshot: {
						iac_source: { repo_url: IAC },
						repositories: { apps_destination_repo: APPS },
						addons: [{ id: "c", source: "git", chartRepo: CHART }],
					},
				}, "0.9.0");
				expect(await unnamedOutcome()).toEqual(minted("bitbucket"));
			});

			it("with no IaC module, is refused when the job references more than one repo", async () => {
				seed(APPS, [], {
					job_type: jobType,
					config_snapshot: { repositories: { apps_destination_repo: "https://github.com/acme/old-apps" } },
				});
				expect(await unnamedOutcome()).toEqual(REFUSED);
			});

			it("with no IaC module, is answered for the job's one repo", async () => {
				seed(APPS, [], { job_type: jobType, config_snapshot: { repositories: { apps_destination_repo: APPS } } });
				expect(await unnamedOutcome()).toEqual(minted("github"));
			});
		});

		describe("DEPLOY", () => {
			it("is refused when the module and the apps repo differ", async () => {
				seed(APPS, [], { job_type: "DEPLOY", config_snapshot: { iac_source: { repo_url: IAC } } });
				expect(await unnamedOutcome()).toEqual(REFUSED);
			});

			it("is refused when the snapshot's apps repo differs from the project's current one", async () => {
				seed(APPS, [], {
					job_type: "DEPLOY",
					config_snapshot: { repositories: { apps_destination_repo: "https://github.com/acme/old-apps" } },
				});
				expect(await unnamedOutcome()).toEqual(REFUSED);
			});

			it("is answered when the module IS the apps repo, so the token serves one repo", async () => {
				const repo = "https://github.com/acme/mono";
				seed(repo, [], {
					job_type: "DEPLOY",
					config_snapshot: { iac_source: { repo_url: repo }, repositories: { apps_destination_repo: repo } },
				});
				expect(await unnamedOutcome()).toEqual(minted("github"));
			});

			/** A DEPLOY whose only module/apps repo is APPS, with one BYO git chart on CHART. */
			const chartDeploy = {
				job_type: "DEPLOY",
				config_snapshot: {
					repositories: { apps_destination_repo: APPS },
					addons: [
						{ id: "byo", source: "git", chartRepo: CHART },
						{ id: "grafana", source: "helm", chartRepo: "https://grafana.github.io/helm-charts" },
					],
				},
			};

			it.each(["0.10.0", "v0.10.0", "0.11.2"])(
				"from runner %s, still answers for the apps repo when a BYO chart lives elsewhere",
				async (version) => {
					userAgent = `runner/${version}`;
					seed(APPS, [CHART], chartDeploy, version);
					expect(await unnamedOutcome()).toEqual(minted("github"));
				},
			);

			it.each([
				["0.9.0", "0.9.0"],
				["a pre-release of 0.10.0", "0.10.0-rc.1"],
				["a version that is not SemVer", "dev"],
				["an empty version", ""],
				["no recorded version", null],
			])("from a runner reporting %s, is refused when a BYO git chart lives elsewhere", async (_what, version) => {
				seed(APPS, [CHART], chartDeploy, version);
				expect(await unnamedOutcome()).toEqual(REFUSED);
			});

			it.each([
				["reports 0.9.0 while the row already says 0.10.0 (a rolling update)", "runner/0.9.0"],
				["sends no User-Agent", null],
				["sends a User-Agent of another shape", "Go-http-client/1.1"],
			])("from a request that %s, is refused when a BYO git chart lives elsewhere", async (_what, ua) => {
				userAgent = ua;
				seed(APPS, [CHART], chartDeploy, "0.10.0");
				expect(await unnamedOutcome()).toEqual(REFUSED);
			});

			it("from an old runner, ignores a chart that is not git-sourced", async () => {
				seed(APPS, [], {
					job_type: "DEPLOY",
					config_snapshot: {
						repositories: { apps_destination_repo: APPS },
						addons: [{ id: "grafana", source: "helm", chartRepo: "https://grafana.github.io/helm-charts" }],
					},
				}, "0.9.0");
				expect(await unnamedOutcome()).toEqual(minted("github"));
			});
		});

		it("is refused for a job type with no per-type rule when it references more than one repo", async () => {
			seed(APPS, [], { job_type: "DESTROY", config_snapshot: { iac_source: { repo_url: IAC } } });
			expect(await unnamedOutcome()).toEqual(REFUSED);
		});

		it("is refused for another job type whose snapshot names both a scan target and a module", async () => {
			seed(null, [], { job_type: "STATE_SURGERY", config_snapshot: { repo_url: TARGET, iac_source: { repo_url: IAC } } });
			expect(await unnamedOutcome()).toEqual(REFUSED);
		});
	});

	it("names no host text from a repo URL whose host cannot be read", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		seed("git@tok-5d1e@evil.example:acme/apps.git");
		const res = await post();
		expect(res.status).toBe(422);
		const body = await res.text();
		expect(JSON.parse(body)).toMatchObject({ reason: "malformed" });
		expect(body).not.toContain("tok-5d1e");
		expect(body).not.toContain("evil.example");
		const logged = warn.mock.calls.flat().join(" ");
		expect(logged).toContain("(unparsed repo URL)");
		expect(logged).not.toContain("tok-5d1e");
		warn.mockRestore();
	});

	it("reports a getAccessToken failure through the logger, with the error under `err`", async () => {
		const failure = new Error("refresh failed");
		getAccessToken.mockRejectedValue(failure);
		seed("https://bitbucket.org/acme/apps");
		const res = await post();
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ token: null });
		expect(logError).toHaveBeenCalledWith("git-token: getAccessToken failed for the job owner", {
			job_id: "job-1",
			user_id: "user-1",
			provider: "bitbucket",
			repo_host: "bitbucket.org",
			err: failure,
		});
	});

	it("answers a job with no repo with no token, and never guesses a provider", async () => {
		seed(null);
		const res = await post();
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ token: null });
		expect(resolveAccountId).not.toHaveBeenCalled();
		expect(getAccessToken).not.toHaveBeenCalled();
	});

	describe("a repo a GitHub App installation of the job's org lists (GIT-G4)", () => {
		const INSTALLATION_TOKEN = "CANARY-installation-token-77ab";

		/** Seeds a DEPLOY job of org-1 whose apps repo is `appsRepo`. */
		function seedOrgJob(appsRepo: string) {
			seed(appsRepo);
			rowsByTable.set(jobs, [
				{ user_id: "user-1", org_id: "org-1", project_id: "proj-1", runner_id: RUNNER, job_type: "DEPLOY", config_snapshot: {} },
			]);
		}

		it("answers with the installation token and never asks for the owner's OAuth token", async () => {
			githubReadTokenForOrg.mockResolvedValue({ kind: "token", token: INSTALLATION_TOKEN });
			seedOrgJob("https://github.com/acme/apps");
			const res = await post("https://github.com/acme/apps");
			expect(res.status).toBe(200);
			expect(await res.json()).toEqual({ token: INSTALLATION_TOKEN, provider: "github", source: "installation" });
			expect(githubReadTokenForOrg).toHaveBeenCalledWith("org-1", "https://github.com/acme/apps");
			expect(resolveAccountId).not.toHaveBeenCalled();
			expect(getAccessToken).not.toHaveBeenCalled();
		});

		it("refuses rather than falling back to the user token when the App covers the repo but minted nothing", async () => {
			githubReadTokenForOrg.mockResolvedValue({ kind: "failed", reason: "unavailable", message: "GitHub 503" });
			seedOrgJob("https://github.com/acme/apps");
			const res = await post("https://github.com/acme/apps");
			expect(res.status).toBe(502);
			const body = await res.text();
			expect(body).not.toContain(TOKEN);
			expect(JSON.parse(body)).toMatchObject({ code: "git_installation_token_failed", reason: "unavailable" });
			expect(getAccessToken).not.toHaveBeenCalled();
		});

		it("issues no token for a repo no installation lists, and never reads the owner's OAuth link (#8231)", async () => {
			githubReadTokenForOrg.mockResolvedValue({ kind: "not_installed" });
			seedOrgJob("https://github.com/acme/apps");
			const res = await post("https://github.com/acme/apps");
			expect(res.status).toBe(200);
			const body = await res.text();
			expect(body).not.toContain(TOKEN);
			expect(JSON.parse(body)).toEqual({ token: null });
			expect(githubReadTokenForOrg).toHaveBeenCalledOnce();
			expect(resolveAccountId).not.toHaveBeenCalled();
			expect(getAccessToken).not.toHaveBeenCalled();
		});

		it("keeps the OAuth link for GitLab and Bitbucket", async () => {
			seedOrgJob("https://bitbucket.org/acme/apps");
			const res = await post("https://bitbucket.org/acme/apps");
			expect(await res.json()).toEqual({ token: TOKEN, provider: "bitbucket" });
		});

		it("never consults installations for a repo that is not on github.com", async () => {
			seedOrgJob("https://bitbucket.org/acme/apps");
			const res = await post("https://bitbucket.org/acme/apps");
			expect(res.status).toBe(200);
			expect(githubReadTokenForOrg).not.toHaveBeenCalled();
		});

		it("issues no token for a github.com repo of a job with no org, and reads neither installations nor the OAuth link", async () => {
			seed("https://github.com/acme/apps");
			rowsByTable.set(jobs, [
				{ user_id: "user-1", project_id: "proj-1", runner_id: RUNNER, job_type: "DEPLOY", config_snapshot: {} },
			]);
			const res = await post("https://github.com/acme/apps");
			expect(await res.json()).toEqual({ token: null });
			expect(githubReadTokenForOrg).not.toHaveBeenCalled();
			expect(resolveAccountId).not.toHaveBeenCalled();
			expect(getAccessToken).not.toHaveBeenCalled();
		});
	});
});

describe("GitLab and Bitbucket bot credentials (#9434)", () => {
	const BOT_TOKEN = "CANARY-bot-token-77c1";

	/** Seeds a DEPLOY job of org-1 whose apps repo is `repo`. */
	function seedBotJob(repo: string) {
		seed(repo);
	}

	it.each([
		["https://code.acme.example/acme/apps", "gitlab"],
		["https://bitbucket.org/acme/apps", "bitbucket"],
	])("reads %s with the org's bot token, never the owner's OAuth link", async (repo, provider) => {
		botReadTokenForOrg.mockResolvedValue({
			kind: "token",
			token: BOT_TOKEN,
			username: provider === "gitlab" ? "oauth2" : "x-token-auth",
			expiresAt: new Date("2026-12-24T12:00:00Z"),
		});
		seedBotJob(repo);
		const res = await post(repo);
		expect(await res.json()).toEqual({ token: BOT_TOKEN, provider, source: "bot" });
		expect(botReadTokenForOrg).toHaveBeenCalledWith("org-1", repo);
		expect(resolveAccountId).not.toHaveBeenCalled();
		expect(getAccessToken).not.toHaveBeenCalled();
	});

	it("refuses rather than falling back to the owner's OAuth token when the bot covers the repo but minted nothing", async () => {
		botReadTokenForOrg.mockResolvedValue({ kind: "failed", reason: "revoked", message: "GitLab refused the token." });
		seedBotJob("https://code.acme.example/acme/apps");
		const res = await post("https://code.acme.example/acme/apps");
		expect(res.status).toBe(502);
		const body = await res.text();
		expect(body).not.toContain(TOKEN);
		expect(JSON.parse(body)).toMatchObject({ code: "git_bot_token_failed", reason: "revoked" });
		expect(getAccessToken).not.toHaveBeenCalled();
	});

	it("keeps the owner's OAuth link when no bot credential covers the repo", async () => {
		seedBotJob("https://bitbucket.org/acme/apps");
		const res = await post("https://bitbucket.org/acme/apps");
		expect(await res.json()).toEqual({ token: TOKEN, provider: "bitbucket" });
		expect(botReadTokenForOrg).toHaveBeenCalledOnce();
	});

	it("never asks the bot for a github.com repo", async () => {
		seedBotJob("https://github.com/acme/apps");
		await post("https://github.com/acme/apps");
		expect(botReadTokenForOrg).not.toHaveBeenCalled();
	});
});
