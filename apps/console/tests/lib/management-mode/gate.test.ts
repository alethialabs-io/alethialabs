// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// The management-mode gate (lib/management-mode/gate.ts, decision M18): a UI-managed project takes
// every writer, a git-managed one takes only the sync, and the refusal is a `conflict` carrying the
// `git_managed` code and the file that owns the design. The gate is real; the transaction is a fake
// that answers its one read with the row each case sets.

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const state = vi.hoisted(() => ({
	/** What the projects read answers: [] when the project is not visible to the scope. */
	rows: [] as unknown[],
	/** The scopes `withActorScope` was opened with. */
	scopes: [] as unknown[],
}));

/** A transaction whose select chain resolves to `state.rows`, whatever it was asked. */
function fakeTx() {
	const chain = {
		from: () => chain,
		leftJoin: () => chain,
		where: () => chain,
		limit: async () => state.rows,
	};
	return { select: () => chain };
}

vi.mock("@/lib/db", () => ({
	withActorScope: vi.fn(async (actor: unknown, fn: (tx: unknown) => Promise<unknown>) => {
		state.scopes.push(actor);
		return fn(fakeTx());
	}),
}));

import { defineAction } from "@/lib/actions/define-action";
import { ActionRefusal } from "@/lib/actions/result";
import { type Tx, withActorScope } from "@/lib/db";
import {
	assertComponentWritable,
	componentWriteAllowed,
	guardComponentWrite,
	resolveManagementMode,
	toManagementMode,
} from "@/lib/management-mode/gate";
import { GIT_MANAGED_REFUSAL_CODE, GitManagedWriteRefusedError } from "@/lib/management-mode/refusal";
import { z } from "zod";

const PROJECT = "11111111-1111-4111-8111-111111111111";
const SHA = "0123456789abcdef0123456789abcdef01234567";

/** The projects row the gate reads, as the database answers it. */
type ModeRow = Parameters<typeof toManagementMode>[0];
const UI_ROW: ModeRow = { mode: "ui", branch: null, path: null, lastSyncedSha: null, repo: null };
const GIT_ROW: ModeRow = { mode: "git", branch: "main", path: "infra/alethia.yaml", lastSyncedSha: SHA, repo: "acme/infra" };

const ACTOR = { userId: "u-1", orgId: "org-1" };

/** Runs `fn` in the (mocked) actor scope, which hands it the fake transaction. */
function inTx<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
	return withActorScope(ACTOR, fn);
}

beforeEach(() => {
	state.rows = [];
	state.scopes = [];
});

describe("resolveManagementMode", () => {
	it("reads a UI-managed project as ui", async () => {
		state.rows = [UI_ROW];
		expect(await inTx((tx) => resolveManagementMode(tx, PROJECT))).toEqual({ mode: "ui" });
	});

	it("reads a git-managed project with the file that owns its design", async () => {
		state.rows = [GIT_ROW];
		expect(await inTx((tx) => resolveManagementMode(tx, PROJECT))).toEqual({
			mode: "git",
			repo: "acme/infra",
			branch: "main",
			path: "infra/alethia.yaml",
			lastSyncedSha: SHA,
		});
	});

	it("answers null for a project the scope cannot see", async () => {
		expect(await inTx((tx) => resolveManagementMode(tx, PROJECT))).toBeNull();
	});
});

describe("componentWriteAllowed", () => {
	it("lets every writer write a UI-managed project, and only the sync and a candidate a git-managed one", () => {
		const git = toManagementMode(GIT_ROW);
		expect(componentWriteAllowed({ mode: "ui" }, "edit")).toBe(true);
		expect(componentWriteAllowed({ mode: "ui" }, "sync")).toBe(true);
		expect(componentWriteAllowed(git, "edit")).toBe(false);
		expect(componentWriteAllowed(git, "sync")).toBe(true);
		// A pull request's rolled-back candidate design exists for git-managed projects.
		expect(componentWriteAllowed(git, "candidate")).toBe(true);
		expect(componentWriteAllowed({ mode: "ui" }, "candidate")).toBe(true);
		expect(componentWriteAllowed(null, "edit")).toBe(true);
	});

	it("keeps a git row git-managed even if its file columns were missing", () => {
		expect(toManagementMode({ ...GIT_ROW, branch: null, path: null }).mode).toBe("git");
	});
});

describe("assertComponentWritable", () => {
	it("lets an edit through in a UI-managed project — today's behaviour", async () => {
		state.rows = [UI_ROW];
		await expect(inTx((tx) => assertComponentWritable(tx, PROJECT, "edit"))).resolves.toBeUndefined();
	});

	it("refuses an edit in a git-managed project with the typed refusal", async () => {
		state.rows = [GIT_ROW];
		const refused = await inTx((tx) => assertComponentWritable(tx, PROJECT, "edit")).catch((e: unknown) => e);
		expect(refused).toBeInstanceOf(GitManagedWriteRefusedError);
		expect(refused).toBeInstanceOf(ActionRefusal);
		if (!(refused instanceof GitManagedWriteRefusedError)) return;
		expect(refused.kind).toBe("conflict");
		expect(refused.code).toBe(GIT_MANAGED_REFUSAL_CODE);
		expect(refused.message).toContain("infra/alethia.yaml on acme/infra@main");
		expect(refused.message).toContain("pull request");
		expect(refused.message).toContain("Staged changes are still accepted");
	});

	it("lets the sync write a git-managed project", async () => {
		state.rows = [GIT_ROW];
		await expect(inTx((tx) => assertComponentWritable(tx, PROJECT, "sync"))).resolves.toBeUndefined();
	});

	it("lets a rolled-back candidate write a git-managed project", async () => {
		state.rows = [GIT_ROW];
		await expect(inTx((tx) => assertComponentWritable(tx, PROJECT, "candidate"))).resolves.toBeUndefined();
	});

	it("names the branch alone when the scope cannot see the repository row", async () => {
		state.rows = [{ ...GIT_ROW, repo: null }];
		const refused = await inTx((tx) => assertComponentWritable(tx, PROJECT, "edit")).catch((e: unknown) => e);
		expect(refused instanceof Error && refused.message).toContain("on the main branch of its repository");
	});
});

describe("guardComponentWrite", () => {
	it("asks under the actor's own scope", async () => {
		state.rows = [UI_ROW];
		const actor = { userId: "u-1", orgId: "org-1" };
		await guardComponentWrite(actor, PROJECT, "edit");
		expect(state.scopes).toEqual([actor]);
	});

	it("refuses an edit in a git-managed project", async () => {
		state.rows = [GIT_ROW];
		await expect(guardComponentWrite({ userId: "u-1", orgId: "org-1" }, PROJECT, "edit")).rejects.toBeInstanceOf(
			GitManagedWriteRefusedError,
		);
	});
});

describe("the refusal on the mutation contract", () => {
	it("is answered as a conflict with the git_managed code and its sentence", async () => {
		state.rows = [GIT_ROW];
		const action = defineAction({
			input: z.object({}),
			run: async () => guardComponentWrite({ userId: "u-1", orgId: "org-1" }, PROJECT, "edit"),
		});
		const result = await action({});
		expect(result).toMatchObject({ ok: false, error: { kind: "conflict", code: GIT_MANAGED_REFUSAL_CODE } });
	});
});
