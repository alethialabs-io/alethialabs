// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// The `/api/cli/connections` routes behind `alethia connector list` and `alethia connector show`.
// They are thin: the CLI token's PDP check (`authorizeCli`, `view` on `connector`), then the
// Connectors page's OWN read (`readConnectorsBoard`) as the token's actor, projected to CLI rows by
// lib/cli/connections.ts. What is held here:
//
//   · a caller the PDP refuses: the refusal returns before anything is read;
//   · the board is read as the token's actor (org scoping is the board's — RLS under that actor);
//   · every kind of connection the board holds becomes a row, a catalogue entry with nothing connected
//     does not;
//   · a service token pinned to a shared org sees no personal connection (the minter's own);
//   · NO SECRET reaches the response: values planted in every field the board could carry one are absent;
//   · show: an id outside the caller's view is the same 404 as an unknown one;
//   · a failure is a 500 that forwards nothing of the error.

import { NextResponse } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const ORG = "22222222-2222-4222-8222-222222222222";
const USER = "11111111-1111-4111-8111-111111111111";
const SESSION = { userId: USER, orgId: ORG, credential: "session" };
const TOKEN = { userId: USER, orgId: ORG, credential: "service_token" };

/** A value no response may contain: planted wherever a board row could carry a credential. */
const SECRET = "sk-planted-secret-0123456789";

const h = vi.hoisted(() => ({
	authorizeCli: vi.fn(),
	readConnectorsBoard: vi.fn(),
	injected: [] as unknown[],
	logged: [] as unknown[],
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/db", () => ({ getServiceDb: () => ({}), withScope: () => ({}) }));
vi.mock("@/lib/authz/guard", () => ({ authorizeCli: h.authorizeCli }));
vi.mock("@/lib/authz/actor-context", () => ({
	runWithActor: async (actor: unknown, fn: () => Promise<unknown>) => {
		h.injected.push(actor);
		return fn();
	},
}));
vi.mock("@/lib/rpc/procedures/connectors", () => ({ readConnectorsBoard: h.readConnectorsBoard }));
vi.mock("@/lib/observability/log", () => ({
	log: { error: (...args: unknown[]) => h.logged.push(args), warn: () => {}, info: () => {} },
}));

import { GET as SHOW } from "@/app/api/cli/connections/[id]/route";
import { GET as LIST } from "@/app/api/cli/connections/route";

/** The catalogue fields every board row carries. */
function catalog(slug: string, name: string, category: string, auth_method: string) {
	return { id: `cat-${slug}`, slug, name, category, auth_method, description: SECRET, docs_url: null, status: "active" };
}

/** A board's integrations with one connection of every kind, secrets planted around them. */
function integrations() {
	return [
		{
			...catalog("aws", "Amazon Web Services", "cloud", "iam_role"),
			group: "clouds",
			connected: true,
			scope: "org",
			connection_details: { account_id: "123456789012", role_arn: SECRET, cloud_identity_id: "ci-org" },
			accounts: [
				{
					identityId: "ci-org",
					name: "prod",
					label: "123456789012",
					status: "connected",
					scope: "org",
					createdAt: "2026-01-01T00:00:00.000Z",
					setup: { roleArn: SECRET },
				},
				{
					identityId: "ci-mine",
					name: "my sandbox",
					label: "999999999999",
					status: "failed",
					lastError: "AssumeRoleWithWebIdentity was denied",
					scope: "personal",
					createdAt: "2026-01-02T00:00:00.000Z",
				},
			],
		},
		{ ...catalog("gcp", "Google Cloud", "cloud", "service_account"), group: "clouds", connected: false, accounts: [], connection_details: null },
		{
			...catalog("github", "GitHub", "git", "oauth"),
			group: "source",
			connected: true,
			connection_details: null,
			token_health: "expired",
			linked_at: "2026-02-01T00:00:00.000Z",
			github_app: {
				kind: "installed",
				installations: [
					{ id: "inst-1", accountLogin: "acme", accountType: "organization", repositorySelection: "all", status: "active", manageUrl: SECRET },
				],
			},
		},
		{
			...catalog("gitlab", "GitLab", "git", "oauth"),
			group: "source",
			connected: false,
			connection_details: null,
			git_bots: [
				{
					id: "bot-1",
					provider: "gitlab",
					host: "gitlab.com",
					namespace: "acme",
					kind: "gitlab_group_token",
					clientId: SECRET,
					status: "revoked",
					lastError: "401 from GitLab",
					tokenExpiresAt: null,
					rotatedAt: null,
					lastUsedAt: null,
					createdAt: "2026-03-01T00:00:00.000Z",
				},
			],
		},
		{
			...catalog("cloudflare", "Cloudflare", "dns", "api_key"),
			group: "dns",
			connected: true,
			scope: "org",
			credential_id: "cred-1",
			connection_details: null,
			token_health: "refresh_failed",
		},
		{ ...catalog("ghcr", "GitHub Container Registry", "registry", "api_key"), group: "registries", connected: false, connection_details: null },
	];
}

/** A GET of `path`. */
function get(path: string): Request {
	return new Request(`https://console.local${path}`, { method: "GET" });
}

/** The ids in a list answer. */
async function listIds(res: Response): Promise<string[]> {
	const body = await res.json();
	return body.connections.map((c: { id: string }) => c.id);
}

beforeEach(() => {
	h.authorizeCli.mockReset();
	h.readConnectorsBoard.mockReset();
	h.injected.length = 0;
	h.logged.length = 0;
	h.authorizeCli.mockResolvedValue({ actor: SESSION, credential: "session", orgScope: [ORG] });
	h.readConnectorsBoard.mockResolvedValue({ integrations: integrations() });
});

describe("GET /api/cli/connections", () => {
	it("asks the PDP for view on connector, and a refusal reads nothing", async () => {
		h.authorizeCli.mockResolvedValue({ error: NextResponse.json({ error: "Forbidden" }, { status: 403 }) });
		const res = await LIST(get("/api/cli/connections"));
		expect(res.status).toBe(403);
		expect(h.authorizeCli.mock.calls[0]?.[1]).toBe("view");
		expect(h.authorizeCli.mock.calls[0]?.[2]).toEqual({ type: "connector" });
		expect(h.readConnectorsBoard).not.toHaveBeenCalled();
	});

	it("reads the board as the token's actor and lists every connection, not the catalogue", async () => {
		const res = await LIST(get("/api/cli/connections"));
		expect(res.status).toBe(200);
		expect(h.injected).toEqual([SESSION]);
		expect(h.readConnectorsBoard.mock.calls[0]?.[0]).toEqual(SESSION);
		expect(await listIds(res)).toEqual(["ci-org", "ci-mine", "link:github", "inst-1", "bot-1", "cred-1"]);
	});

	it("carries each row's kind, state and the CLI's cloud label", async () => {
		const body = await (await LIST(get("/api/cli/connections"))).json();
		const byId = new Map(body.connections.map((c: { id: string }) => [c.id, c]));
		expect(byId.get("ci-org")).toMatchObject({
			kind: "cloud",
			method: "cloud_account",
			provider: "aws",
			label: "AWS (123456789012)",
			name: "prod",
			state: "connected",
			scope: "org",
			created_at: "2026-01-01T00:00:00.000Z",
		});
		expect(byId.get("ci-mine")).toMatchObject({ state: "failed", detail: "AssumeRoleWithWebIdentity was denied", scope: "personal" });
		expect(byId.get("link:github")).toMatchObject({ kind: "git", method: "git_link", state: "expired", scope: "personal" });
		expect(byId.get("inst-1")).toMatchObject({ method: "github_app", label: "acme", state: "connected" });
		expect(byId.get("bot-1")).toMatchObject({ method: "git_bot", label: "gitlab.com/acme", state: "failed", detail: "401 from GitLab" });
		expect(byId.get("cred-1")).toMatchObject({ kind: "dns", method: "api_key", state: "unverified" });
	});

	it("gives a service token on a shared org the org's connections only", async () => {
		h.authorizeCli.mockResolvedValue({ actor: TOKEN, credential: "service_token", serviceTokenId: "st", orgScope: [ORG] });
		const ids = await listIds(await LIST(get("/api/cli/connections")));
		expect(ids).not.toContain("ci-mine");
		expect(ids).not.toContain("link:github");
		expect(ids).toEqual(["ci-org", "inst-1", "bot-1", "cred-1"]);
	});

	it("keeps a service token on its minter's personal workspace on the personal rows", async () => {
		const personal = { ...TOKEN, orgId: USER };
		h.authorizeCli.mockResolvedValue({ actor: personal, credential: "service_token", serviceTokenId: "st", orgScope: [USER] });
		expect(await listIds(await LIST(get("/api/cli/connections")))).toContain("ci-mine");
	});

	it("puts no secret on the wire, whatever the board carried", async () => {
		const text = await (await LIST(get("/api/cli/connections"))).text();
		expect(text).not.toContain(SECRET);
		expect(text).not.toContain("role_arn");
		expect(text).not.toContain("connection_details");
	});

	it("answers a failure with a bare 500 and logs only its class", async () => {
		h.readConnectorsBoard.mockRejectedValue(new Error(`provider said ${SECRET}`));
		const res = await LIST(get("/api/cli/connections"));
		expect(res.status).toBe(500);
		expect(await res.text()).not.toContain(SECRET);
		expect(JSON.stringify(h.logged)).not.toContain(SECRET);
	});
});

describe("GET /api/cli/connections/:id", () => {
	/** The show route for `id`. */
	function show(id: string) {
		return SHOW(get(`/api/cli/connections/${id}`), { params: Promise.resolve({ id }) });
	}

	it("answers one connection from the same read", async () => {
		const res = await show("cred-1");
		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body.connection).toMatchObject({ id: "cred-1", provider: "cloudflare" });
		expect(JSON.stringify(body)).not.toContain(SECRET);
	});

	it("is a 404 for an id the caller cannot see, the same as an unknown one", async () => {
		h.authorizeCli.mockResolvedValue({ actor: TOKEN, credential: "service_token", serviceTokenId: "st", orgScope: [ORG] });
		const hidden = await show("ci-mine");
		const unknown = await show("00000000-0000-4000-8000-000000000000");
		expect(hidden.status).toBe(404);
		expect(unknown.status).toBe(404);
		expect(await hidden.json()).toEqual(await unknown.json());
	});

	it("refuses before reading when the PDP refuses", async () => {
		h.authorizeCli.mockResolvedValue({ error: NextResponse.json({ error: "Forbidden" }, { status: 403 }) });
		expect((await show("cred-1")).status).toBe(403);
		expect(h.readConnectorsBoard).not.toHaveBeenCalled();
	});
});
