// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// #6131 review: `projects.scanProposal` runs a model inference and meters it. A refresh of
// `/~/new?scan=` (the route prefetches it again), the client's retry and a second tab each read it
// once more — so the server keeps ONE inference per scan, and meters only the inference it ran.
// Since #6872 that inference is stored on a design proposal (lib/proposals/server.ts, whose own test
// covers a second module instance); this file holds the procedure's answers on top of it.
// And the read only answers for a SCAN: the job it is addressed by must be an ANALYZE_REPO job the
// caller may see under the jobs rule, or it is NOT_FOUND.
//
// Mocked boundary: the guard, the jobs visibility rule (a marker predicate), the RLS transaction (a
// chain answering one row and recording its WHERE), the proposal table (in memory), the model, the
// meter and the live price table.

import { SQL, sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ScanJobRow } from "@/lib/proposals/repository";
import { type FakeProposalDb, resetProposalDb } from "../proposals/fake-repository";

const db = vi.hoisted(() => {
	const state: { row: unknown; where: unknown; rows: unknown[] } = {
		row: undefined,
		where: undefined,
		rows: [],
	};
	return state;
});
const proposals = vi.hoisted((): { value: FakeProposalDb } => ({ value: { jobs: [], proposals: [], loads: [], locks: [] } }));

vi.mock("@/lib/authz/guard", () => ({
	authorize: vi.fn(async () => ({ userId: "user-1", orgId: "org-1" })),
	authorizeRead: vi.fn(async () => ({ userId: "user-1", orgId: "org-1" })),
	currentActor: vi.fn(async () => ({ userId: "user-1", orgId: "org-1" })),
}));
vi.mock("@/lib/jobs/visibility", () => ({
	jobVisibleTo: vi.fn(async () => sql.raw("job_visible_to_reader")),
}));
vi.mock("@/lib/db", () => ({
	withActorScope: async (_actor: unknown, fn: (tx: unknown) => unknown) => {
		const tx: Record<string, unknown> = {};
		Object.assign(tx, {
			select: () => tx,
			from: () => tx,
			where: (w: unknown) => {
				db.where = w;
				return tx;
			},
			limit: () => Promise.resolve(db.row === undefined ? [] : [db.row]),
			// A query awaited with no `.limit()` (the duplicate read's list of names) answers `rows`.
			then: (resolve: (rows: unknown[]) => void) => resolve(db.rows),
		});
		return fn(tx);
	},
}));
vi.mock("@/lib/proposals/repository", async () => {
	const { createFakeRepository } = await import("../proposals/fake-repository");
	return createFakeRepository(proposals.value);
});
vi.mock("@/lib/scanner/infer", () => ({
	inferStack: vi.fn(async () => ({
		stack: { runtime: "node", summary: "An app.", scale: "small", container: { dockerfile: false }, needs: [] },
		model: "m",
		inputTokens: 1,
		outputTokens: 1,
		cachedInputTokens: 0,
	})),
}));
vi.mock("@/lib/billing/ai-quota", () => ({
	recordAiUsage: vi.fn(async () => undefined),
	meteringFailed: () => () => undefined,
}));
vi.mock("@/lib/pricing/region-prices", () => ({ getRegionPrices: async () => Promise.reject(new Error("offline")) }));
// No verified cloud account by default: the read answers NEEDS_SETUP once it has inferred.
vi.mock("@/app/server/actions/aws/identities", () => ({ getVerifiedCloudIdentities: vi.fn(async () => []) }));
vi.mock("@/app/server/actions/projects", () => ({ getProjectAsFormData: vi.fn() }));
vi.mock("@/lib/auth", () => ({ auth: { api: {} } }));

const { inferStack } = await import("@/lib/scanner/infer");
const { recordAiUsage } = await import("@/lib/billing/ai-quota");
const { getVerifiedCloudIdentities } = await import("@/app/server/actions/aws/identities");
const { getProjectAsFormData } = await import("@/app/server/actions/projects");
const { withHiddenClouds } = await import("@/lib/cloud-providers/availability");
const { hideCloudInCatalog } = await import("@/tests/support/hidden-provisionable-cloud");
const { readDuplicateTargets, readScanProposal, readScanStatus } = await import(
	"@/lib/rpc/procedures/projects"
);

/** A verified cloud account on `provider`, as the identity read returns it. */
const account = (provider: string) => ({ id: `ci-${provider}`, provider, name: provider, displayId: provider });

/** Stores a scanned job (a digest is there) under `id`, as the proposal read loads it. */
function scanned(id: string, status: ScanJobRow["status"] = "SUCCESS"): void {
	proposals.value.jobs.push({
		id,
		status,
		execution_metadata: { repo_digest: { repo_url: "https://github.com/acme/shop", scanned_at: "", file_count: 0, services: [] } },
		config_snapshot: { repo_url: "https://github.com/acme/shop" },
	});
}

beforeEach(() => {
	vi.mocked(inferStack).mockClear();
	vi.mocked(recordAiUsage).mockClear();
	vi.mocked(getVerifiedCloudIdentities).mockResolvedValue([]);
	db.row = undefined;
	db.where = undefined;
	db.rows = [];
	resetProposalDb(proposals.value);
});

describe("readScanProposal — one inference per scan", () => {
	it("a second read of the same scan answers from the first inference, metered once", async () => {
		scanned("00000000-0000-4000-8000-000000000001");
		const first = await readScanProposal("00000000-0000-4000-8000-000000000001");
		const second = await readScanProposal("00000000-0000-4000-8000-000000000001");
		expect(first).toEqual({ status: "NEEDS_SETUP", needsIdentity: true });
		expect(second).toEqual(first);
		expect(inferStack).toHaveBeenCalledTimes(1);
		expect(recordAiUsage).toHaveBeenCalledTimes(1);
	});

	it("another scan is its own inference", async () => {
		scanned("00000000-0000-4000-8000-000000000002");
		scanned("00000000-0000-4000-8000-000000000003");
		await readScanProposal("00000000-0000-4000-8000-000000000002");
		await readScanProposal("00000000-0000-4000-8000-000000000003");
		expect(inferStack).toHaveBeenCalledTimes(2);
	});

	it("a job the reader cannot see, or that is not a scan, is NOT_FOUND — and never inferred", async () => {
		expect(await readScanProposal("00000000-0000-4000-8000-000000000004")).toEqual({ status: "NOT_FOUND" });
		expect(inferStack).not.toHaveBeenCalled();
	});

	it("a scan still running is PENDING with its status, and a failed one says so", async () => {
		proposals.value.jobs.push({
			id: "00000000-0000-4000-8000-000000000006",
			status: "FAILED",
			execution_metadata: {},
			config_snapshot: { repo_url: "https://github.com/acme/shop" },
		});
		expect(await readScanProposal("00000000-0000-4000-8000-000000000006")).toEqual({ status: "PENDING", jobStatus: "FAILED" });
	});
});

describe("the scan reads address a SCAN the reader may see", () => {
	it("readScanStatus filters on the id, the ANALYZE_REPO kind and the jobs visibility rule", async () => {
		db.row = undefined;
		await readScanStatus("00000000-0000-4000-8000-000000000005");
		expect(db.where).toBeInstanceOf(SQL);
		if (!(db.where instanceof SQL)) return;
		const where = new PgDialect().sqlToQuery(db.where);
		expect(where.sql).toContain('"jobs"."id" = $1');
		expect(where.sql).toContain('"jobs"."job_type" = $2');
		expect(where.sql).toContain("job_visible_to_reader");
		expect(where.params).toEqual(["00000000-0000-4000-8000-000000000005", "ANALYZE_REPO"]);
	});

	it("readScanStatus says when a running scan started and why a failed one stopped", async () => {
		db.row = {
			status: "FAILED",
			scanned: false,
			repoUrl: "https://github.com/acme/shop",
			ref: null,
			startedAt: "2026-12-30T10:00:00Z",
			seconds: null,
			reason: "could not clone the repository (403)",
			found: 0,
			services: null,
		};
		expect(await readScanStatus("00000000-0000-4000-8000-000000000005")).toEqual({
			status: "PENDING",
			jobStatus: "FAILED",
			repoUrl: "https://github.com/acme/shop",
			ref: null,
			startedAt: "2026-12-30T10:00:00Z",
			reason: "could not clone the repository (403)",
		});
	});

	it("readScanStatus says what a finished scan found, naming a monorepo's services and only a monorepo's", async () => {
		const scanned = { status: "SUCCESS", scanned: true, repoUrl: "https://github.com/acme/shop", ref: "main", startedAt: null, reason: null };
		db.row = { ...scanned, seconds: 38, found: 4, services: ["services/api", "services/web", ""] };
		expect(await readScanStatus("00000000-0000-4000-8000-000000000005")).toEqual({
			status: "SCANNED",
			repoUrl: "https://github.com/acme/shop",
			ref: "main",
			seconds: 38,
			found: 4,
			services: ["services/api", "services/web"],
		});
		db.row = { ...scanned, seconds: null, found: 1, services: ["."] };
		expect(await readScanStatus("00000000-0000-4000-8000-000000000005")).toEqual({
			status: "SCANNED",
			repoUrl: "https://github.com/acme/shop",
			ref: "main",
			seconds: null,
			found: 1,
			services: [],
		});
	});

	it("readScanProposal loads the job through the jobs visibility rule", async () => {
		await readScanProposal("00000000-0000-4000-8000-000000000005");
		const [load] = proposals.value.loads;
		expect(load?.ids).toEqual(["00000000-0000-4000-8000-000000000005"]);
		expect(load?.visible).toBeInstanceOf(SQL);
		if (!(load?.visible instanceof SQL)) return;
		expect(new PgDialect().sqlToQuery(load.visible).sql).toContain("job_visible_to_reader");
	});
});

describe("readScanProposal — the account a proposal is placed on", () => {
	// The examples below need a PROVISIONING cloud that is not offered. None is hidden in the real
	// catalog since 2026-12-10, so Alibaba is marked hidden for this block
	// (tests/support/hidden-provisionable-cloud.ts).
	hideCloudInCatalog("alibaba");

	it("an org whose only account is on a cloud that is not offered still needs setup", async () => {
		scanned("00000000-0000-4000-8000-000000000011");
		vi.mocked(getVerifiedCloudIdentities).mockResolvedValue([account("alibaba"), account("civo")]);
		expect(await readScanProposal("00000000-0000-4000-8000-000000000011")).toEqual({
			status: "NEEDS_SETUP",
			needsIdentity: true,
		});
	});

	it("skips an account on a cloud that is not offered and takes the first offered one", async () => {
		scanned("00000000-0000-4000-8000-000000000012");
		vi.mocked(getVerifiedCloudIdentities).mockResolvedValue([account("alibaba"), account("gcp")]);
		const result = await readScanProposal("00000000-0000-4000-8000-000000000012");
		expect(result).toMatchObject({ status: "READY", proposal: { identityId: "ci-gcp", provider: "gcp" } });
	});

	it("proposes a Hetzner account as Hetzner, not as AWS", async () => {
		scanned("00000000-0000-4000-8000-000000000014");
		vi.mocked(getVerifiedCloudIdentities).mockResolvedValue([account("hetzner")]);
		const result = await readScanProposal("00000000-0000-4000-8000-000000000014");
		expect(result).toMatchObject({ status: "READY", proposal: { identityId: "ci-hetzner", provider: "hetzner" } });
	});

	it("takes that account once the operator setting names its cloud", async () => {
		scanned("00000000-0000-4000-8000-000000000013");
		vi.mocked(getVerifiedCloudIdentities).mockResolvedValue([account("alibaba"), account("gcp")]);
		const result = await withHiddenClouds(["alibaba"], () =>
			readScanProposal("00000000-0000-4000-8000-000000000013"),
		);
		expect(result).toMatchObject({ status: "READY", proposal: { identityId: "ci-alibaba" } });
	});
});

describe("readScanProposal — Alibaba, offered as the catalog ships", () => {
	it("takes an Alibaba account with no operator setting", async () => {
		scanned("00000000-0000-4000-8000-000000000015");
		vi.mocked(getVerifiedCloudIdentities).mockResolvedValue([account("alibaba"), account("gcp")]);
		const result = await readScanProposal("00000000-0000-4000-8000-000000000015");
		expect(result).toMatchObject({ status: "READY", proposal: { identityId: "ci-alibaba", provider: "alibaba" } });
	});
});

describe("readDuplicateTargets — the accounts a clone can go to", () => {
	const everyCloud = ["aws", "gcp", "azure", "alibaba", "digitalocean", "hetzner", "civo"].map(account);

	beforeEach(() => {
		vi.mocked(getProjectAsFormData).mockResolvedValue({
			formData: { project: { project_name: "My App" } },
			provider: "aws",
		} as never);
		vi.mocked(getVerifiedCloudIdentities).mockResolvedValue(everyCloud);
		db.rows = [{ project_name: "My App" }];
	});

	it("lists the other offered clouds a project can be provisioned on — Hetzner and Alibaba among them", async () => {
		const targets = await readDuplicateTargets("00000000-0000-4000-8000-000000000021");
		// Not aws (the source's own cloud), not digitalocean or civo (not offered, and no project can
		// be provisioned on them at all).
		expect(targets.identities.map((i) => i.provider)).toEqual(["gcp", "azure", "alibaba", "hetzner"]);
	});

	describe("with a provisioning cloud hidden", () => {
		// No provisioning cloud is hidden in the real catalog since 2026-12-10, so Alibaba is marked
		// hidden for this block (tests/support/hidden-provisionable-cloud.ts).
		hideCloudInCatalog("alibaba");

		it("leaves it out, and adds it once the operator setting names it, and only that one", async () => {
			const hidden = await readDuplicateTargets("00000000-0000-4000-8000-000000000024");
			expect(hidden.identities.map((i) => i.provider)).toEqual(["gcp", "azure", "hetzner"]);
			const targets = await withHiddenClouds(["alibaba", "digitalocean", "civo"], () =>
				readDuplicateTargets("00000000-0000-4000-8000-000000000022"),
			);
			expect(targets.identities.map((i) => i.provider)).toEqual(["gcp", "azure", "alibaba", "hetzner"]);
		});
	});

	it("still suggests a name per provisioning slug: the map is a parser's, not an offer", async () => {
		const targets = await readDuplicateTargets("00000000-0000-4000-8000-000000000023");
		expect(Object.keys(targets.suggestedNames).sort()).toEqual(["alibaba", "aws", "azure", "gcp", "hetzner"]);
	});
});
