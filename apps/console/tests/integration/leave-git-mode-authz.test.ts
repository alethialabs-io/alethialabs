// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Integration: who the REAL community PDP (PostgresRbacPDP over the seeded permission/role/
// role_permission rows) lets take a project out of git mode — `project:leave_git_mode` (#8500).
//
// Before #8500 the git → ui switch asked `org:manage_agents`, as a stand-in for "org owner". The
// properties that matter are the ones that stand-in got wrong, so each is asked of the real PDP:
//
//   1. the built-in owner may (the default), and the built-in admin may not;
//   2. a custom role that carries `project:leave_git_mode` may — so the refusals below are not a
//      PDP that refuses everyone;
//   3. a custom role that carries `org:manage_agents` (and `project:edit`) but NOT the new verb may
//      NOT: agent policy no longer implies leaving git;
//   4. a custom role granted on ONE project may leave git on that project and not on another.

import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { PostgresRbacPDP } from "@/lib/authz/postgres-rbac-pdp";
import { BUILTIN_ROLE_IDS } from "@/lib/authz/registry";
import { seedAuthz } from "@/lib/authz/seed";
import type { Actor } from "@/lib/authz/types";
import { getServiceDb } from "@/lib/db";
import { grants, member, organization, projects, resourceHierarchy, role, rolePermission, user } from "@/lib/db/schema";
import { describeIfDb } from "./db";

const ORG = randomUUID();
const OWNER = randomUUID();
const ADMIN = randomUUID();
const LEAVER = randomUUID(); // custom role with project:leave_git_mode, org-wide
const AGENT_POLICY = randomUUID(); // custom role with org:manage_agents + project:edit, NOT the new verb
const SCOPED = randomUUID(); // custom role with project:leave_git_mode, granted on PROJECT only
const USERS = [OWNER, ADMIN, LEAVER, AGENT_POLICY, SCOPED];

const PROJECT = randomUUID();
const OTHER_PROJECT = randomUUID();

const ROLE_LEAVE = randomUUID();
const ROLE_AGENTS = randomUUID();

const pdp = new PostgresRbacPDP();

/** The session actor for `userId` in the fixture org. */
const actorFor = (userId: string): Actor => ({ credential: "session", userId, orgId: ORG });

/** Whether the real PDP lets `userId` take `projectId` out of git mode. */
async function mayLeave(userId: string, projectId: string): Promise<boolean> {
	return (await pdp.can(actorFor(userId), "leave_git_mode", { type: "project", id: projectId })).allowed;
}

/** Inserts a fixture project in the org, with its org edge in the resource hierarchy. */
async function seedProject(id: string): Promise<void> {
	const db = getServiceDb();
	await db.insert(projects).values({
		id,
		user_id: OWNER,
		org_id: ORG,
		project_name: `leave-git-${id.slice(0, 6)}`,
		region: "eu-west-1",
		iac_version: "1.0.0",
	});
	await db.insert(resourceHierarchy).values({ child_type: "project", child_id: id, parent_type: "org", parent_id: ORG });
}

/** Grants `roleId` to `userId`, org-wide or on one project. */
async function grantRole(userId: string, roleId: string, projectId?: string): Promise<void> {
	await getServiceDb()
		.insert(grants)
		.values({
			org_id: ORG,
			principal_type: "user",
			principal_id: userId,
			effect: "allow",
			role_id: roleId,
			resource_type: projectId ? "project" : "org",
			resource_id: projectId ?? null,
		});
}

describeIfDb("project:leave_git_mode — the real PDP's answer per role (#8500)", () => {
	beforeAll(async () => {
		const db = getServiceDb();
		await seedAuthz();
		await db.insert(user).values(USERS.map((id) => ({ id, email: `it-leave-git-${id}@example.test` })));
		await db.insert(organization).values({ id: ORG, name: `leave-git-${ORG.slice(0, 8)}` });
		// Both PDPs grant nothing in a non-personal org to an actor who is not an ACTIVE member (#5472).
		await db.insert(member).values(USERS.map((userId) => ({ organizationId: ORG, userId, role: "viewer" })));
		await seedProject(PROJECT);
		await seedProject(OTHER_PROJECT);
		await db.insert(role).values([
			{ id: ROLE_LEAVE, organization_id: ORG, name: `leave-${ROLE_LEAVE.slice(0, 6)}`, is_builtin: false },
			{ id: ROLE_AGENTS, organization_id: ORG, name: `agents-${ROLE_AGENTS.slice(0, 6)}`, is_builtin: false },
		]);
		await db.insert(rolePermission).values([
			{ role_id: ROLE_LEAVE, permission_key: "project:leave_git_mode" },
			{ role_id: ROLE_AGENTS, permission_key: "org:manage_agents" },
			{ role_id: ROLE_AGENTS, permission_key: "project:edit" },
		]);
		await grantRole(OWNER, BUILTIN_ROLE_IDS.owner);
		await grantRole(ADMIN, BUILTIN_ROLE_IDS.admin);
		await grantRole(LEAVER, ROLE_LEAVE);
		await grantRole(AGENT_POLICY, ROLE_AGENTS);
		await grantRole(SCOPED, ROLE_LEAVE, PROJECT);
	});

	afterAll(async () => {
		const db = getServiceDb();
		await db.delete(grants).where(eq(grants.org_id, ORG));
		await db.delete(rolePermission).where(inArray(rolePermission.role_id, [ROLE_LEAVE, ROLE_AGENTS]));
		await db.delete(role).where(inArray(role.id, [ROLE_LEAVE, ROLE_AGENTS]));
		await db.delete(resourceHierarchy).where(inArray(resourceHierarchy.child_id, [PROJECT, OTHER_PROJECT]));
		await db.delete(projects).where(inArray(projects.id, [PROJECT, OTHER_PROJECT]));
		await db.delete(member).where(eq(member.organizationId, ORG));
		await db.delete(organization).where(eq(organization.id, ORG));
		await db.delete(user).where(inArray(user.id, USERS));
	});

	it("allows the built-in owner", async () => {
		expect(await mayLeave(OWNER, PROJECT)).toBe(true);
	});

	it("refuses the built-in admin, who may still edit the project", async () => {
		expect(await mayLeave(ADMIN, PROJECT)).toBe(false);
		expect((await pdp.can(actorFor(ADMIN), "edit", { type: "project", id: PROJECT })).allowed).toBe(true);
	});

	it("allows a custom role that carries project:leave_git_mode", async () => {
		expect(await mayLeave(LEAVER, PROJECT)).toBe(true);
	});

	it("refuses a custom role that carries org:manage_agents but not project:leave_git_mode", async () => {
		// CONTROL: the role does hold agent policy, so the refusal is about the new verb alone.
		expect((await pdp.can(actorFor(AGENT_POLICY), "manage_agents", { type: "org", id: ORG })).allowed).toBe(true);
		expect(await mayLeave(AGENT_POLICY, PROJECT)).toBe(false);
	});

	it("scopes a per-project grant to that project", async () => {
		expect(await mayLeave(SCOPED, PROJECT)).toBe(true);
		expect(await mayLeave(SCOPED, OTHER_PROJECT)).toBe(false);
	});
});
