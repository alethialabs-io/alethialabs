// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// createProjectFromRequest (lib/projects/create.ts): the one create every surface runs. Pinned here:
//   · a key is answered from the project that carries it — the same request replays it, any other
//     request is refused — before anything is written;
//   · two concurrent creates with one key: the loser's insert fails on the key index OR on the name
//     index (whichever the database checks first), and it is answered from the winner, read after the
//     rollback: a replay for the same request, CreateKeyReusedError for another;
//   · a name the org holds with no keyed winner stays a name refusal;
//   · the CREATED row records the default environment's stage, the credential and which one.
// The index itself, and two real transactions racing on it, are pinned against Postgres in
// tests/integration/project-create-key.test.ts.

import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ keyed: [] as unknown[][], scopes: 0 }));

vi.mock("@/lib/db", () => ({
	withScope: async (_scope: unknown, fn: (tx: unknown) => unknown) => {
		db.scopes++;
		// Each transaction's keyed-project read answers the next queued result (none: no row).
		const rows = db.keyed.shift() ?? [];
		const tx = {
			select: () => ({ from: () => ({ leftJoin: () => ({ where: () => ({ limit: async () => rows }) }) }) }),
		};
		return fn(tx);
	},
}));
vi.mock("@/lib/projects/created-audit", () => ({ recordProjectCreated: vi.fn() }));
vi.mock("@/lib/projects/write-components", () => ({ writeComponents: vi.fn() }));
vi.mock("@/lib/cli/create-cluster-shape", () => ({ insertCreateTimeClusters: vi.fn() }));
// The data-service limit reads cloud identities; its own tests cover it (data-service-limits-store.test.ts).
vi.mock("@/lib/cloud-providers/data-service-limits-store", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/cloud-providers/data-service-limits-store")>()),
	assertDataServiceLimits: async () => undefined,
}));
vi.mock("@/lib/cloud-providers/design-identities", () => ({ assertDesignIdentitiesUsable: vi.fn() }));
vi.mock("@/lib/queries/projects", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/queries/projects")>()),
	insertProjectWithDefaultFabric: vi.fn(),
}));

import { CreateKeyReusedError, createProjectFromRequest, type CreateKey } from "@/lib/projects/create";
import { recordProjectCreated } from "@/lib/projects/created-audit";
import { CreateKeyTakenError, insertProjectWithDefaultFabric, ProjectNameTakenError } from "@/lib/queries/projects";
import type { Actor } from "@/lib/authz/types";

const ACTOR: Actor = { userId: "user-1", orgId: "org-1", credential: "agent_oauth", credentialRef: "client-1" };
const KEY: CreateKey = { keySha256: "a".repeat(64), requestSha256: "b".repeat(64) };
const PROJECT_FIELDS = {
	project_name: "billing",
	environment_stage: "development" as const,
	region: "eu-west-1",
	iac_version: "1.11.4",
};
const WINNER = { id: "p-winner", project_name: "billing" };

/** A keyed-project row as the lookup returns it. */
function keyedRow(requestSha256: string) {
	return [{ project: WINNER, requestSha256, envId: "env-1", stage: "development" }];
}

/** Runs one create with the shared fields and `key`. */
function create(key?: CreateKey) {
	return createProjectFromRequest(ACTOR, { surface: "mcp", project: PROJECT_FIELDS, key });
}

/** A unique violation on `constraint` as drizzle wraps it. */
function uniqueViolation(constraint: string): Error {
	const cause = Object.assign(new Error("duplicate key"), { code: "23505", constraint_name: constraint });
	return new Error("Failed query", { cause });
}

beforeEach(() => {
	vi.clearAllMocks();
	db.keyed = [];
	db.scopes = 0;
	vi.mocked(insertProjectWithDefaultFabric).mockResolvedValue({
		project: { id: "p-new", project_name: "billing" },
		defaultEnv: { id: "env-1", stage: "production" },
	} as never);
});

describe("createProjectFromRequest — a key a project already carries", () => {
	it("replays the project for the same request and writes nothing", async () => {
		db.keyed = [keyedRow(KEY.requestSha256)];
		const outcome = await create(KEY);
		expect(outcome).toMatchObject({ kind: "replayed", project: { id: "p-winner" } });
		expect(insertProjectWithDefaultFabric).not.toHaveBeenCalled();
		expect(recordProjectCreated).not.toHaveBeenCalled();
	});

	it("refuses the key for a different request and writes nothing", async () => {
		db.keyed = [keyedRow("c".repeat(64))];
		await expect(create(KEY)).rejects.toBeInstanceOf(CreateKeyReusedError);
		expect(insertProjectWithDefaultFabric).not.toHaveBeenCalled();
	});
});

describe("createProjectFromRequest — two creates with one key at once", () => {
	it.each([
		["the key index", () => new CreateKeyTakenError()],
		["the name index, mapped", () => new ProjectNameTakenError("billing")],
		["the name index, raw", () => uniqueViolation("projects_org_id_project_name_key")],
	])("the loser that fails on %s replays the winner for the same request", async (_label, failure) => {
		// First transaction: no keyed row yet (the winner has not committed); the insert then fails.
		// Second read, after the rollback: the winner, committed.
		db.keyed = [[], keyedRow(KEY.requestSha256)];
		vi.mocked(insertProjectWithDefaultFabric).mockRejectedValueOnce(failure());
		const outcome = await create(KEY);
		expect(outcome).toMatchObject({ kind: "replayed", project: { id: "p-winner" } });
		expect(db.scopes).toBe(2);
	});

	it("the loser with a different request is refused as a reused key", async () => {
		db.keyed = [[], keyedRow("c".repeat(64))];
		vi.mocked(insertProjectWithDefaultFabric).mockRejectedValueOnce(new CreateKeyTakenError());
		await expect(create(KEY)).rejects.toBeInstanceOf(CreateKeyReusedError);
	});

	it("a name the org holds with no keyed winner stays a name refusal", async () => {
		db.keyed = [[], []];
		vi.mocked(insertProjectWithDefaultFabric).mockRejectedValueOnce(uniqueViolation("projects_org_id_project_name_key"));
		await expect(create(KEY)).rejects.toBeInstanceOf(ProjectNameTakenError);
	});

	it("without a key, a raw name violation is a name refusal and nothing is re-read", async () => {
		vi.mocked(insertProjectWithDefaultFabric).mockRejectedValueOnce(uniqueViolation("projects_org_id_project_name_key"));
		await expect(create()).rejects.toBeInstanceOf(ProjectNameTakenError);
		expect(db.scopes).toBe(1);
	});
});

describe("createProjectFromRequest — the CREATED row", () => {
	it("records the default environment's stage, the credential and which one, the surface and the key", async () => {
		const outcome = await create(KEY);
		expect(outcome.kind).toBe("created");
		expect(vi.mocked(recordProjectCreated).mock.calls[0]?.[1]).toMatchObject({
			projectId: "p-new",
			environmentStage: "production",
			credential: "agent_oauth",
			credentialRef: "client-1",
			surface: "mcp",
			idempotencyKey: KEY.keySha256,
			requestSha256: KEY.requestSha256,
		});
		expect(vi.mocked(insertProjectWithDefaultFabric).mock.calls[0]?.[1].createKey).toEqual(KEY);
	});

	it("refuses a name with a control character before any transaction", async () => {
		await expect(
			createProjectFromRequest(ACTOR, { surface: "mcp", project: { ...PROJECT_FIELDS, project_name: "a\u0000b" } }),
		).rejects.toThrow("Remove the invisible or control characters from the name.");
		expect(db.scopes).toBe(0);
	});
});
