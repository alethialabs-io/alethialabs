// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// The write paths in a git-managed project (decision M18), driven through their real entry points with
// the real gate: the CLI design route, the CLI component routes and the canvas's save / deploy /
// discard. In git mode every component write is refused with the `git_managed` conflict and nothing is
// written; a dry run, staging and discarding stay open. In ui mode each path writes as it did.
//
// What is stubbed is the boundary under the paths — the PDP, the project and environment resolution,
// the component writers and the design write — and the database, a fake whose projects read answers
// the mode each case sets. tests/lib/management-mode/write-path-census.test.ts covers the paths this
// file does not drive (add-ons, BYO charts and IaC, promotions, the MCP design tool) structurally.

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const state = vi.hoisted(() => ({
	/** The projects row the gate reads. */
	modeRow: null as unknown,
	/** Tables the fake transaction deleted from and inserted into. */
	deleted: [] as unknown[],
	inserted: [] as unknown[],
}));

vi.mock("@/lib/db", () => {
	/** A transaction whose reads answer the mode row and whose writes are recorded. */
	const fakeTx = () => {
		const chain = {
			from: () => chain,
			leftJoin: () => chain,
			where: () => chain,
			limit: async () => (state.modeRow ? [state.modeRow] : []),
		};
		return {
			select: () => chain,
			delete: (table: unknown) => ({
				where: async () => {
					state.deleted.push(table);
				},
			}),
			insert: (table: unknown) => ({
				values: async () => {
					state.inserted.push(table);
				},
			}),
		};
	};
	return {
		withActorScope: vi.fn(async (_actor: unknown, fn: (tx: unknown) => Promise<unknown>) => fn(fakeTx())),
	};
});

const ACTOR = { userId: "u-1", orgId: "org-1", credential: "session" };

/** A component as the writers answer it, in the wire shape the routes check. */
const COMPONENT = {
	kind: "databases",
	id: "33333333-3333-4333-8333-333333333333",
	name: "db",
	status: "PENDING",
	cloud_identity_id: "44444444-4444-4444-8444-444444444444",
	config: {},
	updated_at: "2026-12-01T00:00:00.000Z",
};

vi.mock("@/lib/authz/guard", () => ({
	authorize: vi.fn(async () => ACTOR),
	authorizeCli: vi.fn(async () => ({ actor: ACTOR, credential: "session", orgScope: ["org-1"] })),
	currentActor: vi.fn(async () => ACTOR),
}));
vi.mock("@/lib/authz/actor-context", () => ({
	runWithActor: vi.fn((_actor: unknown, fn: () => unknown) => fn()),
}));
vi.mock("@/lib/cli/project-access", () => ({
	resolveCliProjectAuthorized: vi.fn(async () => ({ id: PROJECT })),
}));
vi.mock("@/lib/cli/resolve-project", () => ({
	resolveCliWriteEnvironment: vi.fn(async () => ({ ok: true, id: ENV, name: "prod" })),
}));
vi.mock("@/app/server/actions/resolve", () => ({
	resolveActiveEnvironmentId: vi.fn(async () => ENV),
}));
vi.mock("@/app/server/actions/projects", () => ({
	updateProjectDesign: vi.fn(async () => ({ success: true })),
	getProjectAsFormData: vi.fn(async () => ({ formData: null, provider: "aws" })),
	tryProvisionProject: vi.fn(async () => ({ ok: true, jobId: "job-1" })),
	tryDestroyProject: vi.fn(),
	tryPlanProject: vi.fn(),
	tryQueueDriftDetection: vi.fn(),
}));
vi.mock("@/lib/cli/project-components", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/cli/project-components")>()),
	componentIdentityAllowed: vi.fn(async () => true),
	insertProjectComponent: vi.fn(async () => COMPONENT),
	updateProjectComponent: vi.fn(async () => COMPONENT),
	deleteProjectComponent: vi.fn(async () => true),
}));
// The credential and identity guards are their own subjects (tests/actions/staged-changes-credentials).
vi.mock("@/lib/cloud-providers/credential-knob-store", () => ({
	assertDesignStoresNoNewCredentials: vi.fn(async () => {}),
}));
vi.mock("@/lib/cloud-providers/design-identities", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/cloud-providers/design-identities")>()),
	assertDesignIdentitiesUsable: vi.fn(async () => {}),
}));
// The design document's own validation is not what this pins; it accepts the body as given.
vi.mock("@/lib/validations/project-form.schema", async (importOriginal) => {
	const { z } = await import("zod");
	return {
		...(await importOriginal<typeof import("@/lib/validations/project-form.schema")>()),
		projectFormSchema: z.object({}).passthrough(),
		designSaveSchema: z.object({}).passthrough(),
	};
});
vi.mock("@/lib/rpc/procedures/canvas", () => ({ readDestroyTree: vi.fn() }));
// Which staged rows a board write keeps (#8826) is its own subject (tests/lib/proposals/board-staging);
// here the clearing is recorded as the delete from project_changes it is.
vi.mock("@/lib/proposals/board-staging", async () => {
	const { projectChanges: table } = await import("@/lib/db/schema");
	return {
		clearBoardStaging: vi.fn(async () => {
			state.deleted.push(table);
		}),
	};
});

import { POST as designPost } from "@/app/api/cli/projects/[id]/design/route";
import { DELETE as namedDelete, PATCH as namedPatch } from "@/app/api/cli/projects/[id]/components/[kind]/[name]/route";
import { DELETE as kindDelete, POST as kindPost } from "@/app/api/cli/projects/[id]/components/[kind]/route";
import { deployDesignAction, discardStagedDesignAction, saveDesignAction } from "@/app/server/actions/canvas-writes";
import { stageChanges } from "@/app/server/actions/staged-changes";
import { buildDefaultFormValues } from "@/components/design-project/source-project";
import { tryProvisionProject, updateProjectDesign } from "@/app/server/actions/projects";
import { deleteProjectComponent, insertProjectComponent, updateProjectComponent } from "@/lib/cli/project-components";
import { projectChanges } from "@/lib/db/schema";
import { GIT_MANAGED_REFUSAL_CODE } from "@/lib/management-mode/refusal";

const PROJECT = "11111111-1111-4111-8111-111111111111";
const ENV = "22222222-2222-4222-8222-222222222222";
const SHA = "0123456789abcdef0123456789abcdef01234567";

const UI = { mode: "ui", branch: null, path: null, lastSyncedSha: null, repo: null };
const GIT = { mode: "git", branch: "main", path: "alethia.yaml", lastSyncedSha: SHA, repo: "acme/infra" };

/** A design the canvas or the CLI would send: the canvas's own default form. */
const DESIGN = buildDefaultFormValues();

/** A CLI request to `path` under the project, with an optional JSON body. */
function cliRequest(path: string, method: string, body?: unknown): Request {
	return new Request(`https://console.local/api/cli/projects/${PROJECT}${path}`, {
		method,
		body: body === undefined ? undefined : JSON.stringify(body),
	});
}

const params = <T extends object>(p: T) => ({ params: Promise.resolve({ id: PROJECT, ...p }) });

/** The routes and actions that write the component tables, each called the way its client calls it. */
const WRITES: { name: string; call: () => Promise<unknown>; writer: () => unknown }[] = [
	{
		name: "CLI design apply",
		call: () => designPost(cliRequest("/design", "POST", DESIGN), params({})),
		writer: () => updateProjectDesign,
	},
	{
		name: "CLI component add",
		call: () => kindPost(cliRequest("/components/databases", "POST", { name: "db", fields: {} }), params({ kind: "databases" })),
		writer: () => insertProjectComponent,
	},
	{
		name: "CLI singleton remove",
		call: () => kindDelete(cliRequest("/components/network", "DELETE"), params({ kind: "network" })),
		writer: () => deleteProjectComponent,
	},
	{
		name: "CLI component update",
		call: () =>
			namedPatch(
				cliRequest("/components/databases/db", "PATCH", { fields: { max_capacity: 8 } }),
				params({ kind: "databases", name: "db" }),
			),
		writer: () => updateProjectComponent,
	},
	{
		name: "CLI component remove",
		call: () => namedDelete(cliRequest("/components/databases/db", "DELETE"), params({ kind: "databases", name: "db" })),
		writer: () => deleteProjectComponent,
	},
];

beforeEach(() => {
	vi.clearAllMocks();
	state.modeRow = UI;
	state.deleted = [];
	state.inserted = [];
});

describe("a git-managed project refuses every component write", () => {
	for (const path of WRITES) {
		it(`${path.name}: 409 git_managed, nothing written`, async () => {
			state.modeRow = GIT;
			const res = await path.call();
			if (!(res instanceof Response)) throw new Error("want a Response");
			expect(res.status).toBe(409);
			expect(await res.json()).toEqual({
				error: expect.stringContaining("alethia.yaml on acme/infra@main"),
				code: GIT_MANAGED_REFUSAL_CODE,
			});
			expect(path.writer()).not.toHaveBeenCalled();
		});
	}

	it("canvas save: a conflict with the git_managed code; the design is not written, the staged rows stay", async () => {
		state.modeRow = GIT;
		const result = await saveDesignAction({ projectId: PROJECT, environmentId: ENV, design: DESIGN });
		expect(result).toMatchObject({ ok: false, error: { kind: "conflict", code: GIT_MANAGED_REFUSAL_CODE } });
		expect(updateProjectDesign).not.toHaveBeenCalled();
		expect(state.deleted).toEqual([]);
	});

	it("canvas deploy: refused before the design is written or a deploy is queued", async () => {
		state.modeRow = GIT;
		const result = await deployDesignAction({ projectId: PROJECT, environmentId: ENV, design: DESIGN });
		expect(result).toMatchObject({ ok: false, error: { kind: "conflict", code: GIT_MANAGED_REFUSAL_CODE } });
		expect(updateProjectDesign).not.toHaveBeenCalled();
		expect(tryProvisionProject).not.toHaveBeenCalled();
	});
});

describe("a git-managed project still accepts staged rows", () => {
	it("CLI apply --stage stages the change", async () => {
		state.modeRow = GIT;
		const res = await designPost(cliRequest("/design?stage", "POST", DESIGN), params({}));
		expect(res.status).toBe(200);
		expect(await res.json()).toMatchObject({ ok: true, mode: "staged" });
		expect(updateProjectDesign).not.toHaveBeenCalled();
	});

	it("stageChanges writes project_changes and nothing else", async () => {
		state.modeRow = GIT;
		await stageChanges(PROJECT, ENV, DESIGN);
		expect(state.deleted).toEqual([projectChanges]);
		expect(state.inserted.every((t) => t === projectChanges)).toBe(true);
	});

	it("CLI apply --dry_run answers the diff and writes nothing", async () => {
		state.modeRow = GIT;
		const res = await designPost(cliRequest("/design?dry_run", "POST", DESIGN), params({}));
		expect(res.status).toBe(200);
		expect(await res.json()).toMatchObject({ ok: true, mode: "dry-run" });
		expect(updateProjectDesign).not.toHaveBeenCalled();
	});

	it("canvas discard clears the staged rows", async () => {
		state.modeRow = GIT;
		const result = await discardStagedDesignAction({ projectId: PROJECT, environmentId: ENV });
		expect(result).toEqual({ ok: true, data: { environmentId: ENV } });
		expect(state.deleted).toEqual([projectChanges]);
	});
});

describe("a UI-managed project writes as before", () => {
	for (const path of WRITES) {
		it(`${path.name}: written`, async () => {
			const res = await path.call();
			if (!(res instanceof Response)) throw new Error("want a Response");
			expect(res.status).toBeLessThan(300);
			expect(path.writer()).toHaveBeenCalledTimes(1);
		});
	}

	it("canvas save writes the design and clears the staged rows", async () => {
		const result = await saveDesignAction({ projectId: PROJECT, environmentId: ENV, design: DESIGN });
		expect(result).toEqual({ ok: true, data: { environmentId: ENV } });
		// The dock names its surface, so the Design history records "console" (#10694).
		expect(updateProjectDesign).toHaveBeenCalledWith(PROJECT, ENV, DESIGN, { surface: "console" });
		expect(state.deleted).toEqual([projectChanges]);
	});

	it("canvas deploy writes the design, then queues the deploy", async () => {
		const result = await deployDesignAction({ projectId: PROJECT, environmentId: ENV, design: DESIGN });
		expect(result).toEqual({ ok: true, data: { environmentId: ENV, jobId: "job-1" } });
		expect(updateProjectDesign).toHaveBeenCalledTimes(1);
	});
});
