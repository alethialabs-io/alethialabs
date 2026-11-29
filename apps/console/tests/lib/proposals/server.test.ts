// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// GIT-A1 (#6872), the proposal server. The acceptance claims, each its own test:
//   · a second read of a proposal makes no model call — across TWO module instances, which is what a
//     restart or a second replica is (the in-process Map this replaced passed a same-module test);
//   · a Hetzner account yields a Hetzner changeset (the old narrowing turned it into AWS);
//   · two scan jobs merge into ONE changeset;
//   · evidence citing a path absent from the digest is `verified: false`.
// Plus the contract's refusals for placing and deciding.
//
// Mocked boundary: the guard, the jobs visibility rule (a marker), the RLS transaction (a
// pass-through), the repository (an in-memory table the test owns), the model, the meter, the
// verified accounts and the live price table.

import { SQL, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ScanJobRow } from "@/lib/proposals/repository";
import type { InferredStack } from "@/lib/scanner/schema";
import type { RepoDigest } from "@/types/jsonb.types";
import { type FakeProposalDb, resetProposalDb } from "./fake-repository";

const db = vi.hoisted((): { value: FakeProposalDb } => ({ value: { jobs: [], proposals: [], loads: [], locks: [] } }));
const who = vi.hoisted(() => ({ userId: "00000000-0000-4000-8000-0000000000a1", orgId: "00000000-0000-4000-8000-0000000000b1" }));
// Hoisted so that every module instance `freshServer` loads shares the same spies: a factory that
// built its own `vi.fn()` would hand the second instance a spy this file never reads.
const spies = vi.hoisted(() => ({
	inferStack: vi.fn(),
	recordAiUsage: vi.fn(async () => undefined),
	identities: vi.fn(async (): Promise<{ id: string; provider: string; name: string; displayId: string }[]> => []),
}));

vi.mock("@/lib/authz/guard", () => ({
	authorize: async () => who,
	authorizeRead: async () => who,
	currentActor: async () => who,
}));
vi.mock("@/lib/jobs/visibility", () => ({ jobVisibleTo: async () => sql.raw("job_visible_to_reader") }));
vi.mock("@/lib/db", () => ({ withActorScope: (_actor: unknown, fn: (tx: unknown) => unknown) => fn({}) }));
vi.mock("@/lib/proposals/repository", async () => {
	const { createFakeRepository: make } = await import("./fake-repository");
	return make(db.value);
});
vi.mock("@/lib/scanner/infer", () => ({ inferStack: spies.inferStack }));
vi.mock("@/lib/billing/ai-quota", () => ({ recordAiUsage: spies.recordAiUsage, meteringFailed: () => () => undefined }));
vi.mock("@/app/server/actions/aws/identities", () => ({ getVerifiedCloudIdentities: spies.identities }));
vi.mock("@/lib/pricing/region-prices", () => ({ getRegionPrices: async () => Promise.reject(new Error("offline")) }));

const inferStack = spies.inferStack;
const recordAiUsage = spies.recordAiUsage;
const getVerifiedCloudIdentities = spies.identities;

/** Imports a FRESH copy of the proposal server, as a second process would load it. */
async function freshServer() {
	vi.resetModules();
	return import("@/lib/proposals/server");
}

const API = "https://github.com/acme/api";
const WEB = "https://github.com/acme/web";
const JOB_API = "00000000-0000-4000-8000-000000000001";
const JOB_WEB = "00000000-0000-4000-8000-000000000002";

const DIGESTS: Record<string, RepoDigest> = {
	[API]: {
		repo_url: API,
		scanned_at: "2026-11-29T00:00:00Z",
		file_count: 3,
		manifests: [{ path: "package.json", content: '{\n  "dependencies": {\n    "pg": "^8.11.0"\n  }\n}' }],
		dockerfiles: [{ path: "Dockerfile", content: "# syntax=docker/dockerfile:1\nFROM node:22-alpine\nEXPOSE 3000" }],
		services: [{ path: "", name: "api", hasDockerfile: true, port: 3000 }],
	},
	[WEB]: {
		repo_url: WEB,
		scanned_at: "2026-11-29T00:00:00Z",
		file_count: 2,
		compose: [{ path: "docker-compose.yml", content: "services:\n  cache:\n    image: redis:7\n" }],
		services: [],
	},
};

const STACKS: Record<string, InferredStack> = {
	[API]: {
		runtime: "node",
		summary: "An API with a database.",
		scale: "small",
		container: { dockerfile: true, port: 3000 },
		needs: [
			{
				kind: "database",
				engine: "postgresql",
				name: "main",
				confidence: 0.9,
				rationale: "pg",
				evidence: [
					{ path: "package.json", signal: '"pg": "^8.11.0"' },
					{ path: "config/database.yml", signal: "adapter: postgresql" },
				],
			},
		],
	},
	[WEB]: {
		runtime: "node",
		summary: "A web app with a cache.",
		scale: "small",
		container: { dockerfile: false },
		needs: [
			{
				kind: "cache",
				engine: "redis",
				name: "sessions",
				confidence: 0.7,
				rationale: "redis",
				evidence: [{ path: "docker-compose.yml", signal: "image: redis:7" }],
			},
		],
	},
};

/** A scan job row: finished with its digest, or still `status` without one. */
function job(id: string, repoUrl: string, status: ScanJobRow["status"] = "SUCCESS", withDigest = true): ScanJobRow {
	const digest = DIGESTS[repoUrl];
	return {
		id,
		status,
		config_snapshot: { repo_url: repoUrl },
		execution_metadata: withDigest && digest ? { repo_digest: digest } : {},
	};
}

/** One fixed account id per cloud. */
const ACCOUNT_IDS: Record<string, string> = {
	aws: "00000000-0000-4000-8000-00000000c001",
	gcp: "00000000-0000-4000-8000-00000000c002",
	hetzner: "00000000-0000-4000-8000-00000000c003",
	civo: "00000000-0000-4000-8000-00000000c004",
};

/** A verified cloud account on `provider`. */
const account = (provider: string) => ({
	id: ACCOUNT_IDS[provider] ?? "00000000-0000-4000-8000-00000000c0ff",
	provider,
	name: provider,
	displayId: provider,
});

beforeEach(() => {
	resetProposalDb(db.value);
	inferStack.mockReset();
	inferStack.mockImplementation(async (digest: RepoDigest) => ({
		stack: STACKS[digest.repo_url] ?? STACKS[API],
		model: "test-model",
		inputTokens: 10,
		outputTokens: 5,
		cachedInputTokens: 0,
	}));
	recordAiUsage.mockClear();
	getVerifiedCloudIdentities.mockResolvedValue([]);
});

describe("one inference per scan, for every process", () => {
	it("a second module instance answers from the stored proposal: one model call, metered once", async () => {
		db.value.jobs = [job(JOB_API, API)];
		const first = await (await freshServer()).proposeFromScans([JOB_API]);
		const second = await (await freshServer()).proposeFromScans([JOB_API]);
		expect(first?.state).toBe("ready");
		expect(second).toEqual(first);
		expect(inferStack).toHaveBeenCalledTimes(1);
		expect(recordAiUsage).toHaveBeenCalledTimes(1);
		expect(db.value.proposals).toHaveLength(1);
	});

	it("records the tokens the inference cost on the proposal", async () => {
		db.value.jobs = [job(JOB_API, API)];
		await (await freshServer()).proposeFromScans([JOB_API]);
		expect(db.value.proposals[0]).toMatchObject({ model: "test-model", input_tokens: 10, output_tokens: 5 });
	});

	it("waits for a scan without a digest, without inferring", async () => {
		db.value.jobs = [job(JOB_API, API, "PROCESSING", false)];
		const view = await (await freshServer()).proposeFromScans([JOB_API]);
		expect(view).toMatchObject({ state: "scanning", pending_scans: 1 });
		expect(inferStack).not.toHaveBeenCalled();
	});

	it("fails, never an empty proposal, when a scan ended without a digest", async () => {
		db.value.jobs = [job(JOB_API, API), job(JOB_WEB, WEB, "FAILED", false)];
		const view = await (await freshServer()).proposeFromScans([JOB_API, JOB_WEB]);
		expect(view?.state).toBe("failed");
		expect(inferStack).not.toHaveBeenCalled();
	});

	it("is null for a job the reader cannot see, read through the jobs visibility rule", async () => {
		const view = await (await freshServer()).proposeFromScans([JOB_API]);
		expect(view).toBeNull();
		expect(db.value.loads[0]?.visible).toBeInstanceOf(SQL);
		expect(db.value.proposals).toHaveLength(0);
	});
});

describe("placement", () => {
	it("a Hetzner account yields a Hetzner changeset", async () => {
		getVerifiedCloudIdentities.mockResolvedValue([account("hetzner")]);
		db.value.jobs = [job(JOB_API, API)];
		const view = await (await freshServer()).proposeFromScans([JOB_API]);
		if (view?.state !== "ready") throw new Error(`expected ready, got ${view?.state}`);
		expect(view.changeset.placement).toMatchObject({ provider: "hetzner" });
		const cluster = view.changeset.changes.find((c) => c.key === "cluster");
		expect(cluster?.cost).toMatchObject({ currency: "USD", basis: "fallback" });
	});

	it("with no usable account the changes are listed, unplaced and uncosted", async () => {
		getVerifiedCloudIdentities.mockResolvedValue([account("civo")]);
		db.value.jobs = [job(JOB_API, API)];
		const view = await (await freshServer()).proposeFromScans([JOB_API]);
		if (view?.state !== "ready") throw new Error("expected ready");
		expect(view.changeset.placement).toBeNull();
		expect(view.changeset.changes.length).toBeGreaterThan(0);
		expect(view.changeset.changes.every((c) => c.cost === null)).toBe(true);
	});
});

describe("merge and evidence", () => {
	it("two scan jobs merge into one changeset on one proposal", async () => {
		getVerifiedCloudIdentities.mockResolvedValue([account("aws")]);
		db.value.jobs = [job(JOB_API, API), job(JOB_WEB, WEB)];
		const view = await (await freshServer()).proposeFromScans([JOB_WEB, JOB_API]);
		if (view?.state !== "ready") throw new Error("expected ready");
		const keys = view.changeset.changes.map((c) => c.key);
		expect(keys).toEqual(expect.arrayContaining(["database:main", "cache:sessions", "service:api"]));
		expect(view.changeset.changes.filter((c) => c.component_type === "source_repo")).toHaveLength(2);
		expect(inferStack).toHaveBeenCalledTimes(2);
		expect(db.value.proposals).toHaveLength(1);
	});

	it("checks each cited file against the digest and finds the line itself", async () => {
		db.value.jobs = [job(JOB_API, API)];
		const view = await (await freshServer()).proposeFromScans([JOB_API]);
		if (view?.state !== "ready") throw new Error("expected ready");
		const database = view.changeset.changes.find((c) => c.key === "database:main");
		expect(database?.why).toEqual([
			{ repo_url: API, path: "package.json", line: 3, signal: '"pg": "^8.11.0"', verified: true },
			{ repo_url: API, path: "config/database.yml", signal: "adapter: postgresql", verified: false },
		]);
		expect(database?.confidence).toBe(0.9);
		const service = view.changeset.changes.find((c) => c.key === "service:api");
		expect(service?.why).toEqual([
			{ repo_url: API, path: "Dockerfile", line: 2, signal: "FROM node:22-alpine", verified: true },
		]);
	});
});

describe("placing and deciding", () => {
	/** A ready proposal on an AWS account, and the server that made it. */
	async function ready() {
		getVerifiedCloudIdentities.mockResolvedValue([account("aws"), account("gcp")]);
		db.value.jobs = [job(JOB_API, API)];
		const server = await freshServer();
		const view = await server.proposeFromScans([JOB_API]);
		if (view?.state !== "ready") throw new Error("expected ready");
		return { server, changeset: view.changeset };
	}

	it("records a decision at the next revision, and refuses a stale one", async () => {
		const { server, changeset } = await ready();
		const at = { proposal_id: changeset.proposal_id, revision: changeset.revision, key: "database:main" };
		const decided = await server.decideProposalChange({ ...at, decision: "accepted" });
		if (!decided.ok) throw new Error(decided.reason);
		expect(decided.changeset.revision).toBe(changeset.revision + 1);
		expect(decided.changeset.changes.find((c) => c.key === "database:main")?.decision).toBe("accepted");
		expect(await server.decideProposalChange({ ...at, decision: "rejected" })).toEqual({ ok: false, reason: "stale_revision" });
	});

	it("refuses an unknown change, and an edit that is not a valid configuration or renames it", async () => {
		const { server, changeset } = await ready();
		const at = { proposal_id: changeset.proposal_id, revision: changeset.revision };
		expect(await server.decideProposalChange({ ...at, key: "database:other", decision: "accepted" })).toEqual({
			ok: false,
			reason: "unknown_change",
		});
		const proposed = changeset.changes.find((c) => c.key === "database:main");
		if (!proposed) throw new Error("no database change");
		expect(
			await server.decideProposalChange({ ...at, key: "database:main", decision: "edited", payload: { ...proposed.payload, name: "renamed" } }),
		).toEqual({ ok: false, reason: "invalid_payload" });
		expect(
			await server.decideProposalChange({ ...at, key: "database:main", decision: "edited", payload: { ...proposed.payload, min_capacity: "lots" } }),
		).toEqual({ ok: false, reason: "invalid_payload" });
	});

	it("re-places on another account without a model call, carrying decisions over", async () => {
		const { server, changeset } = await ready();
		const decided = await server.decideProposalChange({
			proposal_id: changeset.proposal_id,
			revision: changeset.revision,
			key: "database:main",
			decision: "rejected",
		});
		if (!decided.ok) throw new Error(decided.reason);
		const gcp = account("gcp");
		const placed = await server.placeProposal({
			proposal_id: changeset.proposal_id,
			revision: decided.changeset.revision,
			identity_id: gcp.id,
			region: "europe-west3",
		});
		if (!placed.ok) throw new Error(placed.reason);
		expect(placed.changeset.placement).toEqual({ identity_id: gcp.id, provider: "gcp", region: "europe-west3" });
		expect(placed.changeset.changes.find((c) => c.key === "database:main")?.decision).toBe("rejected");
		expect(inferStack).toHaveBeenCalledTimes(1);
	});

	it("refuses a cloud account that is not one of the reader's usable accounts", async () => {
		const { server, changeset } = await ready();
		const placed = await server.placeProposal({
			proposal_id: changeset.proposal_id,
			revision: changeset.revision,
			identity_id: "00000000-0000-4000-8000-00000000dddd",
			region: "eu-central-1",
		});
		expect(placed).toEqual({ ok: false, reason: "unusable_identity" });
	});

	it("does not show an unattached proposal to anyone but its author", async () => {
		const { server, changeset } = await ready();
		expect((await server.readProposal(changeset.proposal_id))?.state).toBe("ready");
		const author = db.value.proposals[0];
		if (!author) throw new Error("no proposal");
		db.value.proposals[0] = { ...author, created_by: "00000000-0000-4000-8000-0000000000a2" };
		expect(await server.readProposal(changeset.proposal_id)).toBeNull();
	});
});
