// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Mocked-boundary tests for lib/cloud-providers/connections.ts. The only boundaries stubbed are
// the service DB (a thenable drizzle-ish chain whose query results are a per-test FIFO queue), the
// alerts emitter, the scaler notifier, and the secret-encryptor. Everything else — the pure ARN /
// WIF / GUID parsers, the per-provider toStatus mapping, the credential/config-snapshot builders,
// and the connected/revoked alert branching — runs for real. We assert the persisted `.set()` /
// inserted `.values()` payloads, the returned shapes, and which boundary fired with what.

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";

vi.mock("@/lib/db", () => ({ getServiceDb: vi.fn() }));
vi.mock("@/lib/alerts/emit", () => ({ emitAlertEventSafe: vi.fn() }));
vi.mock("@/lib/alerts/connection-alerts", () => ({ applyConnectionVerify: vi.fn() }));
vi.mock("@/lib/crypto/secrets", () => ({
	encryptSecret: vi.fn((v: unknown) => `ENC::${JSON.stringify(v)}`),
}));
// Verification is server-side now: the save fns probe health inline (no runner, no job) and kick off
// the inventory sync in the background. Both boundaries are stubbed; `probeHealth` defaults to CONNECTED.
vi.mock("@/lib/cloud-providers/health", () => ({ probeHealth: vi.fn() }));
// The connect-time trust check (a second sign-in with a subject that is not this organization's)
// defaults to "bound"; the case that refuses an unbound trust sets it per test.
vi.mock("@/lib/cloud-providers/trust-binding", () => ({
	checkTrustBinding: vi.fn(),
	TRUST_NOT_BOUND_ERROR: "trust not bound to this organization",
}));
vi.mock("@/lib/cloud-providers/inventory", () => ({
	syncCloudInventory: vi.fn(),
	purgeCloudInventory: vi.fn(),
}));
vi.mock("@/lib/cloud-providers/capabilities", () => ({
	hasServerSideCapabilities: vi.fn(() => true),
	syncCloudCapabilities: vi.fn(),
	purgeCloudCapabilities: vi.fn(),
}));
vi.mock("@/lib/cloud-providers/capabilities/services-index", () => ({
	purgeCloudServiceCapabilities: vi.fn(),
}));
vi.mock("@/lib/cloud-providers/capabilities/quotas-index", () => ({
	purgeCloudQuotaCapabilities: vi.fn(),
}));
// Observability boundaries: every verify outcome is logged, and a hard failure is reported to PostHog
// Error tracking. Both are stubbed so we can assert they fire without a real logger / PostHog client.
vi.mock("@/lib/observability/log", () => ({
	log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("@/lib/analytics/server", () => ({ captureServerException: vi.fn() }));
// The delete-blocker backstop (#6927) is its own unit (tests/lib/deletion/); here it is a seam.
vi.mock("@/lib/deletion/list", () => ({ assertNothingBlocks: vi.fn() }));
// The test-organization flag is its own read; no organization is flagged unless a test says so.
vi.mock("@/lib/test-org/is-test-org", () => ({ isTestOrganization: vi.fn(async () => false) }));

import {
	disconnectIdentity,
	getStatus,
	initIdentity,
	listIdentities,
	parseAwsRoleArn,
	parseWifConfig,
	renameIdentity,
	reverifyConnection,
	saveAlibabaIdentity,
	saveAwsIdentity,
	saveAzureIdentity,
	saveGcpIdentity,
	saveTokenCloudIdentity,
} from "@/lib/cloud-providers/connections";
import { CloudNotOfferedError, withHiddenClouds } from "@/lib/cloud-providers/availability";
import { hideCloudInCatalog } from "@/tests/support/hidden-provisionable-cloud";
import { withHiddenConnectors } from "@/lib/connectors/listing";
import { isTestOrganization } from "@/lib/test-org/is-test-org";
import { applyConnectionVerify } from "@/lib/alerts/connection-alerts";
import { emitAlertEventSafe } from "@/lib/alerts/emit";
import { getServiceDb } from "@/lib/db";
import { probeHealth } from "@/lib/cloud-providers/health";
import { checkTrustBinding } from "@/lib/cloud-providers/trust-binding";
import { purgeCloudInventory } from "@/lib/cloud-providers/inventory";
import { purgeCloudCapabilities } from "@/lib/cloud-providers/capabilities";
import { purgeCloudServiceCapabilities } from "@/lib/cloud-providers/capabilities/services-index";
import { purgeCloudQuotaCapabilities } from "@/lib/cloud-providers/capabilities/quotas-index";
import { encryptSecret } from "@/lib/crypto/secrets";
import { log } from "@/lib/observability/log";
import { captureServerException } from "@/lib/analytics/server";
import { projects } from "@/lib/db/schema";
import { DeleteBlockedError } from "@/lib/deletion/blockers";
import { assertNothingBlocks } from "@/lib/deletion/list";

const SCOPE = { userId: "user-1", orgId: "org-1" };

/** A CONNECTED health probe result (auth ok, no missing permissions). */
const CONNECTED = {
	status: "connected" as const,
	accountId: "acc-123",
	error: null,
	missingPermissions: [] as string[],
};

/**
 * Builds a thenable drizzle-ish db. Every terminal await (a chain `.then`, or `.execute`)
 * dequeues the next pushed result, so distinct queries inside one SUT call resolve to
 * distinct rows in call order. `.set()` / `.values()` payloads are captured for assertions, and
 * each `.update(table)` is recorded with the predicate its `.where()` was given.
 */
function makeDb() {
	const results: unknown[] = [];
	const sets: Record<string, unknown>[] = [];
	const values: Record<string, unknown>[] = [];
	const executes: unknown[] = [];
	const updates: { table: unknown; where?: SQL }[] = [];
	function chain(update?: { table: unknown; where?: SQL }): Record<string, unknown> {
		const c: Record<string, unknown> = {};
		Object.assign(c, {
			select: () => c,
			from: () => c,
			where: (w: SQL) => {
				if (update) update.where = w;
				return c;
			},
			limit: () => c,
			orderBy: () => c,
			set: (v: Record<string, unknown>) => {
				sets.push(v);
				return c;
			},
			values: (v: Record<string, unknown>) => {
				values.push(v);
				return c;
			},
			returning: () => c,
			then: (resolve: (v: unknown) => void) => resolve(results.shift()),
		});
		return c;
	}
	return {
		select: () => chain(),
		insert: () => chain(),
		update: (table: unknown) => {
			const entry: { table: unknown; where?: SQL } = { table };
			updates.push(entry);
			return chain(entry);
		},
		execute: (arg: unknown) => {
			executes.push(arg);
			return Promise.resolve(results.shift());
		},
		_results: results,
		_sets: sets,
		_values: values,
		_executes: executes,
		_updates: updates,
	};
}

let db: ReturnType<typeof makeDb>;

/** Enqueue query results in the order the SUT will await them. */
function queue(...rows: unknown[]) {
	db._results.push(...rows);
}

beforeEach(() => {
	vi.clearAllMocks();
	db = makeDb();
	vi.mocked(getServiceDb).mockReturnValue(db as never);
	vi.mocked(probeHealth).mockResolvedValue(CONNECTED);
	vi.mocked(checkTrustBinding).mockResolvedValue({ kind: "bound" });
});

/**
 * Queues the DB results a successful server-side verify awaits AFTER the save fn's own
 * load+credential-update: verifyConnectionInline re-loads the identity, updates its status, then
 * re-loads it once more to seed the background inventory sync. `provider`/`status` shape the alert branch.
 */
function queueVerify(provider: string) {
	queue(
		[{ id: "ci", provider, status: "testing", credentials: {} }], // verify loadIdentity
		[], // status update
		[{ id: "ci", provider, status: "connected", credentials: {} }], // reload for inventory
	);
}

// --- pure parsers ---

describe("parseAwsRoleArn", () => {
	it("extracts the 12-digit account id from a valid role ARN", () => {
		expect(parseAwsRoleArn("arn:aws:iam::123456789012:role/AlethiaRole")).toEqual({
			accountId: "123456789012",
		});
	});

	it("throws on a non-role / malformed ARN", () => {
		expect(() => parseAwsRoleArn("arn:aws:iam::123:user/foo")).toThrow(/Invalid format/);
		expect(() => parseAwsRoleArn("not-an-arn")).toThrow(/Invalid format/);
	});
});

describe("parseWifConfig", () => {
	const validWif = JSON.stringify({
		type: "external_account",
		audience:
			"//iam.googleapis.com/projects/123456789/locations/global/workloadIdentityPools/pool/providers/prov",
		service_account_impersonation_url:
			"https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/my-sa@my-project.iam.gserviceaccount.com:generateAccessToken",
		credential_source: { url: "https://example.com" },
	});

	it("extracts project number, SA email, and derives project id from the SA domain", () => {
		const r = parseWifConfig(validWif);
		expect(r.projectNumber).toBe("123456789");
		expect(r.serviceAccountEmail).toBe("my-sa@my-project.iam.gserviceaccount.com");
		expect(r.projectId).toBe("my-project");
		expect(r.parsed.type).toBe("external_account");
	});

	it("rejects invalid JSON", () => {
		expect(() => parseWifConfig("{not json")).toThrow(/Invalid JSON/);
	});

	it("rejects a non external_account credential type", () => {
		expect(() => parseWifConfig(JSON.stringify({ type: "service_account" }))).toThrow(
			/external_account/,
		);
	});

	it("rejects an audience that is not a workload identity pool", () => {
		expect(() =>
			parseWifConfig(
				JSON.stringify({ type: "external_account", audience: "//iam/projects/1" }),
			),
		).toThrow(/Workload Identity Pool/);
	});

	it("rejects when the impersonation url is missing", () => {
		expect(() =>
			parseWifConfig(
				JSON.stringify({
					type: "external_account",
					audience: "//x/workloadIdentityPools/projects/1/p",
				}),
			),
		).toThrow(/service_account_impersonation_url/);
	});
});

// --- initIdentity ---

describe("initIdentity", () => {
	it("reuses an existing pending row without minting anything (non-role cloud)", async () => {
		queue([{ id: "ci-gcp" }]);
		const r = await initIdentity(SCOPE, "gcp");
		expect(r).toEqual({ identityId: "ci-gcp" });
		expect(db._values).toHaveLength(0); // no insert
	});

	it("reuses an existing keyless AWS pending row without minting an external id", async () => {
		// AWS is keyless direct-OIDC now — no ExternalId is minted, backfilled, or returned.
		queue([{ id: "ci-aws", credentials: {} }]);
		const r = await initIdentity(SCOPE, "aws");
		expect(r).toEqual({ identityId: "ci-aws" });
		expect(db._sets).toHaveLength(0); // no backfill update
	});

	it("creates a fresh keyless pending row with empty credentials for AWS (no external id)", async () => {
		queue([], [{ id: "ci-new" }]); // no existing, then insert returning
		const r = await initIdentity(SCOPE, "aws");
		expect(r).toEqual({ identityId: "ci-new" });
		const inserted = db._values[0];
		expect(inserted).toMatchObject({
			user_id: "user-1",
			org_id: "org-1",
			scope: "org",
			provider: "aws",
			name: "AWS Connection (Pending)",
			is_verified: false,
		});
		expect(inserted.credentials).toEqual({});
	});

	it("creates a keyless Alibaba pending row with empty credentials (no external id)", async () => {
		queue([], [{ id: "ci-ali" }]);
		// Alibaba is parked (unlisted in the connectors catalog); the operator setting offers it here.
		const r = await withHiddenConnectors(["alibaba"], () => initIdentity(SCOPE, "alibaba"));
		expect(r).toEqual({ identityId: "ci-ali" });
		expect(db._values[0].credentials).toEqual({});
	});

	it("creates a token-cloud pending row with empty credentials and no external id", async () => {
		queue([], [{ id: "ci-do" }]);
		const r = await withHiddenClouds(["digitalocean"], () => initIdentity(SCOPE, "digitalocean"));
		expect(r).toEqual({ identityId: "ci-do" });
		expect(db._values[0].credentials).toEqual({});
	});
});

// --- a cloud this deployment does not offer ---

describe("a cloud this deployment does not offer", () => {
	const HIDDEN = ["digitalocean", "civo"] as const;
	const TOKEN = "t".repeat(24);
	const RAM_ROLE = "acs:ram::5123456789012345:role/MyRole";

	it.each(HIDDEN)("initIdentity refuses %s before any read, and writes nothing", async (cloud) => {
		// An existing pending row is queued: a refusal that came after the read would hand it back.
		queue([{ id: "ci-existing" }]);
		await expect(initIdentity(SCOPE, cloud)).rejects.toBeInstanceOf(CloudNotOfferedError);
		expect(db._results).toHaveLength(1);
		expect(db._values).toHaveLength(0);
	});

	it("names the cloud in the refusal and gives no reason", async () => {
		await expect(initIdentity(SCOPE, "digitalocean")).rejects.toThrow(
			/^DigitalOcean is not available in this release\.$/,
		);
	});

	it.each(["aws", "gcp", "azure", "hetzner"] as const)("initIdentity accepts %s", async (cloud) => {
		queue([{ id: "ci-offered" }]);
		await expect(initIdentity(SCOPE, cloud)).resolves.toEqual({ identityId: "ci-offered" });
	});

	it.each(HIDDEN)("initIdentity accepts %s once the operator setting names it", async (cloud) => {
		queue([], [{ id: "ci-new" }]);
		const r = await withHiddenClouds([cloud], () => initIdentity(SCOPE, cloud));
		expect(r).toEqual({ identityId: "ci-new" });
		expect(db._values[0]).toMatchObject({ provider: cloud });
	});

	it("re-enabling one cloud leaves the others refused", async () => {
		await withHiddenClouds(["civo"], async () => {
			await expect(initIdentity(SCOPE, "digitalocean")).rejects.toBeInstanceOf(CloudNotOfferedError);
		});
	});

	describe("a role-federated cloud's own form", () => {
		// Alibaba is offered since 2026-12-10 and no other cloud with a form of its own is hidden, so
		// it is marked hidden for this block (tests/support/hidden-provisionable-cloud.ts).
		hideCloudInCatalog("alibaba");

		it("saveAlibabaIdentity refuses before it validates or reads", async () => {
			await expect(saveAlibabaIdentity(SCOPE, "ci-al", RAM_ROLE)).rejects.toBeInstanceOf(
				CloudNotOfferedError,
			);
			// The refusal comes first, so a malformed value is not reported as a format problem.
			await expect(saveAlibabaIdentity(SCOPE, "ci-al", "acs:bad")).rejects.toBeInstanceOf(
				CloudNotOfferedError,
			);
			expect(db._sets).toHaveLength(0);
			expect(probeHealth).not.toHaveBeenCalled();
		});
	});

	it.each(["digitalocean", "civo"] as const)(
		"saveTokenCloudIdentity refuses %s and encrypts nothing",
		async (cloud) => {
			await expect(saveTokenCloudIdentity(SCOPE, "ci", cloud, TOKEN)).rejects.toBeInstanceOf(
				CloudNotOfferedError,
			);
			expect(encryptSecret).not.toHaveBeenCalled();
			expect(db._sets).toHaveLength(0);
		},
	);

	it("an offered cloud's form cannot complete a pending row on a cloud that is not offered", async () => {
		// The row the id addresses is a DigitalOcean one; the form submitted is the AWS one.
		queue([{ id: "ci-do", provider: "digitalocean", status: "pending", credentials: {} }]);
		await expect(
			saveAwsIdentity(SCOPE, "ci-do", "arn:aws:iam::123456789012:role/R"),
		).rejects.toBeInstanceOf(CloudNotOfferedError);
		expect(db._sets).toHaveLength(0);
		expect(probeHealth).not.toHaveBeenCalled();
	});

	it("the same holds for the GCP, Azure and Hetzner forms", async () => {
		const wif = JSON.stringify({
			type: "external_account",
			audience: "//iam.googleapis.com/projects/123456/locations/global/workloadIdentityPools/p/providers/x",
			service_account_impersonation_url:
				"https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/sa@my-proj.iam.gserviceaccount.com:generateAccessToken",
			credential_source: { url: "https://issuer.example/token" },
		});
		const hiddenRow = [{ id: "ci-h", provider: "civo", status: "pending", credentials: {} }];
		queue(hiddenRow);
		await expect(saveGcpIdentity(SCOPE, "ci-h", wif)).rejects.toBeInstanceOf(CloudNotOfferedError);
		queue(hiddenRow);
		await expect(
			saveAzureIdentity(
				SCOPE,
				"ci-h",
				"11111111-1111-4111-8111-111111111111",
				"22222222-2222-4222-8222-222222222222",
				"33333333-3333-4333-8333-333333333333",
			),
		).rejects.toBeInstanceOf(CloudNotOfferedError);
		queue(hiddenRow);
		await expect(saveTokenCloudIdentity(SCOPE, "ci-h", "hetzner", TOKEN)).rejects.toBeInstanceOf(
			CloudNotOfferedError,
		);
		expect(db._sets).toHaveLength(0);
	});

	it("an account on such a cloud can still be re-verified", async () => {
		queue([]); // status → testing
		queueVerify("digitalocean");
		const r = await reverifyConnection(SCOPE, "ci");
		expect(r).toMatchObject({ verified: true, status: "connected" });
	});

	it("an account on such a cloud can still be disconnected", async () => {
		queue(
			[{ provider: "digitalocean", credentials: {} }], // provider-assert select
			[{ org_id: "org-1" }], // reset update → returning
			[], // projects orphan update
		);
		await expect(disconnectIdentity(SCOPE, "ci-do", "digitalocean")).resolves.toEqual({ success: true });
		expect(purgeCloudInventory).toHaveBeenCalledWith("ci-do");
	});

	it("an account on such a cloud is still read", async () => {
		queue([{ id: "ci-do", provider: "digitalocean", is_verified: true, name: "A", credentials: {} }]);
		await expect(getStatus(SCOPE, "digitalocean")).resolves.toMatchObject({ connected: true });
	});
});

// --- toStatus via getStatus / listIdentities ---

describe("getStatus / toStatus mapping", () => {
	it("returns disconnected when no verified identity exists", async () => {
		queue([]);
		expect(await getStatus(SCOPE, "aws")).toEqual({ connected: false });
	});

	it("maps an AWS identity to the role-cloud shape", async () => {
		queue([
			{
				id: "ci-1",
				provider: "aws",
				name: "AWS Account (123456789012)",
				is_verified: true,
				credentials: {
					account_id: "123456789012",
					role_arn: "arn:aws:iam::123456789012:role/R",
					external_id: "ext-1",
				},
			},
		]);
		expect(await getStatus(SCOPE, "aws")).toEqual({
			connected: true,
			identityId: "ci-1",
			name: "AWS Account (123456789012)",
			accountId: "123456789012",
			roleArn: "arn:aws:iam::123456789012:role/R",
			externalId: "ext-1",
		});
	});

	it("maps an Azure identity to its GUID triple", async () => {
		queue([
			{
				id: "ci-az",
				provider: "azure",
				name: "Azure Subscription (aaaaaaaa...)",
				is_verified: true,
				credentials: { tenant_id: "t", client_id: "c", subscription_id: "s" },
			},
		]);
		expect(await getStatus(SCOPE, "azure")).toEqual({
			connected: true,
			identityId: "ci-az",
			name: "Azure Subscription (aaaaaaaa...)",
			tenantId: "t",
			clientId: "c",
			subscriptionId: "s",
		});
	});

	it("maps a token cloud, exposing only apiTokenSet/selfManaged (never the token)", async () => {
		queue([
			{
				id: "ci-hz",
				provider: "hetzner",
				name: "Hetzner Connection",
				is_verified: true,
				credentials: { token: "ENC::secret", self_managed: false },
			},
		]);
		const [status] = await listIdentities(SCOPE, "hetzner");
		expect(status).toEqual({
			connected: true,
			identityId: "ci-hz",
			name: "Hetzner Connection",
			apiTokenSet: true,
			selfManaged: false,
		});
		expect(JSON.stringify(status)).not.toContain("secret");
	});
});

// --- renameIdentity ---

describe("renameIdentity", () => {
	it("rejects an empty name before touching the db", async () => {
		await expect(renameIdentity(SCOPE, "ci-1", "   ")).rejects.toThrow(/empty/);
		expect(db._sets).toHaveLength(0);
	});

	it("trims, truncates to 120 chars, and persists", async () => {
		queue([]);
		await renameIdentity(SCOPE, "ci-1", `  ${"x".repeat(200)}  `);
		expect(db._sets[0].name).toBe("x".repeat(120));
	});
});

// --- saveAwsIdentity ---

describe("saveAwsIdentity", () => {
	it("persists the role/account, verifies server-side (no job), and returns the status", async () => {
		queue(
			[{ id: "ci-1", provider: "aws", status: "testing", credentials: { external_id: "ext-1" } }], // loadIdentity (save)
			[], // credential update
		);
		queueVerify("aws");
		const r = await saveAwsIdentity(
			SCOPE,
			"ci-1",
			"arn:aws:iam::123456789012:role/AlethiaRole",
		);
		expect(r).toEqual({
			identityId: "ci-1",
			verified: true,
			status: "connected",
			error: null,
			missingPermissions: [],
		});

		// credential update (sets[0]) then the health-result status update (sets[1])
		expect(db._sets[0]).toMatchObject({
			name: "AWS Account (123456789012)",
			is_verified: false,
			status: "testing",
			credentials: {
				external_id: "ext-1",
				role_arn: "arn:aws:iam::123456789012:role/AlethiaRole",
				account_id: "123456789012",
			},
		});
		expect(db._sets[1]).toMatchObject({
			is_verified: true,
			status: "connected",
			verified_account_id: "acc-123",
			missing_permissions: [],
		});
		// No job is created — verification is server-side.
		expect(db._values).toHaveLength(0);
		expect(probeHealth).toHaveBeenCalledTimes(1);
	});

	it("refuses a role whose trust also accepts a subject that is not this organization's", async () => {
		vi.mocked(checkTrustBinding).mockResolvedValue({ kind: "unbound" });
		queue(
			[{ id: "ci-1", provider: "aws", status: "testing", credentials: {} }], // loadIdentity (save)
			[], // credential update
		);
		queueVerify("aws");
		const r = await saveAwsIdentity(SCOPE, "ci-1", "arn:aws:iam::123456789012:role/AlethiaRole");
		expect(r).toMatchObject({
			verified: false,
			status: "disconnected",
			error: "trust not bound to this organization",
		});
		expect(db._sets[1]).toMatchObject({ is_verified: false, status: "disconnected" });
		expect(checkTrustBinding).toHaveBeenCalledTimes(1);
	});

	it("does not run the trust check when the organization's own sign-in already failed", async () => {
		vi.mocked(probeHealth).mockResolvedValue({
			status: "disconnected",
			accountId: null,
			error: "AssumeRole denied",
			missingPermissions: [],
		});
		queue(
			[{ id: "ci-1", provider: "aws", status: "testing", credentials: {} }],
			[],
			[{ id: "ci-1", provider: "aws", status: "testing", credentials: {} }],
			[],
		);
		await saveAwsIdentity(SCOPE, "ci-1", "arn:aws:iam::123456789012:role/R");
		expect(checkTrustBinding).not.toHaveBeenCalled();
	});

	it("returns disconnected (unverified) when the probe fails to authenticate", async () => {
		vi.mocked(probeHealth).mockResolvedValue({
			status: "disconnected",
			accountId: null,
			error: "AssumeRole denied",
			missingPermissions: [],
		});
		queue(
			[{ id: "ci-1", provider: "aws", status: "testing", credentials: {} }], // loadIdentity (save)
			[], // credential update
			[{ id: "ci-1", provider: "aws", status: "testing", credentials: {} }], // verify loadIdentity
			[], // status update
		);
		const r = await saveAwsIdentity(SCOPE, "ci-1", "arn:aws:iam::123456789012:role/R");
		expect(r).toMatchObject({ verified: false, status: "disconnected", error: "AssumeRole denied" });
		expect(db._values).toHaveLength(0);
		// The verify's outcome is handed to "Cloud account failing"; a never-verified row was not connected.
		expect(applyConnectionVerify).toHaveBeenCalledWith(
			expect.objectContaining({
				identityId: "ci-1",
				provider: "aws",
				status: "disconnected",
				wasConnected: false,
				error: "AssumeRole denied",
			}),
		);
		// The failure is now observable: a structured error log carrying the provider + real cloud error,
		// and a PostHog Error-tracking exception whose message includes both.
		expect(log.error).toHaveBeenCalledWith(
			"cloud connection verify failed",
			expect.objectContaining({ provider: "aws", status: "disconnected", last_error: "AssumeRole denied" }),
		);
		expect(captureServerException).toHaveBeenCalledWith(
			expect.objectContaining({ message: expect.stringContaining("AssumeRole denied") }),
			expect.objectContaining({ props: expect.objectContaining({ provider: "aws" }) }),
		);
	});

	it("persists a NUL-bearing probe error sanitized instead of failing the UPDATE", async () => {
		// Grid run 36611808450: V8's JSON.parse message quoted a brotli body, NUL included, and Postgres
		// refused the UPDATE ("invalid byte sequence for encoding UTF8: 0x00") — the CLI got a SQL error.
		const raw = `Unexpected token '\u001b', "\u001b\ufffd\u0004\u0000d~M\ufffdOw"... is not valid JSON`;
		vi.mocked(probeHealth).mockResolvedValue({
			status: "disconnected",
			accountId: null,
			error: raw,
			missingPermissions: [],
		});
		queue(
			[{ id: "ci-1", provider: "aws", status: "testing", credentials: {} }], // loadIdentity (save)
			[], // credential update
			[{ id: "ci-1", provider: "aws", status: "testing", credentials: {} }], // verify loadIdentity
			[], // status update
		);
		const r = await saveAwsIdentity(SCOPE, "ci-1", "arn:aws:iam::123456789012:role/R");
		const persisted = db._sets[1]?.last_error;
		expect(typeof persisted).toBe("string");
		expect(persisted).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/);
		expect(persisted).toContain("\\x00");
		// The user, the log and error tracking all see the same sanitized text.
		expect(r.error).toBe(persisted);
		expect(log.error).toHaveBeenCalledWith(
			"cloud connection verify failed",
			expect.objectContaining({ last_error: persisted }),
		);
	});

	it("throws on a malformed ARN before any db write", async () => {
		await expect(saveAwsIdentity(SCOPE, "ci-1", "bad")).rejects.toThrow(/Invalid format/);
		expect(db._sets).toHaveLength(0);
		expect(probeHealth).not.toHaveBeenCalled();
	});

	it("throws when the identity session is missing", async () => {
		queue([]); // loadIdentity → empty
		await expect(
			saveAwsIdentity(SCOPE, "ci-x", "arn:aws:iam::123456789012:role/R"),
		).rejects.toThrow(/not found/);
	});
});

// --- saveGcpIdentity ---

describe("saveGcpIdentity", () => {
	const validWif = JSON.stringify({
		type: "external_account",
		audience:
			"//iam.googleapis.com/projects/777/locations/global/workloadIdentityPools/p/providers/x",
		service_account_impersonation_url:
			"https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/sa@proj.iam.gserviceaccount.com:generateAccessToken",
		credential_source: { url: "u" },
	});

	it("derives the name/credentials from the WIF config and verifies server-side", async () => {
		queue([{ id: "ci-g", provider: "gcp", status: "testing", credentials: {} }], []);
		queueVerify("gcp");
		const r = await saveGcpIdentity(SCOPE, "ci-g", validWif);
		expect(r).toMatchObject({ identityId: "ci-g", verified: true, status: "connected" });
		expect(db._sets[0]).toMatchObject({
			name: "GCP Project (proj)",
			credentials: {
				project_id: "proj",
				project_number: "777",
				service_account_email: "sa@proj.iam.gserviceaccount.com",
			},
		});
		expect(db._values).toHaveLength(0);
	});
});

// --- saveAzureIdentity ---

describe("saveAzureIdentity", () => {
	// Three DISTINCT GUIDs — the tenant, the managed identity's application id and the subscription
	// name three different things. (This fixture used to reuse one GUID for all three, which is
	// precisely the mis-paste that reaches Entra as AADSTS700016 and is now rejected.)
	const TENANT = "12345678-1234-1234-1234-123456789abc";
	const CLIENT = "22222222-2222-4222-8222-222222222222";
	const SUB = "33333333-3333-4333-8333-333333333333";

	it("validates the three GUIDs, names from the subscription prefix, and verifies server-side", async () => {
		queue([{ id: "ci-az", provider: "azure", status: "testing", credentials: {} }], []);
		queueVerify("azure");
		const r = await saveAzureIdentity(SCOPE, "ci-az", TENANT, CLIENT, SUB);
		expect(r).toMatchObject({ identityId: "ci-az", verified: true, status: "connected" });
		expect(db._sets[0]).toMatchObject({
			name: "Azure Subscription (33333333...)",
			credentials: { tenant_id: TENANT, client_id: CLIENT, subscription_id: SUB },
		});
		expect(db._values).toHaveLength(0);
	});

	// The resource-group scope: the one group the role is assigned on is recorded, so the runner deploys
	// into it and the preflight checks that scope. The subscription scope stores none.
	it("records the resource group of a resource-group-scoped connection", async () => {
		queue([{ id: "ci-az", provider: "azure", status: "testing", credentials: {} }], []);
		queueVerify("azure");
		await saveAzureIdentity(SCOPE, "ci-az", TENANT, CLIENT, SUB, "  team-payments ");
		expect(db._sets[0]).toMatchObject({
			name: "Azure resource group team-payments (33333333...)",
			credentials: { tenant_id: TENANT, client_id: CLIENT, subscription_id: SUB, resource_group: "team-payments" },
		});
	});

	it("stores no resource group for the subscription scope", async () => {
		queue([{ id: "ci-az", provider: "azure", status: "testing", credentials: {} }], []);
		queueVerify("azure");
		await saveAzureIdentity(SCOPE, "ci-az", TENANT, CLIENT, SUB, "");
		expect(db._sets[0]).toMatchObject({ credentials: { resource_group: null } });
	});

	// It becomes a tfvar on the runner, so a malformed one must never be stored.
	it("rejects a malformed resource group before any db write", async () => {
		await expect(saveAzureIdentity(SCOPE, "ci-az", TENANT, CLIENT, SUB, "bad/group")).rejects.toThrow(
			/resource group name/,
		);
		await expect(saveAzureIdentity(SCOPE, "ci-az", TENANT, CLIENT, SUB, "ends-in-a-period.")).rejects.toThrow(
			/resource group name/,
		);
		expect(db._sets).toHaveLength(0);
	});

	it("rejects a bad tenant GUID before any db write", async () => {
		await expect(
			saveAzureIdentity(SCOPE, "ci-az", "nope", CLIENT, SUB),
		).rejects.toThrow(/Tenant ID/);
		expect(db._sets).toHaveLength(0);
	});

	it("rejects a bad subscription GUID", async () => {
		await expect(
			saveAzureIdentity(SCOPE, "ci-az", TENANT, CLIENT, "nope"),
		).rejects.toThrow(/Subscription ID/);
	});

	// The reported bug: the connect form's paste parser swapped client ↔ subscription, so the
	// subscription GUID was stored as the application id and Entra answered AADSTS700016. The CLI
	// reaches this action directly, so the check has to live here too — not only in the form.
	it("rejects a Subscription ID pasted into Client ID, before any db write", async () => {
		await expect(
			saveAzureIdentity(SCOPE, "ci-az", TENANT, SUB, SUB),
		).rejects.toThrow(/Subscription ID/);
		expect(db._sets).toHaveLength(0);
	});

	it("rejects a Tenant ID pasted into Client ID, before any db write", async () => {
		await expect(
			saveAzureIdentity(SCOPE, "ci-az", TENANT, TENANT, SUB),
		).rejects.toThrow(/Tenant ID/);
		expect(db._sets).toHaveLength(0);
	});
});

// --- a cloud the connectors catalog does not list (Alibaba, parked 2026-12-26) ---

describe("a cloud the connectors catalog does not list", () => {
	it("initIdentity refuses a new Alibaba account for an organization with none, and writes nothing", async () => {
		queue([]); // the organization's Alibaba identities: none
		await expect(initIdentity(SCOPE, "alibaba")).rejects.toThrow(
			/^Alibaba Cloud is not available in this release\.$/,
		);
		expect(isTestOrganization).toHaveBeenCalledWith("org-1");
		expect(db._values).toHaveLength(0);
	});

	it("a pending placeholder is not an account: it does not open the door", async () => {
		queue([{ provider: "alibaba", credentials: {} }]);
		await expect(initIdentity(SCOPE, "alibaba")).rejects.toBeInstanceOf(CloudNotOfferedError);
	});

	it("initIdentity accepts a further account for an organization that already has one", async () => {
		queue([{ provider: "alibaba", credentials: { role_arn: "acs:ram::1:role/x" } }], [], [{ id: "ci-new" }]);
		await expect(initIdentity(SCOPE, "alibaba")).resolves.toEqual({ identityId: "ci-new" });
		expect(isTestOrganization).not.toHaveBeenCalled();
	});

	it("initIdentity accepts it for a test organization", async () => {
		vi.mocked(isTestOrganization).mockResolvedValueOnce(true);
		queue([], [], [{ id: "ci-new" }]);
		await expect(initIdentity(SCOPE, "alibaba")).resolves.toEqual({ identityId: "ci-new" });
	});

	it("a listed cloud asks neither question", async () => {
		queue([], [{ id: "ci-new" }]);
		await expect(initIdentity(SCOPE, "aws")).resolves.toEqual({ identityId: "ci-new" });
		expect(isTestOrganization).not.toHaveBeenCalled();
	});

	it("saveAlibabaIdentity refuses to complete a pending row for an organization it is not offered to", async () => {
		queue([{ id: "ci-al", provider: "alibaba", status: "pending", credentials: {} }], []);
		await expect(saveAlibabaIdentity(SCOPE, "ci-al", "acs:ram::5123456789012345:role/MyRole")).rejects.toBeInstanceOf(
			CloudNotOfferedError,
		);
		expect(db._sets).toHaveLength(0);
	});
});

// --- saveAlibabaIdentity ---

describe("saveAlibabaIdentity", () => {
	it("parses the RAM role ARN, persists account id, and verifies server-side (STS)", async () => {
		queue([{ id: "ci-al", provider: "alibaba", status: "testing", credentials: {} }], []);
		queueVerify("alibaba");
		const r = await withHiddenConnectors(["alibaba"], () =>
			saveAlibabaIdentity(SCOPE, "ci-al", "acs:ram::5123456789012345:role/MyRole"),
		);
		expect(r).toMatchObject({ identityId: "ci-al", verified: true, status: "connected" });
		expect(db._sets[0]).toMatchObject({
			name: "Alibaba Cloud (5123456789012345)",
			credentials: {
				role_arn: "acs:ram::5123456789012345:role/MyRole",
				account_id: "5123456789012345",
			},
		});
		expect(db._values).toHaveLength(0);
	});

	it("throws on a malformed RAM ARN", async () => {
		await expect(saveAlibabaIdentity(SCOPE, "ci-al", "acs:bad")).rejects.toThrow(/Invalid format/);
	});
});

// --- token clouds ---

describe("saveTokenCloudIdentity", () => {
	it("encrypts the token, stores it under credentials.token, and verifies server-side", async () => {
		queue([{ id: "ci-do", provider: "digitalocean", status: "testing", credentials: {} }], []);
		queueVerify("digitalocean");
		const r = await withHiddenClouds(["digitalocean"], () =>
			saveTokenCloudIdentity(SCOPE, "ci-do", "digitalocean", "  dop_v1_supersecrettoken  "),
		);
		expect(r).toMatchObject({ identityId: "ci-do", verified: true, status: "connected" });
		expect(encryptSecret).toHaveBeenCalledWith({ api_token: "dop_v1_supersecrettoken" });
		expect(db._sets[0]).toMatchObject({
			name: "DigitalOcean Connection",
			credentials: { token: 'ENC::{"api_token":"dop_v1_supersecrettoken"}' },
		});
		// No job is created — the token never leaves the console for a runner.
		expect(db._values).toHaveLength(0);
	});

	it("rejects a non token-authenticated cloud", async () => {
		await expect(
			saveTokenCloudIdentity(SCOPE, "ci", "aws", "x".repeat(20)),
		).rejects.toThrow(/not a token-authenticated cloud/);
		expect(encryptSecret).not.toHaveBeenCalled();
	});

	it("rejects a too-short token", async () => {
		await expect(
			saveTokenCloudIdentity(SCOPE, "ci", "hetzner", "short"),
		).rejects.toThrow(/Invalid API token/);
	});
});

// --- reverifyConnection ---

describe("reverifyConnection", () => {
	it("flips to testing, re-probes health, and returns the fresh status (no job)", async () => {
		queue([]); // status→testing update
		queueVerify("aws");
		const r = await reverifyConnection(SCOPE, "ci-1");
		expect(r).toMatchObject({ identityId: "ci-1", verified: true, status: "connected" });
		expect(db._sets[0]).toMatchObject({ status: "testing", last_error: null });
		expect(db._values).toHaveLength(0);
		expect(probeHealth).toHaveBeenCalledTimes(1);
	});

	it("moves the last-passed time when the verify passes", async () => {
		queue([]);
		queueVerify("aws");
		await reverifyConnection(SCOPE, "ci-1");
		const verify = db._sets.find((v) => v.status === "connected");
		expect(verify?.last_passed_at).toBeInstanceOf(Date);
	});

	it.each([
		["degraded", ["iam:PassRole"]],
		["disconnected", []],
	] as const)("leaves the last-passed time alone when the verify comes back %s", async (status, missing) => {
		vi.mocked(probeHealth).mockResolvedValue({
			status,
			accountId: status === "degraded" ? "123456789012" : null,
			error: "AccessDenied",
			missingPermissions: [...missing],
		});
		queue([]);
		queue([{ id: "ci", provider: "aws", status: "testing", credentials: {} }], [], [{ id: "ci", provider: "aws", status, credentials: {} }]);
		await reverifyConnection(SCOPE, "ci-1");
		expect(db._sets.some((v) => v.status === status)).toBe(true);
		for (const v of db._sets) expect(v).not.toHaveProperty("last_passed_at");
	});
});

// --- disconnectIdentity ---

describe("disconnectIdentity", () => {
	it("clears all credentials for keyless AWS, orphans projects, and emits a revoked alert", async () => {
		queue(
			[{ provider: "aws" }], // provider-assert select (provider only)
			[{ org_id: "org-1" }], // reset update returning
			[], // projects update
		);
		const r = await disconnectIdentity(SCOPE, "ci-1", "aws");
		expect(r).toEqual({ success: true });
		// AWS is keyless — the reset (sets[0]) clears ALL credentials (no ExternalId to preserve).
		expect(db._sets[0]).toMatchObject({
			name: "AWS Connection (Pending)",
			status: "pending",
			is_verified: false,
			credentials: {},
		});
		expect(db._sets[0].credentials).not.toHaveProperty("role_arn");
		// A disconnected account starts over: neither its last check nor its last pass carries across.
		expect(db._sets[0]).toMatchObject({ last_tested_at: null, last_passed_at: null });
		// projects reset (sets[1]) orphans the FK
		expect(db._sets[1]).toEqual({ cloud_identity_id: null });
		expect(emitAlertEventSafe).toHaveBeenCalledWith(
			"org-1",
			"system.identity.revoked",
			expect.objectContaining({ actor_id: "user-1", resource_id: "ci-1" }),
		);
	});

	it("purges the inventory and all three capability catalogs for the disconnected identity", async () => {
		queue(
			[{ provider: "aws" }], // provider-assert select
			[{ org_id: "org-1" }], // reset update returning
			[], // projects update
		);
		await disconnectIdentity(SCOPE, "ci-9", "aws");
		// The row is UPDATEd back to pending, never DELETEd, so no FK cascade clears these — each purge
		// must be called explicitly, once, with this identity's id.
		for (const purge of [
			purgeCloudInventory,
			purgeCloudCapabilities,
			purgeCloudServiceCapabilities,
			purgeCloudQuotaCapabilities,
		]) {
			expect(purge).toHaveBeenCalledTimes(1);
			expect(purge).toHaveBeenCalledWith("ci-9");
		}
	});

	it("resets a non-role cloud to empty credentials (no external id preserved)", async () => {
		queue(
			[{ provider: "digitalocean", credentials: {} }], // provider-assert select (always)
			[{ org_id: "org-1" }], // reset update
			[], // projects update
		);
		await disconnectIdentity(SCOPE, "ci-2", "digitalocean");
		expect(db._sets[0].credentials).toEqual({});
		expect(db._sets[0]).toMatchObject({ name: "DigitalOcean Connection (Pending)" });
	});

	it("scopes the projects unlink to the caller's org, not just the identity id", async () => {
		queue(
			[{ provider: "aws" }], // provider-assert select
			[{ org_id: "org-1" }], // reset update returning
			[], // projects update
		);
		await disconnectIdentity(SCOPE, "ci-1", "aws");
		const projectWrites = db._updates.filter((u) => u.table === projects);
		expect(projectWrites).toHaveLength(1);
		const where = projectWrites[0].where;
		if (!where) throw new Error("the projects update has no WHERE clause");
		// Rendered as Postgres receives it: the predicate must bind BOTH the identity id and the org id.
		const q = new PgDialect().sqlToQuery(where);
		expect(q.sql).toMatch(/"projects"\."cloud_identity_id" = \$\d/);
		expect(q.sql).toMatch(/"projects"\."org_id" = \$\d/);
		expect(q.params).toEqual(expect.arrayContaining(["ci-1", "org-1"]));
	});

	it("refuses a foreign-org or unknown id: no project write, no purge, no alert", async () => {
		queue(
			[], // provider-assert select: the id is not in the caller's org
			[], // reset update returning: the org-scoped UPDATE matched no row
			[], // projects update (must never be reached)
		);
		await expect(disconnectIdentity(SCOPE, "ci-foreign", "aws")).rejects.toThrow(
			/cloud identity not found/i,
		);
		// Only the org-scoped reset was attempted; projects were never touched.
		expect(db._updates.filter((u) => u.table === projects)).toHaveLength(0);
		expect(db._sets).toHaveLength(1);
		for (const purge of [
			purgeCloudInventory,
			purgeCloudCapabilities,
			purgeCloudServiceCapabilities,
			purgeCloudQuotaCapabilities,
		]) {
			expect(purge).not.toHaveBeenCalled();
		}
		expect(emitAlertEventSafe).not.toHaveBeenCalled();
	});

	it("asks the blocker list for this org and this account before anything is written (#6927)", async () => {
		queue(
			[{ provider: "aws" }], // provider-assert select
			[{ org_id: "org-1" }], // reset update returning
			[], // projects update
		);
		await disconnectIdentity(SCOPE, "ci-1", "aws");
		expect(assertNothingBlocks).toHaveBeenCalledWith(db, {
			kind: "cloud_account",
			orgId: SCOPE.orgId,
			cloudIdentityId: "ci-1",
		});
	});

	it("refuses while an environment or a deployed runner still lives in the account: nothing is reset or unbound", async () => {
		queue([{ provider: "aws" }]); // provider-assert select
		vi.mocked(assertNothingBlocks).mockRejectedValueOnce(
			new DeleteBlockedError("cloud_account", [
				{
					kind: "environment",
					ref: "shop/prod",
					projectId: "p1",
					projectName: "shop",
					projectSlug: "shop",
					environmentId: "e1",
					environmentName: "prod",
					status: "ACTIVE",
					resources: 47,
					cloudIdentityId: "ci-1",
					resolve: ["destroy", "release"],
				},
			]),
		);
		await expect(disconnectIdentity(SCOPE, "ci-1", "aws")).rejects.toMatchObject({ code: "delete_blocked" });
		expect(db._sets).toHaveLength(0);
		expect(purgeCloudInventory).not.toHaveBeenCalled();
		expect(emitAlertEventSafe).not.toHaveBeenCalled();
	});

	it("throws on a provider mismatch instead of relabeling the wrong row", async () => {
		queue([{ provider: "gcp", credentials: {} }]); // the row is actually gcp
		await expect(disconnectIdentity(SCOPE, "ci-3", "aws")).rejects.toThrow(/provider mismatch/i);
		// No reset was written, and nothing was purged.
		expect(db._sets.length).toBe(0);
		expect(purgeCloudServiceCapabilities).not.toHaveBeenCalled();
		expect(purgeCloudQuotaCapabilities).not.toHaveBeenCalled();
	});
});
