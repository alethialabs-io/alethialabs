// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// GIT-G9b (#6884): which components a moved `alethia.yaml` changed, by COMPONENT IDENTITY.
//   - A reformatted file, a moved comment or a reordered list changes no component.
//   - An added, removed or edited entry changes exactly that entry; a singleton is one component.
//   - A staged row conflicts only with the component it changes; an unreadable file conflicts with all.
//   - The conflict-rows digest moves exactly when a conflicting row is re-staged.

import { describe, expect, it } from "vitest";
import {
	changedComponents,
	componentConflicts,
	conflictRowsDigest,
	fileComponents,
	stagedComponent,
	stagedRowKey,
} from "@/lib/git/change-conflict/identity";
import type { StagedRow } from "@/lib/git/change-pr/overlay";

const PROD = "11111111-1111-4111-8111-111111111111";
const ENVS = [{ id: PROD, name: "prod", is_default: true }];

const BASE = `project: shop
environments:
  - name: prod
    stage: production
    components:
      cluster:
        version: "1.30"
      databases:
        - name: orders
          engine: postgres
        - name: users
          engine: postgres
`;

/** A staged row of `type` named `name` in prod. */
function row(type: string, name: string, payload: Record<string, unknown> = {}): StagedRow {
	return { environment_id: PROD, component_type: type, op: "UPDATE", payload: { name, ...payload } };
}

describe("component identity", () => {
	it("reads each component once, keyed by environment, kind and name", () => {
		expect([...(fileComponents(BASE)?.keys() ?? [])].sort()).toEqual(["prod/cluster", "prod/databases/orders", "prod/databases/users"]);
		expect(fileComponents(null)?.size).toBe(0);
		expect(fileComponents("environments: [ unclosed")).toBeNull();
		expect(fileComponents("environments:\n  - name: prod\n    components:\n      databases:\n        - engine: x\n")).toBeNull();
	});

	it("sees no change in a reformatted, re-commented, reordered file", () => {
		const reformatted = `# the design
project: shop
environments:
  - name: prod
    stage: production
    components:
      databases:
        - {engine: postgres, name: users}
        - name: orders   # orders
          engine: postgres
      cluster: { version: "1.30" }
`;
		expect(changedComponents(BASE, reformatted)).toEqual(new Set());
	});

	it("names exactly the entries added, removed or edited", () => {
		const moved = BASE.replace("        - name: users\n          engine: postgres\n", "        - name: carts\n          engine: mysql\n").replace(
			'version: "1.30"',
			'version: "1.31"',
		);
		expect(changedComponents(BASE, moved)).toEqual(new Set(["prod/cluster", "prod/databases/users", "prod/databases/carts"]));
		expect(changedComponents(BASE, "not: [valid")).toBeNull();
	});
});

describe("staged rows against a move", () => {
	const moved = BASE.replace("        - name: orders\n          engine: postgres\n", "        - name: orders\n          engine: aurora\n");

	it("maps a staged row onto the file identity it changes", () => {
		expect(stagedComponent(row("database", "orders"), ENVS)).toBe("prod/databases/orders");
		expect(stagedComponent({ ...row("cluster", ""), environment_id: null }, ENVS)).toBe("prod/cluster");
		expect(stagedComponent(row("service", "api"), ENVS)).toBeNull();
		expect(stagedComponent({ ...row("database", "orders"), environment_id: "gone" }, ENVS)).toBeNull();
	});

	it("conflicts only where the change and the move touch the same component", () => {
		expect(componentConflicts([row("database", "users", { engine: "mysql" })], ENVS, BASE, moved)).toEqual({ components: [], rowKeys: [] });
		const hit = row("database", "orders", { size: "large" });
		expect(componentConflicts([hit, row("database", "users")], ENVS, BASE, moved)).toEqual({
			components: ["prod/databases/orders"],
			rowKeys: [stagedRowKey(hit)],
		});
	});

	it("reads an unreadable file as a conflict on every staged component", () => {
		// `users` is in both files unchanged: only the unreadable side makes it a conflict.
		for (const unreadable of ["environments: [ unclosed", "environments: 5\n"]) {
			expect(componentConflicts([row("database", "users")], ENVS, BASE, unreadable).components).toEqual(["prod/databases/users"]);
			expect(componentConflicts([row("database", "users")], ENVS, unreadable, BASE).components).toEqual(["prod/databases/users"]);
		}
		expect(componentConflicts([row("database", "users")], ENVS, BASE, BASE).components).toEqual([]);
	});

	it("moves the conflict digest exactly when a conflicting row is re-staged", () => {
		const hit = row("database", "orders", { size: "large" });
		const other = row("database", "users");
		const keys = [stagedRowKey(hit)];
		const before = conflictRowsDigest([hit, other], keys);
		expect(conflictRowsDigest([other, hit], keys)).toBe(before);
		expect(conflictRowsDigest([hit, row("database", "users", { size: "small" })], keys)).toBe(before);
		expect(conflictRowsDigest([row("database", "orders", { size: "medium" }), other], keys)).not.toBe(before);
		expect(conflictRowsDigest([other], keys)).not.toBe(before);
	});
});
