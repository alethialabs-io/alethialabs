// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// #6831: what `canvas.environmentStatus` says about deploying. Two answers are pinned: the deploy
// state (never, ahead, in sync) read from the environment's deployed fingerprint and the saved
// design's, and the refusal for a project whose cloud account is on a cloud this deployment does not
// offer. The refusal is asked through the real `assertProjectCloudOffered` and the real offered set,
// so this read and that check cannot give two answers.
//
// Only the database, the actor and the reads this test is not about are stubbed. The environment has
// no component, job, drift, probe or module row: every select but the environment's answers nothing.

import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted<{
	selects: number;
	deployedHash: string | null;
	designHash: string | Error;
	accountCloud: string | null;
	envStatus: string;
	lastDeployedAt: Date | null;
	partial: boolean;
	tornDown: boolean;
	lastFailedDeploy: { id: string; status: string } | null;
	tables: { projects: unknown; cloudIdentities: unknown; jobs: unknown };
}>(() => ({
	selects: 0,
	deployedHash: null,
	designHash: "design-1",
	accountCloud: "aws",
	envStatus: "ACTIVE",
	lastDeployedAt: null,
	partial: false,
	lastFailedDeploy: null,
	tornDown: false,
	tables: { projects: null, cloudIdentities: null, jobs: null },
}));

vi.mock("@/lib/authz/guard", () => ({
	authorize: vi.fn(async () => ({ orgId: "org-1", userId: "u1" })),
	currentActor: vi.fn(async () => ({ orgId: "org-1", userId: "u1" })),
}));
vi.mock("@/app/server/actions/resolve", () => ({
	resolveActiveEnvironmentId: vi.fn(async () => "env-1"),
}));
vi.mock("@/app/server/actions/cost", () => ({ getLatestEnvironmentCost: vi.fn(async () => null) }));
vi.mock("@/lib/gitops/deploy-status", () => ({ readGitopsDeployStatus: vi.fn(async () => null) }));
vi.mock("@/app/server/actions/projects", () => ({
	getProjectAsFormData: vi.fn(async () => {
		if (h.designHash instanceof Error) throw h.designHash;
		return { formData: { hash: h.designHash }, provider: "aws" };
	}),
}));
// The fingerprint itself is lib/promotions' and has its own tests; here it is the design's marker.
vi.mock("@/lib/promotions/diff", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/promotions/diff")>()),
	structuralHash: (design: { hash: string }) => design.hash,
}));
vi.mock("@/lib/db", () => {
	/** A chain answering `rows` wherever it is awaited. */
	const chainOf = (rowsOf: (table: unknown) => unknown[]) => {
		let rows: unknown[] = [];
		const db: Record<string, unknown> = {};
		Object.assign(db, {
			from: (table: unknown) => {
				rows = rowsOf(table);
				return db;
			},
			innerJoin: () => db,
			where: () => db,
			orderBy: () => db,
			limit: () => db,
			then: (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) =>
				Promise.resolve(rows).then(resolve, reject),
		});
		return db;
	};
	return {
		// The first select is the environment's row; nothing else exists in this environment.
		getServiceDb: () => ({
			select: (fields?: Record<string, unknown>) => {
				const first = h.selects++ === 0;
				// The partial deploy's job read is the one select of exactly `{ id, status }` from jobs.
				const lastDeployRead =
					fields !== undefined && Object.keys(fields).sort().join(",") === "id,status";
				return chainOf((table) =>
					lastDeployRead && table === h.tables.jobs
						? h.lastFailedDeploy
							? [h.lastFailedDeploy]
							: []
						: first
						? [
								{
									id: "env-1",
									name: "production",
									stage: "production",
									status: h.envStatus,
									deployed_config_hash: h.deployedHash,
									last_deployed_at: h.lastDeployedAt,
									partial_deploy: h.partial,
									torn_down: h.tornDown,
								},
							]
						: [],
				);
			},
		}),
		// The scope the cloud check runs in: it reads the project's account, then that account's cloud.
		withActorScope: vi.fn(async (_actor: unknown, fn: (tx: unknown) => unknown) =>
			fn({
				select: () =>
					chainOf((table) => {
						if (table === h.tables.projects) return [{ cloud_identity_id: h.accountCloud ? "ci-1" : null }];
						if (table === h.tables.cloudIdentities) return h.accountCloud ? [{ provider: h.accountCloud }] : [];
						return [];
					}),
			}),
		),
		withScope: vi.fn(),
	};
});

import { RELEASED_REFUSAL } from "@/lib/canvas/component-status";
import { withHiddenClouds } from "@/lib/cloud-providers/availability";
import { cloudIdentities, jobs, projects } from "@/lib/db/schema";
import { readEnvironmentStatus } from "@/lib/rpc/procedures/canvas";

beforeEach(() => {
	h.selects = 0;
	h.deployedHash = null;
	h.designHash = "design-1";
	h.accountCloud = "aws";
	h.envStatus = "ACTIVE";
	h.lastDeployedAt = null;
	h.partial = false;
	h.lastFailedDeploy = null;
	h.tornDown = false;
	h.tables = { projects, cloudIdentities, jobs };
});

describe("readEnvironmentStatus — deployState", () => {
	it("an environment with no deployed fingerprint was never deployed", async () => {
		const status = await readEnvironmentStatus("p1", null);
		expect(status.environment?.id).toBe("env-1");
		expect(status.deployState).toBe("never");
		expect(status.updatePending).toBe(false);
	});

	it("a saved design that differs from the deployed one is ahead, and updatePending says the same", async () => {
		h.deployedHash = "design-0";
		const status = await readEnvironmentStatus("p1", null);
		expect(status.deployState).toBe("ahead");
		expect(status.updatePending).toBe(true);
	});

	it("a saved design equal to the deployed one is in sync", async () => {
		h.deployedHash = "design-1";
		const status = await readEnvironmentStatus("p1", null);
		expect(status.deployState).toBe("in-sync");
		expect(status.updatePending).toBe(false);
	});

	it("a deployed environment whose design cannot be read is in sync, and the read still answers", async () => {
		h.deployedHash = "design-0";
		h.designHash = new Error("Cloud identity not found");
		const status = await readEnvironmentStatus("p1", null);
		expect(status.deployState).toBe("in-sync");
		expect(status.updatePending).toBe(false);
	});
});

describe("readEnvironmentStatus — deployRefusal", () => {
	it("a project on an offered cloud is not refused", async () => {
		expect((await readEnvironmentStatus("p1", null)).deployRefusal).toBeNull();
	});

	it("a project on a cloud this deployment does not offer is refused, whatever its deploy state", async () => {
		h.accountCloud = "digitalocean";
		h.deployedHash = "design-0";
		const status = await readEnvironmentStatus("p1", null);
		expect(status.deployRefusal).toEqual({
			reason: "cloud-not-offered",
			message: expect.stringContaining("is not available in this release."),
		});
		// The refusal is beside the state, not in place of it.
		expect(status.deployState).toBe("ahead");
	});

	it("the same project is not refused once the operator setting offers that cloud", async () => {
		h.accountCloud = "digitalocean";
		const status = await withHiddenClouds(["digitalocean"], () => readEnvironmentStatus("p1", null));
		expect(status.deployRefusal).toBeNull();
	});

	it("a project with no cloud account is not refused: there is no cloud to refuse", async () => {
		h.accountCloud = null;
		expect((await readEnvironmentStatus("p1", null)).deployRefusal).toBeNull();
	});

	it("a released environment is refused whatever its cloud, and its cloud is not read (#6927)", async () => {
		h.envStatus = "RELEASED";
		h.accountCloud = "digitalocean";
		const status = await readEnvironmentStatus("p1", null);
		expect(status.deployRefusal).toEqual(RELEASED_REFUSAL);
		expect(status.deployRefusal?.reason).toBe("released");
	});
});

// Beta run 2026-12-21: a first deploy created 96 resources and was cancelled, and the board still said
// "Not deployed yet". The footprint (`partialDeploySql`) is what says resources may exist.
describe("readEnvironmentStatus — partialDeploy", () => {
	it("a never-deployed environment with no apply that began is not partial", async () => {
		const status = await readEnvironmentStatus("p1", null);
		expect(status.partialDeploy).toBeNull();
	});

	it("a deploy that began applying and was cancelled is a partial deploy, linked to that job", async () => {
		h.partial = true;
		h.lastFailedDeploy = { id: "job-9", status: "CANCELLED" };
		const status = await readEnvironmentStatus("p1", null);
		// Nothing deployed to completion, so the deploy state is still `never`; the partial deploy is beside it.
		expect(status.deployState).toBe("never");
		expect(status.partialDeploy).toEqual({ jobId: "job-9", outcome: "cancelled" });
	});

	it("a failed one reads failed", async () => {
		h.partial = true;
		h.lastFailedDeploy = { id: "job-8", status: "FAILED" };
		expect((await readEnvironmentStatus("p1", null)).partialDeploy).toEqual({ jobId: "job-8", outcome: "failed" });
	});

	it("a deploy stamp wins: a deployed environment is never partial", async () => {
		h.partial = true;
		h.lastDeployedAt = new Date("2026-12-20T00:00:00Z");
		h.deployedHash = "design-1";
		h.lastFailedDeploy = { id: "job-8", status: "FAILED" };
		expect((await readEnvironmentStatus("p1", null)).partialDeploy).toBeNull();
	});
});

// Beta-r3, 2026-12-21: a destroyed environment read "Cluster deployed · Up to date". Whether it was torn
// down comes from its own jobs (`tornDownSql`, asserted against Postgres in
// tests/integration/env-torn-down.test.ts); the database then answers its fingerprint as NULL
// (`liveDeployedHashSql`), which is what this stub returns for it.
describe("readEnvironmentStatus — destroyed", () => {
	it("deploy → destroy: destroyed, never deployed, and not partial", async () => {
		h.tornDown = true;
		h.deployedHash = null;
		h.envStatus = "DESTROYED";
		const status = await readEnvironmentStatus("p1", null);
		expect(status.destroyed).toBe(true);
		expect(status.deployState).toBe("never");
		expect(status.updatePending).toBe(false);
		expect(status.partialDeploy).toBeNull();
	});

	it("still destroyed after a later plan moved the environment back to DRAFT", async () => {
		h.tornDown = true;
		h.envStatus = "DRAFT";
		expect((await readEnvironmentStatus("p1", null)).destroyed).toBe(true);
	});

	it("partial → destroy: the footprint is none, so destroyed and not partial", async () => {
		// partialDeploySql is false once a DESTROY succeeded after the failed apply.
		h.partial = false;
		h.tornDown = true;
		h.lastFailedDeploy = { id: "job-7", status: "CANCELLED" };
		const status = await readEnvironmentStatus("p1", null);
		expect(status.partialDeploy).toBeNull();
		expect(status.destroyed).toBe(true);
	});

	it("marked destroyed by hand (no job): destroyed", async () => {
		h.envStatus = "DESTROYED";
		expect((await readEnvironmentStatus("p1", null)).destroyed).toBe(true);
	});

	it("a deployed environment is not destroyed", async () => {
		h.deployedHash = "design-1";
		h.lastDeployedAt = new Date("2026-12-20T00:00:00Z");
		expect((await readEnvironmentStatus("p1", null)).destroyed).toBe(false);
	});
});
