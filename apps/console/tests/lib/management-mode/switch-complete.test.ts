// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// #8485: the flip of a ui → git switch. It writes the project row only — the mode and the synced
// commit — as the loop's actor, and only while the project is still `ui` with exactly the target that
// was planned; the predicate is asserted by its SQL, so a cancel between the plan and the flip is
// what makes it write nothing.

import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";

const recorded = vi.hoisted(() => {
	const sets: unknown[] = [];
	const wheres: unknown[] = [];
	const scopes: unknown[] = [];
	return { sets, wheres, scopes, returning: [{ id: "p" }] };
});

vi.mock("@/lib/db", () => ({
	withActorScope: vi.fn(async (actor: unknown, fn: (tx: unknown) => Promise<unknown>) => {
		recorded.scopes.push(actor);
		return fn({
			update: () => ({
				set: (values: unknown) => {
					recorded.sets.push(values);
					return {
						where: (w: unknown) => {
							recorded.wheres.push(w);
							return { returning: async () => recorded.returning };
						},
					};
				},
			}),
		});
	}),
}));

import type { Actor } from "@/lib/authz/types";
import { completeSwitchToGit } from "@/lib/management-mode/switch-complete";

const ACTOR: Actor = { userId: "installer", orgId: "org-a", credential: "cli_session" };
const INPUT = { projectId: "p", repoRowId: "repo-row", branch: "main", path: "alethia.yaml", mergeSha: "c".repeat(40) };

/** Whether `w` is a drizzle SQL predicate. */
function isSql(w: unknown): w is SQL {
	return typeof w === "object" && w !== null && "queryChunks" in w;
}

beforeEach(() => {
	recorded.sets.length = 0;
	recorded.wheres.length = 0;
	recorded.scopes.length = 0;
	recorded.returning = [{ id: "p" }];
});

describe("completing a switch to git", () => {
	it("flips the project to git at the merge commit, as the loop's actor, only for the planned target", async () => {
		expect(await completeSwitchToGit(ACTOR, INPUT)).toBe("switched");
		expect(recorded.scopes).toEqual([ACTOR]);
		expect(recorded.sets).toEqual([expect.objectContaining({ management_mode: "git", last_synced_sha: INPUT.mergeSha })]);
		const where = recorded.wheres[0];
		if (!isSql(where)) throw new Error("no predicate recorded");
		const { sql, params } = new PgDialect().sqlToQuery(where);
		for (const column of ["id", "org_id", "management_mode", "design_repo_id", "design_branch", "design_path"]) {
			expect(sql).toContain(`"${column}"`);
		}
		expect(params).toEqual(expect.arrayContaining(["p", "org-a", "ui", "repo-row", "main", "alethia.yaml"]));
	});

	it("answers target_moved when no row matched", async () => {
		recorded.returning = [];
		expect(await completeSwitchToGit(ACTOR, INPUT)).toBe("target_moved");
	});
});
