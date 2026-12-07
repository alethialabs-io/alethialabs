// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Mocked-boundary test: `deleteEnvironment` and `deleteProject` ask the ONE blocker list
// (lib/deletion/list.ts, #6927) on confirm, refuse while it is not empty, and delete otherwise. The
// list's own decision is pinned in list.test.ts and blockers.test.ts; here it is a stub, so what is
// under test is the wiring — which target each delete asks about, that the refusal comes before the
// delete, and the shape of the refusal. Seams as in tests/actions/projects.test.ts.

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/authz/guard", () => ({
	authorize: vi.fn(),
	authorizeDeferred: vi.fn(),
	authorizeRead: vi.fn(),
	currentActor: vi.fn(),
}));
vi.mock("@/lib/authz/activity", () => ({
	recordAllowed: vi.fn(),
	recordActivity: vi.fn(),
	enforceDecision: vi.fn(),
}));
vi.mock("@/lib/promotions/org-binding", () => ({ assertProjectInActorOrg: vi.fn() }));
vi.mock("@/lib/db", () => ({ withActorScope: vi.fn(), withScope: vi.fn(), getServiceDb: vi.fn() }));
vi.mock("@/lib/scaler", () => ({ notifyScaler: vi.fn() }));
vi.mock("@/lib/deletion/list", () => ({ listDeleteBlockers: vi.fn() }));
// The keys are the real rule; only the storage removal is a spy (tests/lib/deletion/state-copies.test.ts).
vi.mock("@/lib/deletion/state-copies", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/deletion/state-copies")>()),
	removeStateCopies: vi.fn(async () => undefined),
}));
// The modules below are not this file's subject; they would otherwise load Better Auth here.
vi.mock("@/lib/auth", () => ({ auth: { api: {} } }));
vi.mock("@/lib/jobs/visibility", () => ({ jobVisibleTo: vi.fn() }));
vi.mock("@/lib/scanner/infer", () => ({ inferStack: vi.fn() }));
vi.mock("@/lib/auth/owner", () => ({ requireOwner: vi.fn() }));
vi.mock("@/lib/authz/tuple-sync", () => ({ mirrorHierarchyEdge: vi.fn() }));

import { deleteEnvironment, deleteProject } from "@/app/server/actions/projects";
import { recordAllowed } from "@/lib/authz/activity";
import { authorize, authorizeDeferred, currentActor } from "@/lib/authz/guard";
import { withActorScope } from "@/lib/db";
import type { DeleteBlocker } from "@/lib/deletion/blockers";
import { listDeleteBlockers } from "@/lib/deletion/list";
import { removeStateCopies } from "@/lib/deletion/state-copies";
import { projectEnvironments, projects } from "@/lib/db/schema";

/** Wires a transaction whose environment read answers `rows`; returns the delete spy. */
function seedEnvironment(
	rows: { id: string; name: string; is_default: boolean; project_id?: string; placement_mode?: string }[],
) {
	const deleteSpy = vi.fn<(table: unknown) => void>();
	const chain: Record<string, unknown> = {};
	Object.assign(chain, {
		from: () => chain,
		where: () => chain,
		limit: () => chain,
		then: (resolve: (value: unknown[]) => void) => resolve(rows),
	});
	const tx = {
		select: () => chain,
		delete: (table: unknown) => {
			deleteSpy(table);
			const done = { returning: () => Promise.resolve([{ name: "shop" }]) };
			return { where: () => Object.assign(Promise.resolve([]), done) };
		},
	};
	vi.mocked(withActorScope).mockImplementation(((_actor: unknown, cb: (t: unknown) => unknown) => cb(tx)) as never);
	return { deleteSpy, tx };
}

/** A blocker for `ref`. */
function blocker(ref: string, resolve: DeleteBlocker["resolve"] = ["destroy", "release"]): DeleteBlocker {
	const [projectName, environmentName] = ref.split("/");
	return {
		kind: "environment",
		ref,
		projectId: "p1",
		projectName,
		projectSlug: projectName,
		environmentId: "env-2",
		environmentName,
		status: "FAILED",
		resources: 12,
		cloudIdentityId: "ci-1",
		resolve,
	};
}

beforeEach(() => {
	vi.clearAllMocks();
	const actor = { userId: "user-1", orgId: "org-1", credential: "session" };
	vi.mocked(authorize).mockResolvedValue(actor as never);
	vi.mocked(authorizeDeferred).mockResolvedValue(actor as never);
	vi.mocked(currentActor).mockResolvedValue(actor as never);
});

describe("deleteEnvironment asks the blocker list on confirm", () => {
	it("a blocked environment → conflict with delete_blocked, and the row is kept", async () => {
		const { deleteSpy, tx } = seedEnvironment([{ id: "env-2", name: "qa", is_default: false }]);
		vi.mocked(listDeleteBlockers).mockResolvedValue([blocker("shop/qa")]);
		expect(await deleteEnvironment({ projectId: "p1", environmentId: "env-2" })).toEqual({
			ok: false,
			error: {
				kind: "conflict",
				message: "shop/qa blocks deleting this environment. Destroy or release it first.",
				code: "delete_blocked",
			},
		});
		expect(listDeleteBlockers).toHaveBeenCalledWith(tx, { kind: "environment", projectId: "p1", environmentId: "env-2" });
		expect(deleteSpy).not.toHaveBeenCalled();
		expect(removeStateCopies).not.toHaveBeenCalled();
	});

	it("nothing blocks → the environment is deleted", async () => {
		const { deleteSpy } = seedEnvironment([{ id: "env-2", name: "qa", is_default: false }]);
		vi.mocked(listDeleteBlockers).mockResolvedValue([]);
		expect(await deleteEnvironment({ projectId: "p1", environmentId: "env-2" })).toEqual({
			ok: true,
			data: { name: "qa" },
		});
		expect(deleteSpy).toHaveBeenCalledWith(projectEnvironments);
	});

	it("a deleted dedicated environment's own state copy is removed after the commit (#6927)", async () => {
		seedEnvironment([{ id: "env-2", name: "qa", is_default: false, project_id: "p1", placement_mode: "dedicated" }]);
		vi.mocked(listDeleteBlockers).mockResolvedValue([]);
		expect(await deleteEnvironment({ projectId: "p1", environmentId: "env-2" })).toEqual({ ok: true, data: { name: "qa" } });
		expect(removeStateCopies).toHaveBeenCalledWith(["projects/p1/env-2/tofu.tfstate"]);
	});

	it("a deleted tenant leaves its Fabric's shared state alone", async () => {
		seedEnvironment([{ id: "env-2", name: "qa", is_default: false, project_id: "p1", placement_mode: "namespace" }]);
		vi.mocked(listDeleteBlockers).mockResolvedValue([]);
		expect(await deleteEnvironment({ projectId: "p1", environmentId: "env-2" })).toEqual({ ok: true, data: { name: "qa" } });
		expect(removeStateCopies).not.toHaveBeenCalled();
	});

	it("the default environment is refused as the default, before the list is asked", async () => {
		const { deleteSpy } = seedEnvironment([{ id: "env-1", name: "dev", is_default: true }]);
		expect(await deleteEnvironment({ projectId: "p1", environmentId: "env-1" })).toEqual({
			ok: false,
			error: { kind: "conflict", message: "The project's default environment cannot be deleted." },
		});
		expect(listDeleteBlockers).not.toHaveBeenCalled();
		expect(deleteSpy).not.toHaveBeenCalled();
	});
});

describe("deleteProject asks the blocker list on confirm", () => {
	it("a blocked project → the refusal names what blocks it, nothing is deleted or recorded", async () => {
		const { deleteSpy, tx } = seedEnvironment([]);
		vi.mocked(listDeleteBlockers).mockResolvedValue([blocker("shop/prod"), blocker("shop/staging", ["wait"])]);
		expect(await deleteProject("p1")).toEqual({
			ok: false,
			error:
				"shop/prod, shop/staging block deleting this project. Destroy or release them first. A running job has to finish first.",
		});
		expect(listDeleteBlockers).toHaveBeenCalledWith(tx, { kind: "project", projectId: "p1" });
		expect(deleteSpy).not.toHaveBeenCalled();
		expect(recordAllowed).not.toHaveBeenCalled();
		expect(removeStateCopies).not.toHaveBeenCalled();
	});

	it("nothing blocks → the project is deleted and the deletion recorded", async () => {
		const { deleteSpy } = seedEnvironment([{ id: "env-2", name: "qa", is_default: false, project_id: "p1", placement_mode: "dedicated" }]);
		vi.mocked(listDeleteBlockers).mockResolvedValue([]);
		expect(await deleteProject("p1")).toEqual({ ok: true });
		expect(deleteSpy).toHaveBeenCalledWith(projects);
		expect(recordAllowed).toHaveBeenCalledTimes(1);
		// The project's state objects, read before the cascade, go once it committed (#6927).
		expect(removeStateCopies).toHaveBeenCalledWith(["projects/p1/env-2/tofu.tfstate"]);
	});
});
