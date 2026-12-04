// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// #8485: the management-mode actions bind the project to the addressed org, then ask the PDP for the
// verb each needs (`view` to read, `edit` to change), and only then call the work with that actor. A
// refused retry is a coded refusal on the mutation contract, never a thrown error.

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const db = vi.hoisted(() => ({ getServiceDb: vi.fn() }));
vi.mock("@/lib/db", () => ({ withActorScope: vi.fn(), getServiceDb: db.getServiceDb }));
vi.mock("@/app/server/actions/projects", () => ({
	getProjectAsFormData: vi.fn(),
	planProject: vi.fn(),
	provisionProject: vi.fn(),
}));

const calls = vi.hoisted(() => ({
	authorize: vi.fn(),
	currentActor: vi.fn(),
	assertProjectInActorOrg: vi.fn(),
	readManagementState: vi.fn(),
	startSwitchToGit: vi.fn(),
	cancelSwitchToGit: vi.fn(),
	switchToUi: vi.fn(),
	retrySync: vi.fn(),
}));
vi.mock("@/lib/authz/guard", () => ({ authorize: calls.authorize, currentActor: calls.currentActor }));
vi.mock("@/lib/promotions/org-binding", () => ({ assertProjectInActorOrg: calls.assertProjectInActorOrg }));
vi.mock("@/lib/management-mode/switch", () => ({
	readManagementState: calls.readManagementState,
	startSwitchToGit: calls.startSwitchToGit,
	cancelSwitchToGit: calls.cancelSwitchToGit,
	switchToUi: calls.switchToUi,
}));
vi.mock("@/lib/git/sync/retry", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@/lib/git/sync/retry")>();
	return { ...actual, retrySync: calls.retrySync };
});

import {
	cancelProjectModeSwitch,
	getProjectManagement,
	retrySync,
	setRescanOnPush,
	switchProjectToGit,
	switchProjectToUi,
} from "@/app/server/actions/git/management-mode";

const PROJECT = "5e0c7f5e-1f4a-4c55-9a51-6f5b2c0e9d33";
const REPO = "6e0c7f5e-1f4a-4c55-9a51-6f5b2c0e9d44";
const ACTOR = { userId: "u", orgId: "o", credential: "session" };
const STATE = { project_id: PROJECT, mode: "ui" };

beforeEach(() => {
	for (const fn of Object.values(calls)) fn.mockReset();
	calls.currentActor.mockResolvedValue(ACTOR);
	calls.authorize.mockResolvedValue(ACTOR);
});

describe("the management-mode actions", () => {
	it("reads the state behind project view, bound to the addressed org first", async () => {
		calls.readManagementState.mockResolvedValue(STATE);
		expect(await getProjectManagement({ projectId: PROJECT })).toEqual({ ok: true, data: STATE });
		expect(calls.assertProjectInActorOrg).toHaveBeenCalledWith(ACTOR, PROJECT);
		expect(calls.authorize).toHaveBeenCalledWith("view", { type: "project", id: PROJECT });
		expect(calls.readManagementState).toHaveBeenCalledWith(ACTOR, PROJECT);
	});

	it("starts, cancels and leaves git behind project edit, with the authorized actor", async () => {
		const target = { repoRowId: REPO, branch: "main", path: "alethia.yaml" };
		calls.startSwitchToGit.mockResolvedValue(STATE);
		calls.cancelSwitchToGit.mockResolvedValue({ state: STATE, pull_request: "none", pull_request_number: null });
		calls.switchToUi.mockResolvedValue(STATE);
		expect((await switchProjectToGit({ projectId: PROJECT, target })).ok).toBe(true);
		expect(calls.startSwitchToGit).toHaveBeenCalledWith(ACTOR, PROJECT, target);
		expect((await cancelProjectModeSwitch({ projectId: PROJECT })).ok).toBe(true);
		expect(calls.cancelSwitchToGit).toHaveBeenCalledWith(ACTOR, PROJECT);
		expect((await switchProjectToUi({ projectId: PROJECT, confirm: true })).ok).toBe(true);
		expect(calls.switchToUi).toHaveBeenCalledWith(ACTOR, PROJECT, true);
		for (const call of calls.authorize.mock.calls) expect(call).toEqual(["edit", { type: "project", id: PROJECT }]);
	});

	it("refuses a target outside the allowed shape without starting anything", async () => {
		const result = await switchProjectToGit({ projectId: PROJECT, target: { repoRowId: REPO, branch: "main", path: "../x.yaml" } });
		expect(result.ok).toBe(false);
		expect(calls.authorize).not.toHaveBeenCalled();
		expect(calls.startSwitchToGit).not.toHaveBeenCalled();
	});

	it("retries behind project edit, in the actor's org", async () => {
		const outcome = { ok: true, jobId: "j", created: true, mergeSha: "c".repeat(40), pullRequestNumber: 3, attempt: 1 };
		calls.retrySync.mockResolvedValue(outcome);
		expect(await retrySync({ projectId: PROJECT })).toEqual({ ok: true, data: outcome });
		expect(calls.authorize).toHaveBeenCalledWith("edit", { type: "project", id: PROJECT });
		expect(calls.retrySync).toHaveBeenCalledWith("o", PROJECT);
	});

	it("answers a refused retry as a coded conflict", async () => {
		calls.retrySync.mockResolvedValue({ ok: false, reason: "nothing_failed" });
		const result = await retrySync({ projectId: PROJECT });
		expect(result).toEqual({ ok: false, error: expect.objectContaining({ kind: "conflict", code: "nothing_failed" }) });
	});
});

describe("setRescanOnPush (#6937)", () => {
	/** A service database whose update answers `rows`, recording what was set. */
	function updating(rows: { rescanOnPush: boolean }[]) {
		const set = vi.fn(() => ({ where: () => ({ returning: async () => rows }) }));
		db.getServiceDb.mockReturnValue({ update: () => ({ set }) });
		return set;
	}

	it("writes the opt-in behind project edit, bound to the addressed org first", async () => {
		const set = updating([{ rescanOnPush: true }]);
		expect(await setRescanOnPush({ projectId: PROJECT, enabled: true })).toEqual({ ok: true, data: { rescanOnPush: true } });
		expect(calls.assertProjectInActorOrg).toHaveBeenCalledWith(ACTOR, PROJECT);
		expect(calls.authorize).toHaveBeenCalledWith("edit", { type: "project", id: PROJECT });
		expect(set).toHaveBeenCalledWith(expect.objectContaining({ rescan_on_push: true }));
	});

	it("a project the update does not find is a not-found refusal", async () => {
		updating([]);
		const result = await setRescanOnPush({ projectId: PROJECT, enabled: false });
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.error.kind).toBe("not-found");
	});

	it("refuses a malformed input before anything is asked", async () => {
		expect((await setRescanOnPush({ projectId: "nope", enabled: true })).ok).toBe(false);
		expect(calls.authorize).not.toHaveBeenCalled();
	});
});
