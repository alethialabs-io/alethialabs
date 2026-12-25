// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The read of what blocks a delete (lib/rpc/procedures/deletion.ts, #6927): each target is authorized
// with the READ permission on the thing being deleted before anything is listed, the organization and
// the cloud account are keyed on the ACTOR's organization (never the client's), each list goes through
// a client of the right reach, and the reader is told what they may destroy or release per project.

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/authz/guard", () => ({ authorizeRead: vi.fn(), currentActor: vi.fn() }));
vi.mock("@/lib/promotions/org-binding", () => ({ assertProjectInActorOrg: vi.fn() }));
vi.mock("@/lib/db", () => ({
	getServiceDb: vi.fn(() => "service-db"),
	withActorScope: vi.fn((_actor: unknown, cb: (tx: unknown) => unknown) => cb("scoped-tx")),
}));
vi.mock("@/lib/deletion/list", () => ({ listDeleteBlockers: vi.fn(async () => []) }));
const { pdpCan } = vi.hoisted(() => ({ pdpCan: vi.fn() }));
vi.mock("@/lib/authz", () => ({ getPdp: () => ({ can: pdpCan }) }));

import { authorizeRead, currentActor } from "@/lib/authz/guard";
import { ForbiddenError } from "@/lib/authz/types";
import { listDeleteBlockers } from "@/lib/deletion/list";
import { assertProjectInActorOrg } from "@/lib/promotions/org-binding";
import { readDeleteBlockers } from "@/lib/rpc/procedures/deletion";

const P = "11111111-1111-4111-8111-111111111111";
const E = "22222222-2222-4222-8222-222222222222";
const CI = "33333333-3333-4333-8333-333333333333";
const actor = { userId: "user-1", orgId: "org-1", credential: "session" };

beforeEach(() => {
	vi.clearAllMocks();
	vi.mocked(currentActor).mockResolvedValue(actor as never);
	vi.mocked(authorizeRead).mockResolvedValue(actor as never);
	pdpCan.mockImplementation(async (_a: unknown, action: string) => ({ allowed: action === "destroy" }));
});

describe("readDeleteBlockers", () => {
	it("a project: bound to the org, read-authorized, listed in an owner-scoped transaction", async () => {
		expect(await readDeleteBlockers({ kind: "project", projectId: P })).toEqual({ subjectId: P, blockers: [], may: {}, runnerMay: {} });
		expect(assertProjectInActorOrg).toHaveBeenCalledWith(actor, P);
		expect(authorizeRead).toHaveBeenCalledWith("view", { type: "project", id: P });
		expect(listDeleteBlockers).toHaveBeenCalledWith("scoped-tx", { kind: "project", projectId: P });
	});

	it("an environment: the same, naming the environment", async () => {
		await readDeleteBlockers({ kind: "environment", projectId: P, environmentId: E });
		expect(listDeleteBlockers).toHaveBeenCalledWith("scoped-tx", { kind: "environment", projectId: P, environmentId: E });
	});

	it("the organization is the actor's, on the service client", async () => {
		await readDeleteBlockers({ kind: "organization" });
		expect(authorizeRead).toHaveBeenCalledWith("view", { type: "org", id: "org-1" });
		expect(listDeleteBlockers).toHaveBeenCalledWith("service-db", { kind: "organization", orgId: "org-1" });
	});

	it("the personal workspace has no organization delete to list", async () => {
		vi.mocked(currentActor).mockResolvedValue({ ...actor, orgId: "user-1" } as never);
		await expect(readDeleteBlockers({ kind: "organization" })).rejects.toMatchObject({ kind: "not-found" });
		expect(listDeleteBlockers).not.toHaveBeenCalled();
	});

	it("a cloud account is keyed on the actor's org and the account the PDP allowed", async () => {
		await readDeleteBlockers({ kind: "cloud_account", cloudIdentityId: CI });
		expect(authorizeRead).toHaveBeenCalledWith("view", { type: "cloud_identity", id: CI });
		expect(listDeleteBlockers).toHaveBeenCalledWith("service-db", {
			kind: "cloud_account",
			orgId: "org-1",
			cloudIdentityId: CI,
		});
	});

	it("lists nothing for someone the PDP refuses", async () => {
		vi.mocked(authorizeRead).mockRejectedValue(new ForbiddenError("view", { type: "project", id: P }));
		await expect(readDeleteBlockers({ kind: "project", projectId: P })).rejects.toBeInstanceOf(ForbiddenError);
		expect(listDeleteBlockers).not.toHaveBeenCalled();
	});

	it("tells the reader what they may do per project that holds a blocker — destroy here, not release", async () => {
		vi.mocked(listDeleteBlockers).mockResolvedValueOnce([
			{
				kind: "environment",
				ref: "shop/prod",
				projectId: P,
				projectName: "shop",
				projectSlug: "shop",
				environmentId: E,
				environmentName: "prod",
				status: "ACTIVE",
				resources: 47,
				cloudIdentityId: null,
				resolve: ["destroy", "release"],
			},
		]);
		const view = await readDeleteBlockers({ kind: "project", projectId: P });
		expect(view.may).toEqual({ [P]: { destroy: true, release: false } });
		expect(pdpCan).toHaveBeenCalledWith(actor, "release", { type: "project", id: P });
		expect(view.runnerMay).toEqual({});
	});

	it("tells the reader what they may do per runner that blocks (#9932) — release asked of the runner", async () => {
		const R = "44444444-4444-4444-8444-444444444444";
		pdpCan.mockImplementation(async (_a: unknown, action: string) => ({ allowed: action === "release" }));
		vi.mocked(listDeleteBlockers).mockResolvedValueOnce([
			{
				kind: "runner",
				ref: "eu-runner",
				runnerId: R,
				runnerName: "eu-runner",
				resources: 3,
				cloudIdentityId: null,
				resolve: ["destroy", "release"],
			},
		]);
		const view = await readDeleteBlockers({ kind: "organization" });
		expect(view.runnerMay).toEqual({ [R]: { destroy: false, release: true } });
		expect(view.may).toEqual({});
		expect(pdpCan).toHaveBeenCalledWith(actor, "release", { type: "runner", id: R });
		expect(pdpCan).toHaveBeenCalledWith(actor, "destroy", { type: "runner", id: R });
	});

});
