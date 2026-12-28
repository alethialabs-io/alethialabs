// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The connectors board's reader (#6124, ADR 0005 D1) — the body that was the
// `getConnectorsWithStatus` server action, moved into lib/rpc/procedures/connectors.ts. Mocked
// boundaries: a thenable drizzle chain (getServiceDb + withScope), the guard, the PDP and the git
// token refresher. Tenancy (address beats session, a non-member is a 404) is proved for the
// procedure by tests/integration/rpc-tenancy.*; this file pins what the read RETURNS and what it
// does NOT do.

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/authz/guard", () => ({
	authorize: vi.fn(),
	currentActor: vi.fn(),
}));
vi.mock("@/lib/db", () => ({
	getServiceDb: vi.fn(),
	withScope: vi.fn(),
	// The connections list reads the viewer's agent grants in their own scope; both reads are mocked below.
	withActorScope: vi.fn(async (_actor: unknown, fn: (tx: unknown) => unknown) => fn({})),
}));
vi.mock("@/lib/agents/grants", () => ({ listConnectedAgents: vi.fn(async () => []) }));
vi.mock("@/lib/approvals/context", () => ({ readAgentPolicy: vi.fn(async () => ({ agentAccessEnabled: true })) }));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/authz", () => ({ getPdp: vi.fn() }));
vi.mock("@/app/server/actions/identities", () => ({ getValidProviderToken: vi.fn() }));
vi.mock("@/lib/git/github-app/install-requests", () => ({ readPendingInstallRequest: vi.fn(async () => null) }));
// The org's GitLab/Bitbucket bot credentials (#9434) are read through their own store; none here.
vi.mock("@/lib/git/bot-token/store", () => ({ listGitBotCredentials: vi.fn(async () => []) }));
// The test-organization flag is its own read (lib/test-org/is-test-org.ts); none is flagged unless a
// test says so, and it never consumes a seeded query result.
vi.mock("@/lib/test-org/is-test-org", () => ({ isTestOrganization: vi.fn(async () => false) }));
// The org's GitHub App (GIT-G3): no App on this console and no installation, unless a test says so.
vi.mock("@/lib/git/github-app/credentials", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/git/github-app/credentials")>()),
	loadAppCredentials: vi.fn(async () => null),
	loadAppCredentialsFor: vi.fn(async () => null),
}));
vi.mock("@/lib/git/github-app/connector-state", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/git/github-app/connector-state")>()),
	readLiveInstallations: vi.fn(async () => []),
}));

import { getValidProviderToken } from "@/app/server/actions/identities";
import { getPdp } from "@/lib/authz";
import { readPendingInstallRequest } from "@/lib/git/github-app/install-requests";
import { readLiveInstallations } from "@/lib/git/github-app/connector-state";
import { authorize, currentActor } from "@/lib/authz/guard";
import type { Actor } from "@/lib/authz/types";
import { withHiddenClouds } from "@/lib/cloud-providers/availability";
import type { Connector } from "@/lib/db/schema";
import {
	readConnectionsPage,
	readConnectorsBoard,
	readConnectorsWithStatus,
} from "@/lib/rpc/procedures/connectors";
import { getServiceDb, withScope } from "@/lib/db";
import { withHiddenConnectors } from "@/lib/connectors/listing";
import { isTestOrganization } from "@/lib/test-org/is-test-org";

/**
 * A drizzle-ish chain: every builder method returns the chain, and each terminal
 * await (`then`) shifts the next seeded result off `queue` (FIFO, matching the
 * action's deterministic query order). An Error in the queue is thrown on await.
 */
function makeDb() {
	const spies = {
		where: vi.fn(),
		update: vi.fn(),
		insert: vi.fn(),
		delete: vi.fn(),
		values: vi.fn(),
		onConflictDoUpdate: vi.fn(),
		set: vi.fn(),
	};
	let queue: unknown[] = [];
	const db: Record<string, unknown> = {};
	Object.assign(db, {
		select: () => db,
		from: () => db,
		innerJoin: () => db,
		leftJoin: () => db,
		orderBy: () => db,
		limit: () => db,
		returning: () => db,
		where: (...a: unknown[]) => {
			spies.where(...a);
			return db;
		},
		update: (...a: unknown[]) => {
			spies.update(...a);
			return db;
		},
		insert: (...a: unknown[]) => {
			spies.insert(...a);
			return db;
		},
		delete: (...a: unknown[]) => {
			spies.delete(...a);
			return db;
		},
		values: (...a: unknown[]) => {
			spies.values(...a);
			return db;
		},
		onConflictDoUpdate: (...a: unknown[]) => {
			spies.onConflictDoUpdate(...a);
			return db;
		},
		set: (...a: unknown[]) => {
			spies.set(...a);
			return db;
		},
		then: (resolve: (v: unknown) => void) => {
			const next = queue.length ? queue.shift() : [];
			if (next instanceof Error) throw next;
			return resolve(next);
		},
	});
	return {
		db,
		spies,
		setQueue: (q: unknown[]) => {
			queue = q;
		},
	};
}

let dbh: ReturnType<typeof makeDb>;

beforeEach(() => {
	vi.clearAllMocks();
	dbh = makeDb();
	vi.mocked(getServiceDb).mockReturnValue(dbh.db as never);
	// withScope just runs the callback against our chain and returns its (thenable) result.
	vi.mocked(withScope).mockImplementation(((_s: unknown, fn: (tx: unknown) => unknown) =>
		fn(dbh.db)) as never);
	vi.mocked(authorize).mockResolvedValue({
		userId: "user-1",
		orgId: "org-1",
	} as never);
	vi.mocked(currentActor).mockResolvedValue({
		userId: "user-1",
		orgId: "org-1",
	} as never);
});

describe("readConnectorsWithStatus", () => {
	/**
	 * Minimal catalog connector row; spread verbatim into the result. Typed against the real
	 * `Connector` row so a fictional `category` / `auth_method` / `status` is a COMPILE error — the
	 * blank-token-cloud-sheet bug slipped through because these fixtures used made-up auth methods
	 * ("token", "role", "wif") that no real catalog row can hold, so the real api_key routing was
	 * never exercised. (CLAUDE.md bans `Record<string, unknown>` for known shapes for exactly this.)
	 */
	function connector(over: Partial<Connector>): Partial<Connector> {
		return {
			id: "x",
			slug: "x",
			name: "X",
			category: "git",
			auth_method: "oauth",
			status: "active",
			sort_order: 0,
			...over,
		};
	}

	it("marks a git connector connected with a healthy token", async () => {
		// queue order: catalog, account tokens, cloud identities (all), api_key creds
		dbh.setQueue([
			[connector({ slug: "github", category: "git" })],
			[{ provider: "github", expires_at: null, refreshable: false }],
			[],
			[],
		]);
		const [row] = await readConnectorsWithStatus();
		expect(row.connected).toBe(true);
		expect(row.token_health).toBe("healthy");
		expect(row.group).toBe("source");
		expect(row.connection_details).toBeNull();
	});

	it("flags an expired git token (refresh available) as expired", async () => {
		dbh.setQueue([
			[connector({ slug: "github", category: "git" })],
			[
				{
					provider: "github",
					expires_at: new Date(Date.now() - 1000).toISOString(),
					refreshable: true,
				},
			],
			[],
			[],
		]);
		const [row] = await readConnectorsWithStatus();
		expect(row.token_health).toBe("expired");
	});

	it("surfaces a connected cloud account with its details and scope", async () => {
		dbh.setQueue([
			[connector({ slug: "aws", category: "cloud", auth_method: "iam_role" })],
			[],
			[
				{
					id: "ci-1",
					name: "prod",
					provider: "aws",
					credentials: { account_id: "123456789012", role_arn: "arn:x" },
					scope: "org",
					status: "connected",
					last_error: null,
					missing_permissions: [],
				},
			],
			[],
		]);
		const [row] = await readConnectorsWithStatus();
		expect(row.connected).toBe(true);
		expect(row.group).toBe("clouds");
		expect(row.scope).toBe("org");
		expect(row.cloud_health).toBeUndefined();
		expect(row.accounts).toHaveLength(1);
		expect(row.accounts?.[0]).toMatchObject({
			identityId: "ci-1",
			name: "prod",
			label: "123456789012",
			status: "connected",
		});
		expect(row.connection_details).toMatchObject({
			account_id: "123456789012",
			role_arn: "arn:x",
			cloud_identity_id: "ci-1",
		});
	});

	it("drives the re-verify treatment for a failed cloud verification", async () => {
		dbh.setQueue([
			[connector({ slug: "gcp", category: "cloud", auth_method: "service_account" })],
			[],
			[
				{
					id: "h-1",
					name: "GCP",
					provider: "gcp",
					status: "failed",
					last_error: "boom",
					// A genuinely-configured identity (has creds) whose verification failed.
					credentials: { project_id: "p-1" },
					scope: "org",
					missing_permissions: [],
				},
			],
			[],
		]);
		const [row] = await readConnectorsWithStatus();
		expect(row.connected).toBe(false);
		expect(row.cloud_health).toBe("failed");
		expect(row.last_error).toBe("boom");
		expect(row.reverify_identity_id).toBe("h-1");
	});

	// The reported bug: a cloud whose verification failed was filtered out of `accounts` entirely,
	// which left it with NO disconnect affordance anywhere in the UI — the connection was unremovable.
	// It must be listed, carrying its failure, so it can be re-verified or removed.
	it("lists a FAILED cloud account so it can still be removed", async () => {
		dbh.setQueue([
			[connector({ slug: "azure", category: "cloud", auth_method: "service_principal" })],
			[],
			[
				{
					id: "az-1",
					name: "Azure",
					provider: "azure",
					status: "disconnected",
					last_error: "AADSTS700016: Application with identifier '…' was not found",
					credentials: { subscription_id: "s-1", tenant_id: "t-1" },
					scope: "org",
					missing_permissions: [],
				},
			],
			[],
		]);
		const [row] = await readConnectorsWithStatus();
		expect(row.connected).toBe(false);
		expect(row.accounts).toHaveLength(1);
		expect(row.accounts?.[0]).toMatchObject({
			identityId: "az-1",
			status: "failed",
		});
		expect(row.accounts?.[0].lastError).toMatch(/AADSTS700016/);
	});

	// `degraded` is authenticated-but-under-permissioned. It is NOT disconnected, so the connector
	// still reads as connected — but it must say so rather than reporting an unqualified green.
	it("surfaces a DEGRADED account as connected, with its missing permissions", async () => {
		dbh.setQueue([
			[connector({ slug: "aws", category: "cloud", auth_method: "iam_role" })],
			[],
			[
				{
					id: "ci-d",
					name: "prod",
					provider: "aws",
					status: "degraded",
					last_error: null,
					credentials: { account_id: "1", role_arn: "arn:x" },
					scope: "org",
					missing_permissions: ["ec2:DescribeVpcs"],
				},
			],
			[],
		]);
		const [row] = await readConnectorsWithStatus();
		expect(row.connected).toBe(true);
		expect(row.cloud_health).toBe("degraded");
		expect(row.missing_permissions).toEqual(["ec2:DescribeVpcs"]);
		expect(row.reverify_identity_id).toBe("ci-d");
		expect(row.accounts?.[0]).toMatchObject({ status: "degraded" });
	});

	// One healthy + one broken account used to render as a flat "Connected", hiding the broken one
	// entirely — it was invisible and un-removable from the board.
	it("keeps a connector connected when one of two accounts is broken, but still lists the broken one", async () => {
		dbh.setQueue([
			[connector({ slug: "aws", category: "cloud", auth_method: "iam_role" })],
			[],
			[
				{
					id: "ok-1",
					name: "prod",
					provider: "aws",
					status: "connected",
					last_error: null,
					credentials: { account_id: "1", role_arn: "arn:a" },
					scope: "org",
					missing_permissions: [],
				},
				{
					id: "bad-1",
					name: "staging",
					provider: "aws",
					status: "disconnected",
					last_error: "role gone",
					credentials: { account_id: "2", role_arn: "arn:b" },
					scope: "org",
					missing_permissions: [],
				},
			],
			[],
		]);
		const [row] = await readConnectorsWithStatus();
		expect(row.connected).toBe(true);
		expect(row.accounts).toHaveLength(2);
		expect(row.accounts?.map((a) => a.status)).toEqual(["connected", "failed"]);
		// The healthy account is the primary — connection_details must not describe the broken one.
		expect(row.connection_details?.cloud_identity_id).toBe("ok-1");
	});

	it("ignores never-configured placeholder identities (no phantom 'Verification failed')", async () => {
		// A `disconnected` unverified row with EMPTY credentials — the sweeper poisoning an eager
		// connect-sheet placeholder. It must NOT surface as a failed verification.
		dbh.setQueue([
			[connector({ slug: "digitalocean", category: "cloud", auth_method: "api_key" })],
			[],
			[
				{
					id: "ph-1",
					name: "DO",
					provider: "digitalocean",
					status: "disconnected",
					last_error: "No API token is stored for this connection.",
					credentials: {},
					scope: "org",
					missing_permissions: [],
				},
			],
			[],
		]);
		// DigitalOcean is not offered by default, and a never-configured placeholder does not keep
		// its card listed; the card is read here with the cloud re-enabled.
		const [row] = await withHiddenClouds(["digitalocean"], () => readConnectorsWithStatus());
		expect(row.connected).toBe(false);
		expect(row.cloud_health).toBeUndefined();
		expect(row.last_error).toBeUndefined();
		expect(row.reverify_identity_id).toBeUndefined();
		expect(row.accounts).toEqual([]);
	});

	describe("a cloud this deployment does not offer", () => {
		/** A configured account on `provider`, as the identity read returns it. */
		function configuredAccount(provider: string) {
			return {
				id: `acct-${provider}`,
				name: `${provider} account`,
				provider,
				status: "connected",
				last_error: null,
				credentials: { token: "enc:…", role_arn: "acs:ram::5123456789012345:role/R", account_id: "5123456789012345" },
				scope: "org",
				missing_permissions: [],
			};
		}

		it.each(["digitalocean", "civo"] as const)(
			"leaves the %s card out when the org has no account on it",
			async (slug) => {
				dbh.setQueue([
					[
						connector({ id: "c-aws", slug: "aws", category: "cloud", auth_method: "iam_role" }),
						connector({ id: `c-${slug}`, slug, category: "cloud", auth_method: "api_key" }),
					],
					[],
					[],
					[],
				]);
				const rows = await readConnectorsWithStatus();
				expect(rows.map((r) => r.slug)).toEqual(["aws"]);
			},
		);

		it.each(["digitalocean", "civo"] as const)(
			"keeps the %s card, with its account, for an org that has one",
			async (slug) => {
				dbh.setQueue([
					[connector({ id: `c-${slug}`, slug, category: "cloud", auth_method: "api_key" })],
					[],
					[configuredAccount(slug)],
					[],
				]);
				const rows = await readConnectorsWithStatus();
				expect(rows.map((r) => r.slug)).toEqual([slug]);
				expect(rows[0].accounts?.map((a) => a.identityId)).toEqual([`acct-${slug}`]);
			},
		);

		it("does not keep a card for a placeholder that was never configured", async () => {
			dbh.setQueue([
				[connector({ slug: "digitalocean", category: "cloud", auth_method: "iam_role" })],
				[],
				[{ ...configuredAccount("digitalocean"), credentials: {}, status: "pending" }],
				[],
			]);
			expect(await readConnectorsWithStatus()).toEqual([]);
		});

		it.each(["digitalocean", "civo"] as const)(
			"lists the %s card with no account once the cloud is re-enabled",
			async (slug) => {
				dbh.setQueue([
					[connector({ id: `c-${slug}`, slug, category: "cloud", auth_method: "api_key" })],
					[],
					[],
					[],
				]);
				const rows = await withHiddenClouds([slug], () => readConnectorsWithStatus());
				expect(rows.map((r) => r.slug)).toEqual([slug]);
			},
		);

		it("never leaves out a card that is not a cloud", async () => {
			dbh.setQueue([
				[connector({ slug: "digitalocean", category: "registry", auth_method: "api_key" })],
				[],
				[],
				[],
			]);
			const rows = await readConnectorsWithStatus();
			expect(rows.map((r) => r.slug)).toEqual(["digitalocean"]);
		});
	});

	it("still surfaces a genuine lost-access (disconnected) token cloud that has credentials", async () => {
		dbh.setQueue([
			[connector({ slug: "hetzner", category: "cloud", auth_method: "api_key" })],
			[],
			[
				{
					id: "d-1",
					name: "Hetzner",
					provider: "hetzner",
					status: "disconnected",
					last_error: "Token rejected by hetzner (HTTP 401).",
					credentials: { token: "enc:…" },
					scope: "org",
					missing_permissions: [],
				},
			],
			[],
		]);
		const [row] = await readConnectorsWithStatus();
		expect(row.cloud_health).toBe("failed");
		expect(row.reverify_identity_id).toBe("d-1");
	});

	it("marks an api_key connector connected from a verified stored credential", async () => {
		dbh.setQueue([
			[connector({ slug: "vault", category: "secrets", auth_method: "api_key" })],
			[],
			[],
			[{ slug: "vault", is_verified: true, scope: "org" }],
		]);
		const [row] = await readConnectorsWithStatus();
		expect(row.connected).toBe(true);
		expect(row.group).toBe("secrets");
		expect(row.scope).toBe("org");
		expect(row.token_health).toBe("healthy");
	});

	describe("which connectors are offered (lib/connectors/listing.ts)", () => {
		const vault = connector({ id: "c-vault", slug: "vault", name: "HashiCorp Vault", category: "secrets", auth_method: "api_key" });
		const dockerhub = connector({ id: "c-dh", slug: "dockerhub", name: "Docker Hub", category: "registry", auth_method: "api_key" });
		const stub = connector({ id: "c-ecr", slug: "ecr-xacct", category: "registry", auth_method: "api_key", status: "coming_soon" });
		const alibaba = connector({ id: "c-ali", slug: "alibaba", category: "cloud", auth_method: "ram_role" });

		it("drops a row the catalog does not list, a coming-soon stub and a parked cloud; keeps a listed row", async () => {
			dbh.setQueue([[vault, dockerhub, stub, alibaba], [], [], []]);
			const rows = await readConnectorsWithStatus();
			expect(rows.map((r) => r.slug)).toEqual(["dockerhub"]);
			expect(isTestOrganization).toHaveBeenCalledWith("org-1");
		});

		it("keeps an unlisted row the organization already connected, so it can be managed", async () => {
			dbh.setQueue([[vault, dockerhub], [], [], [{ slug: "vault", is_verified: true, scope: "org" }]]);
			const rows = await readConnectorsWithStatus();
			expect(rows.map((r) => [r.slug, r.connected])).toEqual([
				["vault", true],
				["dockerhub", false],
			]);
			// Nothing left to decide, so the test-organization flag is not read.
			expect(isTestOrganization).not.toHaveBeenCalled();
		});

		it("keeps the parked cloud for an organization with a configured account on it", async () => {
			const configured = {
				id: "ci-ali",
				name: "Alibaba Cloud (5123)",
				provider: "alibaba",
				credentials: { role_arn: "acs:ram::5123:role/x", account_id: "5123" },
				scope: "org",
				status: "connected",
				last_error: null,
				missing_permissions: [],
			};
			dbh.setQueue([[alibaba], [], [configured], []]);
			const rows = await readConnectorsWithStatus();
			expect(rows.map((r) => [r.slug, r.connected])).toEqual([["alibaba", true]]);
		});

		it("shows every active unlisted row to a test organization, and still no stub", async () => {
			vi.mocked(isTestOrganization).mockResolvedValueOnce(true);
			dbh.setQueue([[vault, dockerhub, stub, alibaba], [], [], []]);
			const rows = await readConnectorsWithStatus();
			expect(rows.map((r) => r.slug)).toEqual(["vault", "dockerhub", "alibaba"]);
		});

		it("shows an unlisted row the operator setting offers again", async () => {
			dbh.setQueue([[vault, dockerhub], [], [], []]);
			const rows = await withHiddenConnectors(["vault"], () => readConnectorsWithStatus());
			expect(rows.map((r) => r.slug)).toEqual(["vault", "dockerhub"]);
		});

		it("a logged-out read lists only what the catalog offers, and asks about no organization", async () => {
			vi.mocked(currentActor).mockRejectedValue(new Error("no session"));
			dbh.setQueue([[vault, dockerhub, stub]]);
			const rows = await readConnectorsWithStatus();
			expect(rows.map((r) => r.slug)).toEqual(["dockerhub"]);
			expect(isTestOrganization).not.toHaveBeenCalled();
		});
	});

	it("falls back to a logged-out catalog (everything disconnected) when no actor", async () => {
		vi.mocked(currentActor).mockRejectedValue(new Error("no session"));
		// Only the public catalog query runs when scope is null.
		dbh.setQueue([
			[connector({ slug: "github", category: "git" })],
		]);
		const [row] = await readConnectorsWithStatus();
		expect(row.connected).toBe(false);
		expect(row.connection_details).toBeNull();
	});
});

describe("readConnectorsBoard", () => {
	const actor: Actor = { userId: "user-1", orgId: "org-1", credential: "session" };
	const cloudCatalogRow: Partial<Connector> = {
		id: "c-aws",
		slug: "aws",
		name: "AWS",
		category: "cloud",
		auth_method: "iam_role",
		status: "active",
		sort_order: 0,
	};
	const configuredAws = {
		id: "11111111-1111-4111-8111-111111111111",
		name: "AWS Account (123456789012)",
		provider: "aws",
		credentials: {
			role_arn: "arn:aws:iam::123456789012:role/alethia",
			account_id: "123456789012",
			// Fields the board must never echo, even though the row carries them.
			external_id: "EXTERNAL-ID-SECRET",
			token: "ENCRYPTED-TOKEN-ENVELOPE",
		},
		scope: "org",
		status: "connected",
		last_error: null,
		missing_permissions: [],
	};

	beforeEach(() => {
		vi.mocked(getPdp).mockReturnValue({
			can: vi.fn(async () => ({ allowed: true })),
		} as never);
	});

	it("names a re-enabled cloud in the offered set, in catalog order", async () => {
		dbh.setQueue([[cloudCatalogRow], [], [configuredAws], []]);
		const board = await withHiddenClouds(["civo", "digitalocean"], () => readConnectorsBoard(actor));
		expect(board.offeredClouds).toEqual(["aws", "gcp", "azure", "alibaba", "digitalocean", "hetzner", "civo"]);
		expect(board.platformConfigured).toHaveProperty("civo", true);
	});

	it("returns the catalog with status, the manage capability and the platform map — and writes nothing", async () => {
		dbh.setQueue([[cloudCatalogRow], [], [configuredAws], []]);
		const board = await readConnectorsBoard(actor);
		expect(board.canManage).toBe(true);
		expect(board.integrations).toHaveLength(1);
		expect(board.integrations[0].connected).toBe(true);
		expect(board.platformConfigured).toHaveProperty("hetzner", true);
		expect(board.platformConfigured).toHaveProperty("digitalocean", false);
		expect(board.offeredClouds).toEqual(["aws", "gcp", "azure", "alibaba", "hetzner"]);
		// The page used to create a pending identity per unconnected cloud while rendering. A GET
		// must not: no insert, update or delete is issued by the board read.
		expect(dbh.spies.insert).not.toHaveBeenCalled();
		expect(dbh.spies.update).not.toHaveBeenCalled();
		expect(dbh.spies.delete).not.toHaveBeenCalled();
	});

	it("carries the org's pending GitHub App install request, read for this actor", async () => {
		const request = {
			id: "req-1",
			accountLogin: "acme",
			requesterLogin: "me",
			requestedBy: "user-1",
			createdAt: "2026-12-02T10:00:00.000Z",
			expiresAt: "2026-12-16T10:00:00.000Z",
		};
		vi.mocked(readPendingInstallRequest).mockResolvedValueOnce(request);
		dbh.setQueue([[cloudCatalogRow], [], [configuredAws], []]);
		const board = await readConnectorsBoard(actor);
		expect(board.githubAppInstallRequest).toEqual(request);
		expect(vi.mocked(readPendingInstallRequest).mock.calls[0]?.[0]).toBe(actor);
		dbh.setQueue([[cloudCatalogRow], [], [configuredAws], []]);
		expect((await readConnectorsBoard(actor)).githubAppInstallRequest).toBeNull();
	});

	it("puts the org's GitHub App state on the GitHub row, and on no other (GIT-G3)", async () => {
		vi.mocked(readLiveInstallations).mockResolvedValueOnce([
			{
				id: "inst-1",
				installation_id: "4242",
				account_login: "acme",
				account_type: "organization",
				repository_selection: "selected",
				status: "active",
			},
		]);
		const git: Partial<Connector> = { id: "g", slug: "github", name: "GitHub", category: "git", auth_method: "oauth", status: "active", sort_order: 1 };
		dbh.setQueue([[cloudCatalogRow, git], [], [configuredAws], []]);
		const board = await readConnectorsBoard(actor);
		const github = board.integrations.find((i) => i.slug === "github");
		expect(github?.github_app).toEqual({
			kind: "installed",
			installations: [
				{
					id: "inst-1",
					accountLogin: "acme",
					accountType: "organization",
					repositorySelection: "selected",
					status: "active",
					manageUrl: "https://github.com/organizations/acme/settings/installations/4242",
				},
			],
		});
		expect(board.integrations.find((i) => i.slug === "aws")?.github_app).toBeUndefined();
		expect(vi.mocked(readLiveInstallations).mock.calls[0]?.[0]).toBe(actor);
	});

	it("never puts a stored secret on the wire: only the named public identifiers travel", async () => {
		dbh.setQueue([[cloudCatalogRow], [], [configuredAws], []]);
		const board = await readConnectorsBoard(actor);
		const wire = JSON.stringify(board);
		expect(wire).not.toContain("EXTERNAL-ID-SECRET");
		expect(wire).not.toContain("ENCRYPTED-TOKEN-ENVELOPE");
		expect(board.integrations[0].connection_details).toEqual({
			account_id: "123456789012",
			role_arn: "arn:aws:iam::123456789012:role/alethia",
			project_id: undefined,
			service_account_email: undefined,
			tenant_id: undefined,
			subscription_id: undefined,
			cloud_identity_id: configuredAws.id,
		});
	});

	it("takes no filter: the catalogue is the same for every view of the page", async () => {
		const git: Partial<Connector> = { id: "g", slug: "github", name: "GitHub", category: "git", auth_method: "oauth", status: "active", sort_order: 1 };
		dbh.setQueue([[cloudCatalogRow, git], [], [configuredAws], []]);
		const board = await readConnectorsBoard(actor);
		expect(board.integrations.map((i) => i.slug)).toEqual(["aws", "github"]);
		expect(board).not.toHaveProperty("view");
	});

	it("reports canManage=false when the PDP grants neither manage action", async () => {
		vi.mocked(getPdp).mockReturnValue({ can: vi.fn(async () => ({ allowed: false })) } as never);
		dbh.setQueue([[cloudCatalogRow], [], [], []]);
		expect((await readConnectorsBoard(actor)).canManage).toBe(false);
	});

	it("refreshes an expired-but-refreshable git link, then reads the status again", async () => {
		const git: Partial<Connector> = { id: "g", slug: "github", name: "GitHub", category: "git", auth_method: "oauth", status: "active", sort_order: 0 };
		const past = new Date(Date.now() - 60_000).toISOString();
		dbh.setQueue([
			[git],
			[{ provider: "github", expires_at: past, refreshable: true }],
			[],
			[],
			// the second read, after the refresh
			[git],
			[{ provider: "github", expires_at: null, refreshable: true }],
			[],
			[],
		]);
		vi.mocked(getValidProviderToken).mockResolvedValue("t");
		const board = await readConnectorsBoard(actor);
		expect(getValidProviderToken).toHaveBeenCalledWith("github");
		expect(board.integrations[0].token_health).toBe("healthy");
	});

	it("a failed read is an error, never an empty board", async () => {
		dbh.setQueue([new Error("db down")]);
		await expect(readConnectorsBoard(actor)).rejects.toThrow("db down");
	});

	describe("readConnectionsPage — the Connectors page's keyset list", () => {
		const git: Partial<Connector> = { id: "g", slug: "github", name: "GitHub", category: "git", auth_method: "oauth", status: "active", sort_order: 1 };

		it("pages the rows the filter leaves, with facets over the UNFILTERED rows on the first page", async () => {
			dbh.setQueue([[cloudCatalogRow, git], [], [configuredAws], []]);
			const page = await readConnectionsPage(actor, { kind: ["source"] }, { limit: 50 });
			// Nothing on GitHub is connected, so the filter leaves no row — and the Clouds option is still offered.
			expect(page.rows).toEqual([]);
			expect(page.facets?.kind).toEqual([{ value: "clouds", count: 1 }]);
			expect(page.universeEmpty).toBe(false);
		});

		it("answers the same facets with and without a filter", async () => {
			dbh.setQueue([[cloudCatalogRow, git], [], [configuredAws], []]);
			const filtered = await readConnectionsPage(actor, { state: ["attention"] }, { limit: 50 });
			dbh.setQueue([[cloudCatalogRow, git], [], [configuredAws], []]);
			const all = await readConnectionsPage(actor, {}, { limit: 50 });
			expect(filtered.facets).toEqual(all.facets);
			expect(all.rows.map((r) => r.id)).toEqual([`cloud:${configuredAws.id}`]);
		});
	});
});
