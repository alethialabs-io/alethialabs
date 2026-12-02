// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// GET/PATCH /api/cli/projects/:id/settings (GIT-G12, #6887) — what `alethia project update
// --rescan-on-push` calls. The guard and the project resolver are mocked at their boundary, so these
// pin what the route asks of them (the verb, the caller's own org) and what it writes.

import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";

const authorizeCli = vi.fn();
vi.mock("@/lib/authz/guard", () => ({
	authorizeCli: (req: Request, action: string, resource: unknown) => authorizeCli(req, action, resource),
}));
const resolveCliProjectAuthorized = vi.fn();
vi.mock("@/lib/cli/project-access", () => ({
	resolveCliProjectAuthorized: (actor: unknown, id: string, action: string) => resolveCliProjectAuthorized(actor, id, action),
}));

/** The project's environments, as the store answers them (by name). */
const projectEnvironmentRefs = vi.fn();
vi.mock("@/lib/git/pr-loop/plan-environments-store", () => ({
	projectEnvironmentRefs: (projectId: string, orgId: string) => projectEnvironmentRefs(projectId, orgId),
}));

/** What the fake db recorded: the update's values and both predicates. */
const recorded: { set: unknown; where: SQL[] } = { set: null, where: [] };
let rows: Array<{ project_id: string; rescan_on_push: boolean; pr_plan_environments: string[] | null }> = [];
vi.mock("@/lib/db", () => ({
	getServiceDb: () => ({
		select: () => ({
			from: () => ({
				where: (w: SQL) => {
					recorded.where.push(w);
					return { limit: async () => rows };
				},
			}),
		}),
		update: () => ({
			set: (values: unknown) => {
				recorded.set = values;
				return {
					where: (w: SQL) => {
						recorded.where.push(w);
						return { returning: async () => rows };
					},
				};
			},
		}),
	}),
}));

import { GET, PATCH } from "@/app/api/cli/projects/[id]/settings/route";

const ACTOR = { userId: "u-1", orgId: "org-a" };
const STAGING = "55555555-5555-4555-8555-555555555555";
const PROD = "66666666-6666-4666-8666-666666666666";
const ENVS = [
	{ id: PROD, name: "prod" },
	{ id: STAGING, name: "staging" },
];
const PROJECT = "44444444-4444-4444-8444-444444444444";
const dialect = new PgDialect();

/** The SQL text and params of a recorded predicate. */
function sqlOf(w: SQL) {
	return dialect.sqlToQuery(w);
}

/** A PATCH request carrying `body`. */
function patch(body: unknown): Request {
	return new Request("http://x/api/cli/projects/boutique/settings", {
		method: "PATCH",
		body: typeof body === "string" ? body : JSON.stringify(body),
	});
}

const params = { params: Promise.resolve({ id: "boutique" }) };

beforeEach(() => {
	authorizeCli.mockReset().mockResolvedValue({ actor: ACTOR });
	resolveCliProjectAuthorized.mockReset().mockResolvedValue({ id: PROJECT, project_name: "boutique" });
	recorded.set = null;
	recorded.where = [];
	rows = [{ project_id: PROJECT, rescan_on_push: true, pr_plan_environments: null }];
	projectEnvironmentRefs.mockReset().mockResolvedValue(ENVS);
});

describe("PATCH /api/cli/projects/:id/settings", () => {
	it("turns re-scan on push on, as the caller's org, behind project edit", async () => {
		const res = await PATCH(patch({ rescan_on_push: true }), params);
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ project_id: PROJECT, rescan_on_push: true, pr_plan_environments: null });
		expect(authorizeCli).toHaveBeenCalledWith(expect.any(Request), "edit", { type: "project" });
		expect(resolveCliProjectAuthorized).toHaveBeenCalledWith(ACTOR, "boutique", "edit");
		expect(recorded.set).toMatchObject({ rescan_on_push: true, updated_at: expect.any(Date) });
		const where = sqlOf(recorded.where[0]);
		expect(where.sql).toContain('"projects"."org_id"');
		expect(where.params).toEqual([PROJECT, "org-a"]);
	});

	it("turns it off with an explicit false", async () => {
		rows = [{ project_id: PROJECT, rescan_on_push: false, pr_plan_environments: null }];
		const res = await PATCH(patch({ rescan_on_push: false }), params);
		expect(await res.json()).toEqual({ project_id: PROJECT, rescan_on_push: false, pr_plan_environments: null });
		expect(recorded.set).toMatchObject({ rescan_on_push: false });
		expect(recorded.set).not.toHaveProperty("pr_plan_environments");
	});

	it.each([
		["no body", "not json"],
		["an empty object", {}],
		["a non-boolean", { rescan_on_push: "yes" }],
		["an unknown key", { rescan_on_push: true, other: 1 }],
		["an empty environment list", { pr_plan_environments: [] }],
		["a blank environment name", { pr_plan_environments: [" "] }],
		["a keyword other than all", { pr_plan_environments: "none" }],
	])("refuses %s with 400 and writes nothing", async (_label, body) => {
		const res = await PATCH(patch(body), params);
		expect(res.status).toBe(400);
		expect(recorded.set).toBeNull();
	});

	it("answers 404 for a project the caller may not edit, and writes nothing", async () => {
		resolveCliProjectAuthorized.mockResolvedValue(null);
		const res = await PATCH(patch({ rescan_on_push: true }), params);
		expect(res.status).toBe(404);
		expect(recorded.set).toBeNull();
	});

	it("passes the guard's refusal through", async () => {
		authorizeCli.mockResolvedValue({ error: new Response("no", { status: 403 }) });
		const res = await PATCH(patch({ rescan_on_push: true }), params);
		expect(res.status).toBe(403);
		expect(recorded.set).toBeNull();
	});
});

describe("GET /api/cli/projects/:id/settings", () => {
	it("answers the switches behind project view", async () => {
		const res = await GET(new Request("http://x"), params);
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ project_id: PROJECT, rescan_on_push: true, pr_plan_environments: null });
		expect(authorizeCli).toHaveBeenCalledWith(expect.any(Request), "view", { type: "project" });
		expect(resolveCliProjectAuthorized).toHaveBeenCalledWith(ACTOR, "boutique", "view");
	});

	it("answers 404 when the project is not visible", async () => {
		resolveCliProjectAuthorized.mockResolvedValue(null);
		expect((await GET(new Request("http://x"), params)).status).toBe(404);
	});
});

// #8483: which environments plan on a pull request.
describe("PATCH /api/cli/projects/:id/settings — pr_plan_environments", () => {
	it("stores the ids the names resolve to in the caller's project, and answers names", async () => {
		rows = [{ project_id: PROJECT, rescan_on_push: true, pr_plan_environments: [STAGING] }];
		const res = await PATCH(patch({ pr_plan_environments: ["staging"] }), params);
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ project_id: PROJECT, rescan_on_push: true, pr_plan_environments: ["staging"] });
		expect(projectEnvironmentRefs).toHaveBeenCalledWith(PROJECT, "org-a");
		expect(recorded.set).toMatchObject({ pr_plan_environments: [STAGING], updated_at: expect.any(Date) });
		expect(recorded.set).not.toHaveProperty("rescan_on_push");
	});

	it("resets to every changed environment with all", async () => {
		const res = await PATCH(patch({ pr_plan_environments: "all" }), params);
		expect(res.status).toBe(200);
		expect(recorded.set).toMatchObject({ pr_plan_environments: null });
	});

	it("refuses a name the project does not have with a typed reason, and writes nothing", async () => {
		const res = await PATCH(patch({ pr_plan_environments: ["staging", "prd"] }), params);
		expect(res.status).toBe(400);
		const body = await res.json();
		expect(body.code).toBe("unknown_environment");
		expect(body.error).toContain('"prd"');
		expect(body.error).not.toContain('"staging"');
		expect(recorded.set).toBeNull();
	});

	it("changes both switches in one request", async () => {
		const res = await PATCH(patch({ rescan_on_push: false, pr_plan_environments: ["prod", "staging"] }), params);
		expect(res.status).toBe(200);
		expect(recorded.set).toMatchObject({ rescan_on_push: false, pr_plan_environments: [PROD, STAGING] });
	});

	it("does not read the environments of a project the caller may not edit", async () => {
		resolveCliProjectAuthorized.mockResolvedValue(null);
		const res = await PATCH(patch({ pr_plan_environments: ["staging"] }), params);
		expect(res.status).toBe(404);
		expect(projectEnvironmentRefs).not.toHaveBeenCalled();
	});
});

describe("GET /api/cli/projects/:id/settings — pr_plan_environments", () => {
	it("names the stored environments and drops one that was deleted", async () => {
		rows = [{ project_id: PROJECT, rescan_on_push: false, pr_plan_environments: [STAGING, "deleted-env"] }];
		const res = await GET(new Request("http://x"), params);
		expect(await res.json()).toEqual({ project_id: PROJECT, rescan_on_push: false, pr_plan_environments: ["staging"] });
	});
});
