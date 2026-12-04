// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The ONE blocker list (lib/deletion/list.ts, #6927) over a table-aware fake client: which rows each
// target reads, which state object each environment's decision reads, that runners are asked about
// only for an organization or a cloud account, and the stable order every surface shows.

import { describe, expect, it, vi } from "vitest";
import type { StateResources } from "@/lib/deletion/blockers";
import { assertNothingBlocks, type BlockerDb, type DeleteTarget, listDeleteBlockers } from "@/lib/deletion/list";
import { jobs, projectEnvironments, runners } from "@/lib/db/schema";
import type { ProjectStatus } from "@/lib/db/schema/enums";

/** An environment row as the list selects it. */
interface EnvRow {
	projectId: string;
	projectName: string;
	projectSlug: string | null;
	environmentId: string;
	environmentName: string;
	status: ProjectStatus;
	placementMode: string;
	projectCloudIdentityId: string | null;
	fabricCloudIdentityId: string | null;
}

/**
 * A fake client whose select awaits to the rows seeded for the table named in `.from()`. `wrote` is
 * the environments a state-writing job ever ran for — every environment, unless a test says otherwise.
 */
function fakeDb(
	envRows: EnvRow[],
	runnerRows: { id: string; name: string; cloudIdentityId: string | null }[],
	wrote: readonly string[] = envRows.map((r) => r.environmentId),
) {
	const tables: unknown[] = [];
	const select = () => {
			let table: unknown;
			const chain: Record<string, unknown> = {};
			Object.assign(chain, {
				from: (t: unknown) => {
					table = t;
					tables.push(t);
					return chain;
				},
				innerJoin: () => chain,
				leftJoin: () => chain,
				where: () => chain,
				then: (resolve: (rows: unknown[]) => void) =>
					resolve(
						table === projectEnvironments
							? envRows
							: table === runners
								? runnerRows
								: table === jobs
									? wrote.map((environmentId) => ({ environmentId }))
									: [],
					),
			});
			return chain;
	};
	const db = { select, selectDistinct: select };
	// The fake implements only what the list calls; the type it stands in for is far wider.
	const typed: BlockerDb = db as unknown as BlockerDb;
	return { db: typed, tables };
}

/** An environment row with sensible defaults. */
function env(over: Partial<EnvRow> & Pick<EnvRow, "environmentName" | "status">): EnvRow {
	return {
		projectId: "p1",
		projectName: "shop",
		projectSlug: "shop",
		environmentId: `e-${over.environmentName}`,
		placementMode: "dedicated",
		projectCloudIdentityId: "ci-1",
		fabricCloudIdentityId: null,
		...over,
	};
}

/** A state reader answering `byKey`, recording every key it was asked for. */
function reader(byKey: Record<string, StateResources> = {}) {
	const keys: string[] = [];
	const read = vi.fn(async (key: string): Promise<StateResources> => {
		keys.push(key);
		return byKey[key] ?? { kind: "count", count: 0 };
	});
	return { read, keys };
}

const PROJECT: DeleteTarget = { kind: "project", projectId: "p1" };

describe("listDeleteBlockers", () => {
	it("is the canvas's canonical state: live, in flight, failed with resources — and not a failed first plan", async () => {
		const { db } = fakeDb(
			[
				env({ environmentName: "prod", status: "ACTIVE" }),
				env({ environmentName: "staging", status: "PROVISIONING" }),
				env({ environmentName: "qa", status: "FAILED" }),
				env({ environmentName: "dev", status: "FAILED" }),
				env({ environmentName: "old", status: "DESTROYED" }),
			],
			[],
		);
		const { read } = reader({
			"projects/p1/e-prod/tofu.tfstate": { kind: "count", count: 47 },
			"projects/p1/e-qa/tofu.tfstate": { kind: "count", count: 12 },
		});
		const blockers = await listDeleteBlockers(db, PROJECT, read);
		expect(blockers.map((b) => [b.ref, b.resolve, b.resources])).toEqual([
			["shop/prod", ["destroy", "release"], 47],
			["shop/qa", ["destroy", "release"], 12],
			["shop/staging", ["wait"], null],
		]);
	});

	it("reads the state only where the status needs it, and only a dedicated placement's own object", async () => {
		const { db } = fakeDb(
			[
				env({ environmentName: "prod", status: "ACTIVE" }),
				env({ environmentName: "staging", status: "QUEUED" }),
				env({ environmentName: "gone", status: "RELEASED" }),
				env({ environmentName: "tenant", status: "FAILED", placementMode: "namespace" }),
			],
			[],
		);
		const { read, keys } = reader();
		const blockers = await listDeleteBlockers(db, PROJECT, read);
		expect(keys).toEqual(["projects/p1/e-prod/tofu.tfstate"]);
		// The shared tenant blocks without a count: its Fabric's state cannot answer for it alone.
		expect(blockers.find((b) => b.ref === "shop/tenant")).toMatchObject({ resources: null });
	});

	it("names the Fabric's cloud account when it has one, else the project's", async () => {
		const { db } = fakeDb(
			[
				env({ environmentName: "a", status: "ACTIVE", fabricCloudIdentityId: "ci-fabric" }),
				env({ environmentName: "b", status: "ACTIVE" }),
			],
			[],
		);
		const blockers = await listDeleteBlockers(db, PROJECT, reader().read);
		expect(blockers.map((b) => b.cloudIdentityId)).toEqual(["ci-fabric", "ci-1"]);
	});

	it("does not ask about runners for a project or an environment", async () => {
		const { db, tables } = fakeDb([], [{ id: "r1", name: "eu-runner-1", cloudIdentityId: "ci-1" }]);
		expect(await listDeleteBlockers(db, PROJECT, reader().read)).toEqual([]);
		expect(tables).not.toContain(runners);
	});

	it("lists a deployed runner whose state holds resources for an organization, after its environments", async () => {
		const { db, tables } = fakeDb(
			[env({ environmentName: "prod", status: "ACTIVE" })],
			[
				{ id: "r1", name: "eu-runner-1", cloudIdentityId: "ci-1" },
				{ id: "r2", name: "torn-down", cloudIdentityId: "ci-1" },
			],
		);
		const { read } = reader({ "runners/r1/tofu.tfstate": { kind: "count", count: 9 } });
		const blockers = await listDeleteBlockers(db, { kind: "organization", orgId: "org-1" }, read);
		expect(tables).toContain(runners);
		expect(blockers.map((b) => [b.kind, b.ref])).toEqual([
			["environment", "shop/prod"],
			["runner", "eu-runner-1"],
		]);
	});

	it("asks about runners for a cloud account too", async () => {
		const { db } = fakeDb([], [{ id: "r1", name: "eu-runner-1", cloudIdentityId: "ci-1" }]);
		const { read } = reader({ "runners/r1/tofu.tfstate": { kind: "unreadable" } });
		const blockers = await listDeleteBlockers(db, { kind: "cloud_account", orgId: "org-1", cloudIdentityId: "ci-1" }, read);
		expect(blockers).toMatchObject([{ kind: "runner", resources: null, resolve: ["destroy", "release"] }]);
	});
});

describe("an environment no job ever wrote state for", () => {
	it("is not read, and a draft or a failed first plan on it does not block (#6811's disconnect)", async () => {
		const { db, tables } = fakeDb(
			[env({ environmentName: "dev", status: "DRAFT" }), env({ environmentName: "qa", status: "FAILED" })],
			[],
			[],
		);
		const { read, keys } = reader();
		expect(await listDeleteBlockers(db, { kind: "cloud_account", orgId: "org-1", cloudIdentityId: "ci-1" }, read)).toEqual([]);
		expect(keys).toEqual([]);
		expect(tables).toContain(jobs);
	});

	it("an ACTIVE one still blocks, by its own account, without a read", async () => {
		const { db } = fakeDb([env({ environmentName: "prod", status: "ACTIVE" })], [], []);
		const { read, keys } = reader();
		expect(await listDeleteBlockers(db, PROJECT, read)).toMatchObject([{ ref: "shop/prod", resources: 0 }]);
		expect(keys).toEqual([]);
	});

	it("one that did write state is read and decided by it", async () => {
		const { db } = fakeDb(
			[env({ environmentName: "dev", status: "DRAFT" }), env({ environmentName: "qa", status: "FAILED" })],
			[],
			["e-qa"],
		);
		const { read, keys } = reader({ "projects/p1/e-qa/tofu.tfstate": { kind: "count", count: 3 } });
		expect((await listDeleteBlockers(db, PROJECT, read)).map((b) => b.ref)).toEqual(["shop/qa"]);
		expect(keys).toEqual(["projects/p1/e-qa/tofu.tfstate"]);
	});
});

describe("assertNothingBlocks", () => {
	it("passes when nothing blocks", async () => {
		const { db } = fakeDb([env({ environmentName: "dev", status: "DRAFT" })], []);
		await expect(assertNothingBlocks(db, PROJECT, reader().read)).resolves.toBeUndefined();
	});

	it("throws delete_blocked with the list when something does", async () => {
		const { db } = fakeDb([env({ environmentName: "prod", status: "ACTIVE" })], []);
		await expect(assertNothingBlocks(db, PROJECT, reader().read)).rejects.toMatchObject({
			code: "delete_blocked",
			kind: "project",
			blockers: [expect.objectContaining({ ref: "shop/prod" })],
		});
	});
});
