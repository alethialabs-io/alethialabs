// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Integration: createProjectFromRequest (lib/projects/create.ts) against real Postgres, on the
// RLS-enforced app connection it runs on in production. What a mock cannot show:
//   · two creates with one key, at once, make ONE project: `projects_org_id_create_key` makes the
//     second insert wait for the first transaction and then fail, and the loser is answered from the
//     winner — the same project for the same request, a refusal for another;
//   · the project and its CREATED row commit together or not at all.

import { randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const audit = vi.hoisted(() => ({ fail: false }));
vi.mock("@/lib/projects/created-audit", async (importOriginal) => {
	const real = await importOriginal<typeof import("@/lib/projects/created-audit")>();
	return {
		...real,
		recordProjectCreated: async (...args: Parameters<typeof real.recordProjectCreated>) => {
			if (audit.fail) throw new Error("audit insert refused");
			return real.recordProjectCreated(...args);
		},
	};
});

import { getServiceDb, withScope } from "@/lib/db";
import { auditLog, projects, resourceHierarchy } from "@/lib/db/schema";
import { CreateKeyReusedError, createProjectFromRequest, type CreateKey } from "@/lib/projects/create";
import { CreateKeyTakenError, insertProjectWithDefaultFabric } from "@/lib/queries/projects";
import type { Actor } from "@/lib/authz/types";
import { APP_ROLE_DISTINCT, describeIfDb } from "./db";

const ORG = randomUUID();
const USER = randomUUID();
const ACTOR: Actor = { userId: USER, orgId: ORG, credential: "agent_oauth", credentialRef: "client-1" };

/** A fresh key and request digest. */
function freshKey(): CreateKey {
	const hex = () => randomUUID().replace(/-/g, "").repeat(2);
	return { keySha256: hex(), requestSha256: hex() };
}

/** One create of `name` with `key`. */
function create(name: string, key?: CreateKey) {
	return createProjectFromRequest(ACTOR, {
		surface: "mcp",
		project: { project_name: name, environment_stage: "development", region: "eu-west-1", iac_version: "1.11.4" },
		key,
	});
}

/** The org's projects named `name`. */
async function projectsNamed(name: string) {
	return getServiceDb()
		.select({ id: projects.id })
		.from(projects)
		.where(and(eq(projects.org_id, ORG), eq(projects.project_name, name)));
}

// The app role is what makes this the production path; through the BYPASSRLS migration role it would
// not be.
const describeIfAppRole = APP_ROLE_DISTINCT ? describeIfDb : describe.skip;

describeIfAppRole("project create — one key, one project, one CREATED row", () => {
	beforeEach(() => {
		audit.fail = false;
	});

	afterAll(async () => {
		const db = getServiceDb();
		const ids = (await db.select({ id: projects.id }).from(projects).where(eq(projects.org_id, ORG))).map((r) => r.id);
		if (ids.length > 0) {
			await db
				.delete(resourceHierarchy)
				.where(and(eq(resourceHierarchy.child_type, "project"), inArray(resourceHierarchy.child_id, ids)));
		}
		// The project's environments, Fabrics and audit rows go with it (ON DELETE CASCADE).
		await db.delete(projects).where(eq(projects.org_id, ORG));
	});

	it("answers two identical creates at once with one project", async () => {
		const key = freshKey();
		const [a, b] = await Promise.all([create("twin", key), create("twin", key)]);
		expect(a.project.id).toBe(b.project.id);
		expect([a.kind, b.kind].sort()).toEqual(["created", "replayed"]);
		expect(await projectsNamed("twin")).toHaveLength(1);
	});

	it("answers two creates with one key and different names with one project and one refusal", async () => {
		const key = freshKey();
		const results = await Promise.allSettled([create("billing", key), create("payments", { ...key, requestSha256: freshKey().requestSha256 })]);
		const made = results.filter((r) => r.status === "fulfilled");
		const refused = results.filter((r) => r.status === "rejected");
		expect(made).toHaveLength(1);
		expect(refused).toHaveLength(1);
		expect(refused[0]?.status === "rejected" && refused[0].reason).toBeInstanceOf(CreateKeyReusedError);
		expect((await projectsNamed("billing")).length + (await projectsNamed("payments")).length).toBe(1);
	});

	it("refuses a second insert that claims a key the org already holds, as CreateKeyTakenError", async () => {
		const key = freshKey();
		await create("first-holder", key);
		await expect(
			withScope({ ownerId: USER, orgId: ORG }, (tx) =>
				insertProjectWithDefaultFabric(tx, {
					project_name: "second-holder",
					region: "eu-west-1",
					iac_version: "1.11.4",
					environment_stage: "development",
					owner: USER,
					orgId: ORG,
					createKey: key,
				}),
			),
		).rejects.toBeInstanceOf(CreateKeyTakenError);
		expect(await projectsNamed("second-holder")).toHaveLength(0);
	});

	it("leaves no project when the CREATED row cannot be written", async () => {
		audit.fail = true;
		await expect(create("no-audit")).rejects.toThrow("audit insert refused");
		expect(await projectsNamed("no-audit")).toHaveLength(0);
	});

	it("leaves no CREATED row when the project insert is refused", async () => {
		await create("taken");
		const before = await getServiceDb()
			.select({ id: auditLog.id })
			.from(auditLog)
			.innerJoin(projects, eq(projects.id, auditLog.project_id))
			.where(eq(projects.org_id, ORG));
		await expect(create("taken")).rejects.toThrow(/already exists/);
		const after = await getServiceDb()
			.select({ id: auditLog.id })
			.from(auditLog)
			.innerJoin(projects, eq(projects.id, auditLog.project_id))
			.where(eq(projects.org_id, ORG));
		expect(after).toHaveLength(before.length);
	});
});
