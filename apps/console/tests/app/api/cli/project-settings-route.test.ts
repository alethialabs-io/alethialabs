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

/** What the fake db recorded: the update's values and both predicates. */
const recorded: { set: unknown; where: SQL[] } = { set: null, where: [] };
let rows: Array<{ project_id: string; rescan_on_push: boolean }> = [];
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
	rows = [{ project_id: PROJECT, rescan_on_push: true }];
});

describe("PATCH /api/cli/projects/:id/settings", () => {
	it("turns re-scan on push on, as the caller's org, behind project edit", async () => {
		const res = await PATCH(patch({ rescan_on_push: true }), params);
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ project_id: PROJECT, rescan_on_push: true });
		expect(authorizeCli).toHaveBeenCalledWith(expect.any(Request), "edit", { type: "project" });
		expect(resolveCliProjectAuthorized).toHaveBeenCalledWith(ACTOR, "boutique", "edit");
		expect(recorded.set).toMatchObject({ rescan_on_push: true, updated_at: expect.any(Date) });
		const where = sqlOf(recorded.where[0]);
		expect(where.sql).toContain('"projects"."org_id"');
		expect(where.params).toEqual([PROJECT, "org-a"]);
	});

	it("turns it off with an explicit false", async () => {
		rows = [{ project_id: PROJECT, rescan_on_push: false }];
		const res = await PATCH(patch({ rescan_on_push: false }), params);
		expect(await res.json()).toEqual({ project_id: PROJECT, rescan_on_push: false });
		expect(recorded.set).toMatchObject({ rescan_on_push: false });
	});

	it.each([
		["no body", "not json"],
		["an empty object", {}],
		["a non-boolean", { rescan_on_push: "yes" }],
		["an unknown key", { rescan_on_push: true, other: 1 }],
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
		expect(await res.json()).toEqual({ project_id: PROJECT, rescan_on_push: true });
		expect(authorizeCli).toHaveBeenCalledWith(expect.any(Request), "view", { type: "project" });
		expect(resolveCliProjectAuthorized).toHaveBeenCalledWith(ACTOR, "boutique", "view");
	});

	it("answers 404 when the project is not visible", async () => {
		resolveCliProjectAuthorized.mockResolvedValue(null);
		expect((await GET(new Request("http://x"), params)).status).toBe(404);
	});
});
