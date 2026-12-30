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
	authorizeRead: vi.fn(async (_action: string, _resource: { type: string; id?: string }) => who),
	covers: vi.fn(async (_actor: unknown, _fullName: string) => false),
}));

vi.mock("@/lib/authz/guard", () => ({
	authorize: async () => who,
	authorizeRead: spies.authorizeRead,
	currentActor: async () => who,
}));
vi.mock("@/lib/git/github-app/connector-state", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/git/github-app/connector-state")>()),
	activeInstallationCovers: spies.covers,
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
	spies.authorizeRead.mockReset();
	spies.authorizeRead.mockImplementation(async () => who);
	spies.covers.mockReset();
	spies.covers.mockResolvedValue(false);
	db.value.startedByOthers = [];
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

describe("a scan someone else started (lib/proposals/scan-access.ts)", () => {
	it("is usable when the organization's GitHub App reads its repository", async () => {
		db.value.jobs = [job(JOB_API, API)];
		db.value.startedByOthers = [{ id: JOB_API, repoUrl: API }];
		spies.covers.mockResolvedValueOnce(true);
		const view = await (await freshServer()).proposeFromScans([JOB_API]);
		expect(view?.state).toBe("ready");
		expect(spies.covers).toHaveBeenCalledWith(who, "acme/api");
	});

	it("is not there, and nothing is inferred, when the App does not read it", async () => {
		db.value.jobs = [job(JOB_API, API)];
		db.value.startedByOthers = [{ id: JOB_API, repoUrl: API }];
		spies.covers.mockResolvedValueOnce(false);
		expect(await (await freshServer()).proposeFromScans([JOB_API])).toBeNull();
		expect(inferStack).not.toHaveBeenCalled();
		expect(db.value.proposals).toHaveLength(0);
	});

	it("is the starter's alone for a repository the App cannot speak for", async () => {
		db.value.jobs = [job(JOB_API, API)];
		db.value.startedByOthers = [{ id: JOB_API, repoUrl: "https://gitlab.com/acme/api" }];
		expect(await (await freshServer()).proposeFromScans([JOB_API])).toBeNull();
		expect(spies.covers).not.toHaveBeenCalled();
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
			key: "database:other",
		});
		const proposed = changeset.changes.find((c) => c.key === "database:main");
		if (!proposed) throw new Error("no database change");
		expect(
			await server.decideProposalChange({ ...at, key: "database:main", decision: "edited", payload: { ...proposed.payload, name: "renamed" } }),
		).toEqual({ ok: false, reason: "invalid_payload", key: "database:main" });
		expect(
			await server.decideProposalChange({ ...at, key: "database:main", decision: "edited", payload: { ...proposed.payload, min_capacity: "lots" } }),
		).toEqual({ ok: false, reason: "invalid_payload", key: "database:main" });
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

// GIT-A3 (#6874): the board's decision path. "Accept all" and the Discard that takes it back are ONE
// write at ONE revision, all or nothing; a proposal can be set aside; and once a proposal is attached
// to a project, deciding needs the project's edit permission, not only its view.
describe("deciding in a batch, setting aside, and who may write", () => {
	const OTHER_USER = "00000000-0000-4000-8000-0000000000a2";
	const PROJECT = "00000000-0000-4000-8000-00000000e001";

	/** A ready proposal on an AWS account, and the server that made it. */
	async function ready() {
		getVerifiedCloudIdentities.mockResolvedValue([account("aws")]);
		db.value.jobs = [job(JOB_API, API), job(JOB_WEB, WEB)];
		const server = await freshServer();
		const view = await server.proposeFromScans([JOB_API, JOB_WEB]);
		if (view?.state !== "ready") throw new Error("expected ready");
		return { server, changeset: view.changeset };
	}

	/** Attaches the stored proposal to {@link PROJECT}, made by someone else, as the create flow does. */
	function attach() {
		const row = db.value.proposals[0];
		if (!row) throw new Error("no proposal");
		db.value.proposals[0] = { ...row, project_id: PROJECT, created_by: OTHER_USER };
	}

	it("keys every change uniquely, so a decision lands on one change: two repositories are two keys", async () => {
		const { changeset } = await ready();
		const keys = changeset.changes.map((c) => c.key);
		expect(new Set(keys).size).toBe(keys.length);
		expect(keys).toEqual(expect.arrayContaining([`source_repo:${API}`, `source_repo:${WEB}`]));
	});

	it("accepts every change at one revision, and takes them all back the same way", async () => {
		const { server, changeset } = await ready();
		const keys = changeset.changes.map((c) => c.key);
		expect(keys.length).toBeGreaterThan(1);
		const all = await server.decideProposalChanges({
			proposal_id: changeset.proposal_id,
			revision: changeset.revision,
			decisions: keys.map((key) => ({ key, decision: "accepted" as const })),
		});
		if (!all.ok) throw new Error(all.reason);
		expect(all.changeset.revision).toBe(changeset.revision + 1);
		expect(all.changeset.changes.every((c) => c.decision === "accepted")).toBe(true);
		const back = await server.decideProposalChanges({
			proposal_id: changeset.proposal_id,
			revision: all.changeset.revision,
			decisions: keys.map((key) => ({ key, decision: "pending" as const })),
		});
		if (!back.ok) throw new Error(back.reason);
		expect(back.changeset.revision).toBe(changeset.revision + 2);
		expect(back.changeset.changes.every((c) => c.decision === "pending")).toBe(true);
	});

	it("records none of a batch when one decision is refused, and names that change", async () => {
		const { server, changeset } = await ready();
		const [first] = changeset.changes;
		if (!first) throw new Error("no change");
		const refused = await server.decideProposalChanges({
			proposal_id: changeset.proposal_id,
			revision: changeset.revision,
			decisions: [
				{ key: first.key, decision: "accepted" },
				{ key: "queue:gone", decision: "accepted" },
			],
		});
		expect(refused).toEqual({ ok: false, reason: "unknown_change", key: "queue:gone" });
		const stored = db.value.proposals[0];
		expect(stored?.revision).toBe(changeset.revision);
		expect(stored?.changeset?.changes.every((c) => c.decision === "pending")).toBe(true);
	});

	it("refuses a batch that decides one change twice", async () => {
		const { server, changeset } = await ready();
		const [first] = changeset.changes;
		if (!first) throw new Error("no change");
		await expect(
			server.decideProposalChanges({
				proposal_id: changeset.proposal_id,
				revision: changeset.revision,
				decisions: [
					{ key: first.key, decision: "accepted" },
					{ key: first.key, decision: "rejected" },
				],
			}),
		).rejects.toThrow();
	});

	it("sets a proposal aside: closed, no longer open on its project, and not closed twice", async () => {
		const { server, changeset } = await ready();
		attach();
		expect((await server.readProjectProposal(PROJECT))?.proposal_id).toBe(changeset.proposal_id);
		expect(await server.setProposalAside({ proposal_id: changeset.proposal_id })).toEqual({ ok: true });
		expect(db.value.proposals[0]?.status).toBe("closed");
		expect(await server.readProjectProposal(PROJECT)).toBeNull();
		expect(await server.setProposalAside({ proposal_id: changeset.proposal_id })).toEqual({ ok: false, reason: "not_found" });
	});

	it("asks for the project's edit permission before deciding on an attached proposal", async () => {
		const { server, changeset } = await ready();
		attach();
		const { ForbiddenError } = await import("@/lib/authz/types");
		spies.authorizeRead.mockImplementation(async (action, resource) => {
			if (action === "edit") throw new ForbiddenError("edit", { type: "project", id: resource.id });
			return who;
		});
		const [first] = changeset.changes;
		if (!first) throw new Error("no change");
		// A viewer can still read it: the board draws the proposal for them.
		expect((await server.readProjectProposal(PROJECT))?.state).toBe("ready");
		await expect(
			server.decideProposalChange({ proposal_id: changeset.proposal_id, revision: changeset.revision, key: first.key, decision: "accepted" }),
		).rejects.toBeInstanceOf(ForbiddenError);
		await expect(server.setProposalAside({ proposal_id: changeset.proposal_id })).rejects.toBeInstanceOf(ForbiddenError);
		expect(spies.authorizeRead).toHaveBeenCalledWith("edit", { type: "project", id: PROJECT });
		expect(db.value.proposals[0]?.revision).toBe(changeset.revision);
	});
});

// GIT-A2 (#6873): the create flow. Create may be pressed while scans run, so the proposal is attached
// in whatever state it is in, and a READ of the project finishes it once the scans are done — placed
// where the project says it runs. The screen prices every account it offers without placing it there.
describe("attaching from the create flow, finishing on read, and pricing", () => {
	const PROJECT = "00000000-0000-4000-8000-00000000e002";

	/** A project `who` has just made, running on `identityId` in `region`. */
	const made = (identityId: string | null, region: string, over: { user_id?: string; created_at?: Date } = {}) => ({
		cloud_identity_id: identityId,
		region,
		user_id: who.userId,
		created_at: new Date(),
		...over,
	});

	it("attaches a proposal whose scan is still running, and a read of the project finishes it, once", async () => {
		getVerifiedCloudIdentities.mockResolvedValue([account("aws"), account("hetzner")]);
		db.value.jobs = [job(JOB_API, API, "PROCESSING", false)];
		db.value.projects = { [PROJECT]: made(account("hetzner").id, "fsn1") };
		const server = await freshServer();
		const attached = await server.attachScanProposal({ project_id: PROJECT, scan_job_ids: [JOB_API] });
		if (!attached.ok) throw new Error(attached.reason);
		expect(attached.placement).toBe("placed");
		expect(spies.authorizeRead).toHaveBeenCalledWith("edit", { type: "project", id: PROJECT });
		expect(await server.readProjectProposal(PROJECT)).toMatchObject({ state: "scanning", proposal_id: attached.proposal_id });
		expect(inferStack).not.toHaveBeenCalled();

		db.value.jobs = [job(JOB_API, API)];
		const view = await server.readProjectProposal(PROJECT);
		if (view?.state !== "ready") throw new Error(`expected ready, got ${view?.state}`);
		expect(view.changeset.placement).toEqual({ identity_id: account("hetzner").id, provider: "hetzner", region: "fsn1" });
		expect(await (await freshServer()).readProjectProposal(PROJECT)).toEqual(view);
		expect(inferStack).toHaveBeenCalledTimes(1);
		expect(db.value.locks).toContain(`proposal-row:${attached.proposal_id}`);
	});

	it("places a proposal that is already ready where the project runs", async () => {
		getVerifiedCloudIdentities.mockResolvedValue([account("aws"), account("gcp")]);
		db.value.jobs = [job(JOB_API, API)];
		db.value.projects = { [PROJECT]: made(account("gcp").id, "europe-west3") };
		const server = await freshServer();
		const read = await server.proposeFromScans([JOB_API]);
		if (read?.state !== "ready") throw new Error("expected ready");
		expect(read.changeset.placement?.provider).toBe("aws");
		const attached = await server.attachScanProposal({ project_id: PROJECT, scan_job_ids: [JOB_API] });
		expect(attached).toEqual({ ok: true, proposal_id: read.proposal_id, placement: "placed" });
		const view = await server.readProjectProposal(PROJECT);
		if (view?.state !== "ready") throw new Error("expected ready");
		expect(view.changeset.placement).toEqual({ identity_id: account("gcp").id, provider: "gcp", region: "europe-west3" });
		expect(inferStack).toHaveBeenCalledTimes(1);
	});

	it("says a proposal was not placed when the project's account is not one the reader can use", async () => {
		getVerifiedCloudIdentities.mockResolvedValue([account("aws")]);
		db.value.jobs = [job(JOB_API, API)];
		db.value.projects = { [PROJECT]: made(account("gcp").id, "europe-west3") };
		const server = await freshServer();
		const attached = await server.attachScanProposal({ project_id: PROJECT, scan_job_ids: [JOB_API] });
		if (!attached.ok) throw new Error(attached.reason);
		expect(attached.placement).toBe("not_placed");
	});

	it("attaches a proposal once: a second project gets a fresh one, never the first's", async () => {
		db.value.jobs = [job(JOB_API, API)];
		const other = "00000000-0000-4000-8000-00000000e003";
		db.value.projects = { [PROJECT]: made(null, "eu-central-1"), [other]: made(null, "eu-central-1") };
		const server = await freshServer();
		const first = await server.attachScanProposal({ project_id: PROJECT, scan_job_ids: [JOB_API] });
		const second = await server.attachScanProposal({ project_id: other, scan_job_ids: [JOB_API] });
		if (!first.ok || !second.ok) throw new Error("expected both attached");
		expect(second.proposal_id).not.toBe(first.proposal_id);
		expect(db.value.proposals.map((p) => p.project_id)).toEqual([PROJECT, other]);
	});

	it("attaching again is idempotent: the same proposal, nothing inserted, nothing inferred again", async () => {
		db.value.jobs = [job(JOB_API, API)];
		db.value.projects = { [PROJECT]: made(null, "eu-central-1") };
		const server = await freshServer();
		const first = await server.attachScanProposal({ project_id: PROJECT, scan_job_ids: [JOB_API] });
		if (!first.ok) throw new Error(first.reason);
		const inferred = inferStack.mock.calls.length;
		const again = await server.attachScanProposal({ project_id: PROJECT, scan_job_ids: [JOB_API] });
		expect(again).toEqual({ ok: true, proposal_id: first.proposal_id, placement: "placed" });
		expect(db.value.proposals).toHaveLength(1);
		expect(inferStack.mock.calls.length).toBe(inferred);
		expect(await server.readProjectLanding(PROJECT)).toEqual({
			state: "attached",
			proposal_id: first.proposal_id,
			scan_job_ids: [JOB_API],
		});
	});

	it("answers a lost race on the one-open-proposal index as the proposal the project then holds", async () => {
		db.value.jobs = [job(JOB_API, API)];
		db.value.projects = { [PROJECT]: made(null, "eu-central-1") };
		const server = await freshServer();
		const winner = await server.attachScanProposal({ project_id: PROJECT, scan_job_ids: [JOB_API] });
		if (!winner.ok) throw new Error(winner.reason);
		// The second attach read the project before the first committed: it meets the index instead.
		db.value.race = true;
		const loser = await server.attachScanProposal({ project_id: PROJECT, scan_job_ids: [JOB_API] });
		expect(loser).toEqual({ ok: true, proposal_id: winner.proposal_id, placement: "placed" });
	});

	it.each([
		["another person's project", { user_id: "00000000-0000-4000-8000-0000000000ff" }],
		["a project made days ago", { created_at: new Date(Date.now() - 3 * 24 * 60 * 60 * 1000) }],
	])("refuses to attach to %s, and says nothing about a create there", async (_name, over) => {
		db.value.jobs = [job(JOB_API, API)];
		db.value.projects = { [PROJECT]: made(null, "eu-central-1", over) };
		const server = await freshServer();
		expect(await server.attachScanProposal({ project_id: PROJECT, scan_job_ids: [JOB_API] })).toEqual({
			ok: false,
			reason: "not_new",
		});
		expect(db.value.proposals).toHaveLength(0);
		expect(await server.readProjectLanding(PROJECT)).toEqual({ state: "not_new" });
	});

	it("refuses to attach other scans to a project that already carries a proposal", async () => {
		const JOB_OTHER = "00000000-0000-4000-8000-0000000000f9";
		db.value.jobs = [job(JOB_API, API), job(JOB_OTHER, API)];
		db.value.projects = { [PROJECT]: made(null, "eu-central-1") };
		const server = await freshServer();
		const first = await server.attachScanProposal({ project_id: PROJECT, scan_job_ids: [JOB_API] });
		if (!first.ok) throw new Error(first.reason);
		expect(await server.attachScanProposal({ project_id: PROJECT, scan_job_ids: [JOB_OTHER] })).toEqual({
			ok: false,
			reason: "not_new",
		});
		expect(db.value.proposals).toHaveLength(1);
	});

	it("refuses to attach scans the reader cannot see", async () => {
		db.value.projects = { [PROJECT]: made(null, "eu-central-1") };
		const server = await freshServer();
		expect(await server.attachScanProposal({ project_id: PROJECT, scan_job_ids: [JOB_API] })).toEqual({
			ok: false,
			reason: "not_found",
		});
		expect(db.value.proposals).toHaveLength(0);
	});

	it("prices a proposal on another account without placing it there", async () => {
		getVerifiedCloudIdentities.mockResolvedValue([account("aws"), account("hetzner")]);
		db.value.jobs = [job(JOB_API, API)];
		const server = await freshServer();
		const read = await server.proposeFromScans([JOB_API]);
		if (read?.state !== "ready") throw new Error("expected ready");
		const priced = await server.priceProposal({ proposal_id: read.proposal_id, identity_id: account("hetzner").id, region: "fsn1" });
		if (!priced.ok) throw new Error(priced.reason);
		expect(priced.placement).toEqual({ identity_id: account("hetzner").id, provider: "hetzner", region: "fsn1" });
		expect(priced.monthly).toBeGreaterThan(0);
		expect(priced.basis).toBe("fallback");
		// The changes come back shaped and priced for the account asked about, and their costs add up.
		expect(priced.changes.length).toBeGreaterThan(0);
		const sum = priced.changes.reduce((total, c) => total + (c.cost?.monthly ?? 0), 0);
		expect(sum).toBeCloseTo(priced.monthly ?? -1);
		expect(db.value.proposals[0]?.revision).toBe(read.changeset.revision);
		expect(db.value.proposals[0]?.changeset?.placement?.provider).toBe("aws");
		expect(
			await server.priceProposal({ proposal_id: read.proposal_id, identity_id: "00000000-0000-4000-8000-00000000dddd", region: "fsn1" }),
		).toEqual({ ok: false, reason: "unusable_identity" });
	});

	it("does not price a proposal whose scans are still running", async () => {
		db.value.jobs = [job(JOB_API, API, "PROCESSING", false)];
		const server = await freshServer();
		const read = await server.proposeFromScans([JOB_API]);
		if (!read) throw new Error("expected a proposal");
		expect(
			await server.priceProposal({ proposal_id: read.proposal_id, identity_id: account("aws").id, region: "eu-central-1" }),
		).toEqual({ ok: false, reason: "not_ready" });
	});
});
