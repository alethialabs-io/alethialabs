// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// GIT-G6 (#6880): the one writer of a git-managed project, and what still may not write it.
//   - The sync commits through the management-mode gate as `sync`, writes every environment through
//     the component write path told it is the sync, and moves `last_synced_sha` — in one transaction.
//   - The same merge commit synced again writes nothing; nor does an older merge over a later one.
//   - In the same git-managed project an `edit` is still refused.
//   - Nothing in lib/git/sync reaches a destroy.

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

/** What each `select` of the fake transaction answers, in order. */
const state: { selects: unknown[][]; updates: Array<Record<string, unknown>> } = { selects: [], updates: [] };

/** A chainable query whose every step returns itself and which resolves to the next queued answer. */
function query(): Record<string, unknown> {
	const rows = state.selects.shift() ?? [];
	const chain: Record<string, unknown> = {};
	for (const m of ["from", "where", "limit", "for", "leftJoin", "innerJoin", "orderBy"]) chain[m] = () => chain;
	chain.then = (resolve: (v: unknown) => unknown) => resolve(rows);
	return chain;
}

/** The fake transaction. */
const tx = {
	select: () => query(),
	update: () => ({
		set: (values: Record<string, unknown>) => ({
			where: async () => {
				state.updates.push(values);
			},
		}),
	}),
};

vi.mock("@/lib/db", () => ({
	withActorScope: vi.fn(async (_actor: unknown, fn: (t: unknown) => Promise<unknown>) => fn(tx)),
	getServiceDb: vi.fn(),
	withScope: vi.fn(),
}));
vi.mock("@/lib/git/pr-loop/candidate-writes", () => ({ applyCandidateWrites: vi.fn(async () => {}) }));

import type { Actor } from "@/lib/authz/types";
import { applyCandidateWrites } from "@/lib/git/pr-loop/candidate-writes";
import { commitSync } from "@/lib/git/sync/writes";
import { assertComponentWritable } from "@/lib/management-mode/gate";
import { GitManagedWriteRefusedError } from "@/lib/management-mode/refusal";

const ACTOR: Actor = { userId: "installer", orgId: "org-a", credential: "cli_session" };
const MERGE = "c".repeat(40);
const OLDER = "9".repeat(40);
const ENV = "11111111-1111-4111-8111-111111111111";
/** The gate's read of a git-managed project. */
const GIT_MODE = [{ mode: "git", branch: "main", path: "alethia.yaml", lastSyncedSha: null, repo: "acme/shop" }];

const input = {
	projectId: "proj-1",
	repoRowId: "repo-row",
	mergeSha: MERGE,
	mergedAt: new Date("2026-12-01T11:59:00Z"),
	environments: [{ environmentId: ENV, writes: [{ action: "update" as const, kind: "cluster", name: "", fields: { node_desired_size: 3 } }] }],
};

beforeEach(() => {
	state.selects = [];
	state.updates = [];
	vi.mocked(applyCandidateWrites).mockClear();
});

describe("committing a sync", () => {
	it("writes every environment as the sync and moves last_synced_sha to the merge commit", async () => {
		state.selects = [[{ lastSyncedSha: null }], GIT_MODE];
		expect(await commitSync(ACTOR, input)).toBe("written");
		expect(applyCandidateWrites).toHaveBeenCalledWith(tx, ACTOR, "proj-1", ENV, input.environments[0].writes, "sync");
		expect(state.updates).toEqual([expect.objectContaining({ last_synced_sha: MERGE })]);
	});

	it("writes nothing for a merge commit it already synced", async () => {
		state.selects = [[{ lastSyncedSha: MERGE }]];
		expect(await commitSync(ACTOR, input)).toBe("already_synced");
		expect(applyCandidateWrites).not.toHaveBeenCalled();
		expect(state.updates).toEqual([]);
	});

	it("never writes an older merge over a later one", async () => {
		state.selects = [[{ lastSyncedSha: OLDER }], [{ id: "later-pr" }]];
		expect(await commitSync(ACTOR, input)).toBe("superseded");
		expect(applyCandidateWrites).not.toHaveBeenCalled();
		expect(state.updates).toEqual([]);
	});

	it("writes over an earlier merge", async () => {
		state.selects = [[{ lastSyncedSha: OLDER }], [], GIT_MODE];
		expect(await commitSync(ACTOR, input)).toBe("written");
		expect(state.updates).toEqual([expect.objectContaining({ last_synced_sha: MERGE })]);
	});

	it("stores nothing when a write is refused", async () => {
		state.selects = [[{ lastSyncedSha: null }], GIT_MODE];
		vi.mocked(applyCandidateWrites).mockRejectedValueOnce(new Error("refused"));
		await expect(commitSync(ACTOR, input)).rejects.toThrow("refused");
		expect(state.updates).toEqual([]);
	});
});

describe("the git-managed project the sync writes", () => {
	it("admits the sync and still refuses an edit", async () => {
		state.selects = [GIT_MODE];
		// @ts-expect-error the fake transaction implements only the reads the gate makes
		await expect(assertComponentWritable(tx, "proj-1", "sync")).resolves.toBeUndefined();
		state.selects = [GIT_MODE];
		// @ts-expect-error the fake transaction implements only the reads the gate makes
		await expect(assertComponentWritable(tx, "proj-1", "edit")).rejects.toBeInstanceOf(GitManagedWriteRefusedError);
	});
});

describe("a merge has no destroy", () => {
	it("no module of lib/git/sync names a destroy path", () => {
		const dir = join(__dirname, "..", "..", "..", "..", "lib", "git", "sync");
		for (const file of readdirSync(dir).filter((f) => f.endsWith(".ts"))) {
			const code = readFileSync(join(dir, file), "utf8")
				.split("\n")
				.filter((line) => !line.trimStart().startsWith("//") && !line.trimStart().startsWith("*"))
				.join("\n");
			const named = /destroyProject|"DESTROY"|operation: "destroy"|destroy: true/.test(code);
			expect({ file, named }).toEqual({ file, named: false });
		}
	});
});
