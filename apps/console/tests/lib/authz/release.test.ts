// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// `project:release` (#6927): the PDP verb for releasing an environment — Alethia stops managing it
// and destroys nothing. These pin the registry half: it is a real project permission, the built-in
// owner alone holds it, it is not folded into `destroy` (an operator may destroy and may not
// release), and the generated ReBAC model checks it per project.

import { describe, expect, it } from "vitest";
import { toCheck } from "@/lib/authz/fga-mapping";
import { buildAuthorizationModel } from "@/lib/authz/fga-model";
import { BUILT_IN_ROLE_DESCRIPTIONS, BUILT_IN_ROLES, isPermissionKey, PERMISSIONS } from "@/lib/authz/registry";
import { requiredScopes } from "@/lib/authz/scope-ceiling";

/** The keys a built-in role carries, with owner's "*" expanded to every permission. */
function keysOf(role: keyof typeof BUILT_IN_ROLES): string[] {
	const keys = BUILT_IN_ROLES[role];
	return keys === "*" ? PERMISSIONS.map((p) => p.key) : keys;
}

describe("project:release (#6927)", () => {
	it("is a real permission on the project, described in plain English", () => {
		expect(isPermissionKey("project:release")).toBe(true);
		const def = PERMISSIONS.find((p) => p.key === "project:release");
		expect(def).toMatchObject({ resource: "project", action: "release" });
		expect(def?.description).toMatch(/destroys nothing/);
	});

	it("falls to the owner role only among the built-in roles", () => {
		expect(keysOf("owner")).toContain("project:release");
		expect(keysOf("admin")).not.toContain("project:release");
		expect(keysOf("operator")).not.toContain("project:release");
		expect(keysOf("viewer")).not.toContain("project:release");
		expect(BUILT_IN_ROLE_DESCRIPTIONS.admin).toMatch(/releasing environments/);
	});

	it("is not folded into destroy: an operator may destroy and may not release", () => {
		expect(keysOf("operator")).toContain("project:destroy");
		expect(keysOf("operator")).not.toContain("project:release");
		expect(keysOf("admin")).toContain("project:destroy");
	});

	it("is a destroy-class ask: a scope-limited credential needs the destroy scope", () => {
		expect(requiredScopes("release", "project")).toEqual(["destroy"]);
	});

	it("is checked per project in the ReBAC model, and as an org capability without an id", () => {
		expect(toCheck("project", "release", { orgId: "o-1", id: "p-1" })).toEqual({
			object: "project:p-1",
			relation: "can_release",
		});
		expect(toCheck("project", "release", { orgId: "o-1" })).toEqual({
			object: "org:o-1",
			relation: "project_release",
		});
		const model = buildAuthorizationModel();
		const project = model.type_definitions.find((t) => t.type === "project");
		expect(project?.relations).toHaveProperty("can_release");
		expect(project?.relations).toHaveProperty("perm_release");
	});
});

describe("runner:release (#9932)", () => {
	it("is a real permission on the runner, described in plain English", () => {
		expect(isPermissionKey("runner:release")).toBe(true);
		const def = PERMISSIONS.find((p) => p.key === "runner:release");
		expect(def).toMatchObject({ resource: "runner", action: "release" });
		expect(def?.description).toMatch(/destroys nothing/);
	});

	it("falls to the owner role only, and is not folded into destroy", () => {
		expect(keysOf("owner")).toContain("runner:release");
		expect(keysOf("admin")).not.toContain("runner:release");
		expect(keysOf("operator")).not.toContain("runner:release");
		expect(keysOf("viewer")).not.toContain("runner:release");
		expect(keysOf("operator")).toContain("runner:destroy");
		expect(keysOf("admin")).toContain("runner:destroy");
	});

	it("is a destroy-class ask, checked per runner in the ReBAC model", () => {
		expect(requiredScopes("release", "runner")).toEqual(["destroy"]);
		expect(toCheck("runner", "release", { orgId: "o-1", id: "r-1" })).toEqual({ object: "runner:r-1", relation: "can_release" });
		const runner = buildAuthorizationModel().type_definitions.find((t) => t.type === "runner");
		expect(runner?.relations).toHaveProperty("can_release");
	});
});
