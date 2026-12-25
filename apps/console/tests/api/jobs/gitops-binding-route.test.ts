// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// Pins POST /api/jobs/[id]/gitops-binding (#9423): only the runner that owns a RUNNING DEPLOY job may
// register its environment's binding, only for repos the job references that are github.com or covered
// by one of the org's GitLab/Bitbucket bot credentials (#9434), the key set must
// be public, and a call without keys never clears keys already recorded. And DELETE (#9446): the same
// runner deletes its environment's binding after the deploy removed the refresher, and nobody else.

import { beforeEach, describe, expect, it, vi } from "vitest";
import { gitopsCredentialBindings, jobs, projectAddons, projectRepositories } from "@/lib/db/schema";

const RUNNER = "11111111-1111-1111-1111-111111111111";
const ENV = "22222222-2222-2222-2222-222222222222";
const APPS = "https://github.com/acme/apps";
const CHART = "https://github.com/acme/charts";

const verifyRunnerToken = vi.fn();
vi.mock("@/lib/runners/auth", () => ({
	verifyRunnerToken: (req: Request) => verifyRunnerToken(req),
}));

vi.mock("@/lib/observability/log", () => {
	const l = { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn(), child: () => l };
	return { log: l };
});

/** Whether the org's bot credentials cover a repo (#9434). */
const botCredentialCovers = vi.fn(async (_orgId: string, _repo: string) => false);
vi.mock("@/lib/git/bot-token/mint", () => ({
	botCredentialCovers: (orgId: string, repo: string) => botCredentialCovers(orgId, repo),
}));

/** The managed issuer's published keys, as the route re-reads them at registration (#9434). */
const fetchIssuerJwks = vi.fn(async (_issuer: string): Promise<unknown> => null);
vi.mock("@/lib/gitops/sa-jwt", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/gitops/sa-jwt")>()),
	readIssuerJwks: async (issuer: string) => {
		const jwks = await fetchIssuerJwks(issuer);
		return jwks === null ? { ok: false, reason: "keys_http", status: 503 } : { ok: true, jwks };
	},
}));

vi.mock("@/lib/config/auth", () => ({
	getGitlabBaseUrl: () => "https://code.acme.example",
}));

/** The rows each table's SELECT resolves to. */
let rowsByTable = new Map<unknown, unknown[]>();
/** What the upsert was called with. */
let inserted: { values: Record<string, unknown>; set: Record<string, unknown> } | null = null;
/** How many DELETEs ran, and how many rows the next one finds. */
let deletes = 0;
let deletableRows = 1;

const fakeDb = {
	select: () => ({
		from: (table: unknown) => {
			const rows = rowsByTable.get(table) ?? [];
			return {
				where: () => Object.assign(Promise.resolve(rows), { limit: () => Promise.resolve(rows) }),
			};
		},
	}),
	delete: (table: unknown) => {
		expect(table).toBe(gitopsCredentialBindings);
		return {
			where: () => ({
				returning: () => {
					deletes += 1;
					return Promise.resolve(Array.from({ length: deletableRows }, () => ({ id: "binding-1" })));
				},
			}),
		};
	},
	insert: (table: unknown) => {
		expect(table).toBe(gitopsCredentialBindings);
		return {
			values: (values: Record<string, unknown>) => ({
				onConflictDoUpdate: ({ set }: { set: Record<string, unknown> }) => {
					inserted = { values, set };
					return { returning: () => Promise.resolve([{ id: "binding-1" }]) };
				},
			}),
		};
	},
};
vi.mock("@/lib/db", () => ({ getServiceDb: () => fakeDb }));

/** The values of the last upsert. A function, so TypeScript does not narrow `inserted` to its reset value. */
function insertedValues(): Record<string, unknown> | undefined {
	return inserted?.values;
}

/** Seeds a job; `overrides` replace job columns. */
function seed(overrides: Record<string, unknown> = {}, chartRepos: string[] = [CHART]) {
	rowsByTable = new Map<unknown, unknown[]>([
		[
			jobs,
			[
				{
					org_id: "org-1",
					job_type: "DEPLOY",
					status: "PROCESSING",
					project_id: "proj-1",
					environment_id: ENV,
					runner_id: RUNNER,
					config_snapshot: { repositories: { apps_destination_repo: APPS } },
					...overrides,
				},
			],
		],
		[projectRepositories, [{ apps_destination_repo: APPS }]],
		[projectAddons, chartRepos.map((chart_repo) => ({ chart_repo }))],
	]);
}

const JWKS = { keys: [{ kty: "RSA", kid: "k1", alg: "RS256", use: "sig", n: "abc", e: "AQAB" }] };

/** Calls the route with `body`. */
async function post(body: unknown) {
	const { POST } = await import("@/app/api/jobs/[id]/gitops-binding/route");
	return POST(
		new Request("https://console.example.com/api/jobs/job-1/gitops-binding", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(body),
		}),
		{ params: Promise.resolve({ id: "job-1" }) },
	);
}

/** Calls the route's DELETE. */
async function del() {
	const { DELETE } = await import("@/app/api/jobs/[id]/gitops-binding/route");
	return DELETE(new Request("https://console.example.com/api/jobs/job-1/gitops-binding", { method: "DELETE" }), {
		params: Promise.resolve({ id: "job-1" }),
	});
}

beforeEach(() => {
	vi.clearAllMocks();
	inserted = null;
	deletes = 0;
	deletableRows = 1;
	process.env.NEXT_PUBLIC_APP_URL = "https://console.example.com";
	verifyRunnerToken.mockResolvedValue({ runnerId: RUNNER, tokenHash: "h" });
	seed();
});

describe("POST /api/jobs/[id]/gitops-binding", () => {
	it("registers the repos and answers the names the refresher is rendered with", async () => {
		const res = await post({ repos: [APPS, CHART] });
		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body).toMatchObject({
			binding_id: "binding-1",
			audience: "https://console.example.com/api/gitops",
			namespace: "argocd",
		});
		expect(body.service_account).toMatch(/^alethia-git-repo-token-[0-9a-f]{12}$/);
		expect(inserted?.values).toMatchObject({
			environment_id: ENV,
			org_id: "org-1",
			repos: [APPS, CHART],
			subject: `system:serviceaccount:argocd:${body.service_account}`,
		});
	});

	it("a call without keys never clears the keys already recorded (idempotent re-deploy)", async () => {
		await post({ repos: [APPS] });
		expect(inserted?.set).not.toHaveProperty("jwks");
		expect(inserted?.set).not.toHaveProperty("issuer");
	});

	it("records the issuer and public keys on the second call", async () => {
		const res = await post({ repos: [APPS], issuer: "https://oidc.eks.eu-west-1.amazonaws.com/id/X", jwks: JWKS });
		expect(res.status).toBe(200);
		expect(inserted?.set).toMatchObject({ issuer: "https://oidc.eks.eu-west-1.amazonaws.com/id/X", jwks: JWKS });
	});

	it("records a managed issuer's published keys beside the ones the deploy read (#9434)", async () => {
		const published = { keys: [{ kty: "RSA", kid: "ccd0e64ebe79c2997e7141bd5b68ca81a9e0029d", alg: "RS256", use: "sig", n: "pub", e: "AQAB" }] };
		fetchIssuerJwks.mockResolvedValueOnce(published);
		const issuer = "https://oidc.eks.eu-west-1.amazonaws.com/id/X";
		expect((await post({ repos: [APPS], issuer, jwks: JWKS })).status).toBe(200);
		expect(fetchIssuerJwks).toHaveBeenCalledWith(issuer);
		expect(inserted?.set).toMatchObject({ issuer, jwks: { keys: JWKS.keys, issuer_keys: published.keys } });
	});

	it("records the deploy's keys alone when the managed issuer cannot be read, and never reads an unmanaged one", async () => {
		fetchIssuerJwks.mockResolvedValueOnce(null);
		await post({ repos: [APPS], issuer: "https://oidc.eks.eu-west-1.amazonaws.com/id/X", jwks: JWKS });
		expect(inserted?.set).toMatchObject({ jwks: JWKS });
		fetchIssuerJwks.mockClear();
		await post({ repos: [APPS], issuer: "https://203.0.113.10:6443", jwks: JWKS });
		expect(fetchIssuerJwks).not.toHaveBeenCalled();
		expect(inserted?.set).toMatchObject({ issuer: "https://203.0.113.10:6443", jwks: JWKS });
	});

	it("refuses another runner's job", async () => {
		verifyRunnerToken.mockResolvedValue({ runnerId: "33333333-3333-3333-3333-333333333333", tokenHash: "h" });
		const res = await post({ repos: [APPS] });
		expect(res.status).toBe(403);
		expect(inserted).toBeNull();
	});

	it.each([
		["a PLAN job", { job_type: "PLAN" }, "not_a_deploy_job"],
		["a finished deploy", { status: "SUCCESS" }, "job_not_running"],
		["a job with no environment", { environment_id: null }, "job_not_scoped"],
	])("refuses %s", async (_name, overrides, code) => {
		seed(overrides);
		const res = await post({ repos: [APPS] });
		expect(res.status).toBe(409);
		expect(await res.json()).toMatchObject({ code });
		expect(inserted).toBeNull();
	});

	it("refuses a repo the job does not reference", async () => {
		const res = await post({ repos: [APPS, "https://github.com/someone/else"] });
		expect(res.status).toBe(403);
		expect(await res.json()).toMatchObject({ code: "git_repo_not_authorized" });
		expect(inserted).toBeNull();
	});

	it("refuses a GitLab or Bitbucket repo no bot credential of the org covers", async () => {
		const gitlab = "https://code.acme.example/acme/apps";
		seed({}, [gitlab]);
		botCredentialCovers.mockResolvedValueOnce(false);
		const res = await post({ repos: [gitlab] });
		expect(res.status).toBe(422);
		expect(await res.json()).toMatchObject({ code: "bot_not_connected" });
		expect(inserted).toBeNull();
	});

	it("registers a GitLab or Bitbucket repo a bot credential of the job's org covers (#9434)", async () => {
		for (const repo of ["https://code.acme.example/acme/apps", "https://bitbucket.org/acme/charts"]) {
			inserted = null;
			seed({}, [repo]);
			botCredentialCovers.mockResolvedValueOnce(true);
			const res = await post({ repos: [repo] });
			expect(res.status).toBe(200);
			expect(botCredentialCovers).toHaveBeenLastCalledWith(expect.any(String), repo);
			expect(insertedValues()).toMatchObject({ repos: [repo] });
		}
	});

	it("refuses a repo on a host no git provider is configured at", async () => {
		const other = "https://git.example.org/acme/apps";
		seed({}, [other]);
		const res = await post({ repos: [other] });
		expect(res.status).toBe(422);
		expect(await res.json()).toMatchObject({ code: "provider_not_supported" });
		expect(botCredentialCovers).not.toHaveBeenCalledWith(expect.any(String), other);
	});

	it.each([
		["issuer without keys", { repos: [APPS], issuer: "https://x.example" }],
		["keys without issuer", { repos: [APPS], jwks: JWKS }],
		["an http issuer", { repos: [APPS], issuer: "http://x.example", jwks: JWKS }],
		["a private key", { repos: [APPS], issuer: "https://x.example", jwks: { keys: [{ ...JWKS.keys[0], d: "secret" }] } }],
		["no repos", { repos: [] }],
	])("refuses %s as invalid_request", async (_name, body) => {
		const res = await post(body);
		expect(res.status).toBe(400);
		expect(inserted).toBeNull();
	});

	it("refuses when the console has no public URL to put in the audience", async () => {
		delete process.env.NEXT_PUBLIC_APP_URL;
		delete process.env.BETTER_AUTH_URL;
		const res = await post({ repos: [APPS] });
		expect(res.status).toBe(409);
		expect(await res.json()).toMatchObject({ code: "console_url_unset" });
	});
});

describe("DELETE /api/jobs/[id]/gitops-binding", () => {
	it("deletes the environment's binding and says so", async () => {
		const res = await del();
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ deleted: true });
		expect(deletes).toBe(1);
	});

	it("answers deleted: false when there was no binding", async () => {
		deletableRows = 0;
		const res = await del();
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ deleted: false });
	});

	it("refuses another runner's job and deletes nothing", async () => {
		verifyRunnerToken.mockResolvedValue({ runnerId: "33333333-3333-3333-3333-333333333333", tokenHash: "h" });
		const res = await del();
		expect(res.status).toBe(403);
		expect(deletes).toBe(0);
	});

	it.each([
		["a PLAN job", { job_type: "PLAN" }, "not_a_deploy_job"],
		["a finished deploy", { status: "SUCCESS" }, "job_not_running"],
		["a job with no environment", { environment_id: null }, "job_not_scoped"],
	])("refuses %s and deletes nothing", async (_name, overrides, code) => {
		seed(overrides);
		const res = await del();
		expect(res.status).toBe(409);
		expect(await res.json()).toMatchObject({ code });
		expect(deletes).toBe(0);
	});
});
