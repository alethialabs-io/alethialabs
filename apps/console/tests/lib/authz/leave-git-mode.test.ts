// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// `project:leave_git_mode` (#8500): the PDP verb for taking a project out of git mode (git → ui,
// spec git-app-pr-loop.md §4.3). It replaced `org:manage_agents`, which #8493 used as a stand-in for
// "org owner" and which coupled leaving git to the org's agent policy. These pin the registry half:
// it is a real project permission, the built-in owner alone holds it, a custom role can carry it,
// and the generated ReBAC model checks it per project. The switch's own gate is pinned in
// tests/lib/management-mode/switch.test.ts, and the real PDP's answer per role in
// tests/integration/leave-git-mode-authz.test.ts.

import { describe, expect, it } from "vitest";
import { AGENT_SCOPES } from "@/lib/approvals/types";
import { toCheck } from "@/lib/authz/fga-mapping";
import { buildAuthorizationModel } from "@/lib/authz/fga-model";
import { BUILT_IN_ROLE_DESCRIPTIONS, BUILT_IN_ROLES, isPermissionKey, PERMISSIONS } from "@/lib/authz/registry";
import { requiredScopes } from "@/lib/authz/scope-ceiling";

/** The keys a built-in role carries, with owner's "*" expanded to every permission. */
function keysOf(role: keyof typeof BUILT_IN_ROLES): string[] {
	const keys = BUILT_IN_ROLES[role];
	return keys === "*" ? PERMISSIONS.map((p) => p.key) : keys;
}

describe("project:leave_git_mode (#8500)", () => {
	it("is a real permission on the project, described in plain English", () => {
		expect(isPermissionKey("project:leave_git_mode")).toBe(true);
		const def = PERMISSIONS.find((p) => p.key === "project:leave_git_mode");
		expect(def).toMatchObject({ resource: "project", action: "leave_git_mode" });
		expect(def?.description).toMatch(/^Switch a project from git back to the console/);
	});

	it("falls to the owner role only among the built-in roles", () => {
		expect(keysOf("owner")).toContain("project:leave_git_mode");
		expect(keysOf("admin")).not.toContain("project:leave_git_mode");
		expect(keysOf("operator")).not.toContain("project:leave_git_mode");
		expect(keysOf("viewer")).not.toContain("project:leave_git_mode");
		expect(BUILT_IN_ROLE_DESCRIPTIONS.admin).toMatch(/git/);
	});

	it("leaves admin's other project permissions, and its exclusion of agent policy, as they were", () => {
		const admin = keysOf("admin");
		for (const action of ["view", "create", "edit", "plan", "deploy", "destroy", "audit"]) {
			expect(admin).toContain(`project:${action}`);
		}
		expect(admin).not.toContain("org:manage_agents");
		expect(admin.some((k) => k.startsWith("billing:"))).toBe(false);
	});

	it("is administration: a scope-limited credential needs every scope to use it", () => {
		expect(requiredScopes("leave_git_mode", "project")).toEqual(AGENT_SCOPES);
	});

	it("is checked per project in the ReBAC model, and as an org capability without an id", () => {
		expect(toCheck("project", "leave_git_mode", { orgId: "o-1", id: "p-1" })).toEqual({
			object: "project:p-1",
			relation: "can_leave_git_mode",
		});
		expect(toCheck("project", "leave_git_mode", { orgId: "o-1" })).toEqual({
			object: "org:o-1",
			relation: "project_leave_git_mode",
		});
		const model = buildAuthorizationModel();
		const org = model.type_definitions.find((t) => t.type === "org");
		const project = model.type_definitions.find((t) => t.type === "project");
		expect(org?.relations).toHaveProperty("project_leave_git_mode");
		expect(project?.relations).toHaveProperty("can_leave_git_mode");
		expect(project?.relations).toHaveProperty("perm_leave_git_mode");
	});
});
