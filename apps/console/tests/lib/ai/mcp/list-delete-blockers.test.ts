// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// `list_delete_blockers` (lib/ai/mcp/reads.ts, #8834): the MCP read of what blocks a delete. It is the
// console dialog's own read (`readDeleteBlockers`, lib/rpc/procedures/deletion.ts) — here run for
// real, with only the database, the PDP and the one blocker list stood in — so what is pinned is:
//   - the tenancy wall: another organization's project is `not_found`, and nothing is listed for it;
//   - the PDP's refusal is `forbidden`, and an id the kind needs is asked for, not guessed;
//   - each row carries the dialog's own two sentences and what the caller may do about it, and the
//     answer carries the sentence a delete would be refused with now.

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const h = vi.hoisted(() => ({
	/** The rows the service-role org check finds: empty means "not in the caller's organization". */
	orgRows: [] as { id: string }[],
	listDeleteBlockers: vi.fn(),
	authorizeRead: vi.fn(),
	currentActor: vi.fn(),
	pdpCan: vi.fn(),
}));

vi.mock("@/lib/db", () => {
	const chain = {
		select: () => chain,
		from: () => chain,
		where: () => chain,
		limit: async () => h.orgRows,
	};
	return {
		getServiceDb: () => chain,
		withActorScope: async (_actor: unknown, fn: (tx: unknown) => unknown) => fn("scoped-tx"),
	};
});
vi.mock("@/lib/deletion/list", () => ({ listDeleteBlockers: h.listDeleteBlockers }));
vi.mock("@/lib/authz/guard", () => ({ authorizeRead: h.authorizeRead, currentActor: h.currentActor }));
vi.mock("@/lib/authz", () => ({ getPdp: () => ({ can: h.pdpCan }) }));

import { createReadHandlers, type ReadDeps } from "@/lib/ai/mcp/reads";
import { McpToolRefusal, type HandlerContext } from "@/lib/ai/mcp/served";
import { ForbiddenError } from "@/lib/authz/types";
import { readDeleteBlockers } from "@/lib/rpc/procedures/deletion";

const P = "11111111-1111-4111-8111-111111111111";
const E = "22222222-2222-4222-8222-222222222222";
const R = "33333333-3333-4333-8333-333333333333";
const CTX: HandlerContext = {
	actor: { userId: "user-1", orgId: "org-1", credential: "agent_oauth", credentialRef: "client-1" },
	appOrigin: "https://console.example",
};
const ACTOR = CTX.actor;

/** The read handlers with only `deleteBlockers` wired — to the console dialog's real read. */
function tool() {
	const deps: Pick<ReadDeps, "deleteBlockers"> = { deleteBlockers: readDeleteBlockers };
	return createReadHandlers(deps as never).list_delete_blockers;
}

/** An ACTIVE environment holding resources: the dialog's commonest row. */
const ACTIVE = {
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
};

/** A runner Alethia deployed, still holding resources. */
const RUNNER = {
	kind: "runner",
	ref: "eu-runner",
	runnerId: R,
	runnerName: "eu-runner",
	resources: 3,
	cloudIdentityId: null,
	resolve: ["destroy", "release"],
};

beforeEach(() => {
	vi.clearAllMocks();
	h.orgRows = [{ id: P }];
	h.currentActor.mockResolvedValue(ACTOR);
	h.authorizeRead.mockResolvedValue(ACTOR);
	h.listDeleteBlockers.mockResolvedValue([]);
	h.pdpCan.mockImplementation(async (_a: unknown, action: string) => ({ allowed: action === "destroy" }));
});

describe("list_delete_blockers — who may read it", () => {
	it("another organization's project is not found, and nothing is listed for it", async () => {
		h.orgRows = [];
		const refusal = await tool().call({ kind: "project", project_id: P }, CTX).catch((e: unknown) => e);
		expect(refusal).toBeInstanceOf(McpToolRefusal);
		expect(refusal).toMatchObject({ code: "not_found" });
		expect(h.authorizeRead).not.toHaveBeenCalled();
		expect(h.listDeleteBlockers).not.toHaveBeenCalled();
	});

	it("another organization's environment is not found the same way", async () => {
		h.orgRows = [];
		await expect(tool().call({ kind: "environment", project_id: P, environment_id: E }, CTX)).rejects.toMatchObject({
			code: "not_found",
		});
		expect(h.listDeleteBlockers).not.toHaveBeenCalled();
	});

	it("a reader the PDP refuses is forbidden, and nothing is listed", async () => {
		h.authorizeRead.mockRejectedValue(new ForbiddenError("view", { type: "project", id: P }));
		await expect(tool().call({ kind: "project", project_id: P }, CTX)).rejects.toMatchObject({ code: "forbidden" });
		expect(h.listDeleteBlockers).not.toHaveBeenCalled();
	});

	it("asks for the id a kind needs, and reads an id that is not one as not found", async () => {
		await expect(tool().call({ kind: "environment", project_id: P }, CTX)).rejects.toMatchObject({ code: "invalid_input" });
		await expect(tool().call({ kind: "cloud_account" }, CTX)).rejects.toMatchObject({ code: "invalid_input" });
		await expect(tool().call({ kind: "project", project_id: "shop" }, CTX)).rejects.toMatchObject({ code: "not_found" });
		expect(h.listDeleteBlockers).not.toHaveBeenCalled();
	});
});

describe("list_delete_blockers — what it answers", () => {
	it("nothing blocks: an empty list, not blocked, no refusal sentence", async () => {
		expect(await tool().call({ kind: "project", project_id: P }, CTX)).toEqual({
			kind: "project",
			subject_id: P,
			blocked: false,
			message: null,
			blockers: [],
		});
		expect(h.listDeleteBlockers).toHaveBeenCalledWith("scoped-tx", { kind: "project", projectId: P });
	});

	it("an environment row carries the dialog's sentences and what the caller may do there", async () => {
		h.listDeleteBlockers.mockResolvedValue([ACTIVE]);
		expect(await tool().call({ kind: "project", project_id: P }, CTX)).toEqual({
			kind: "project",
			subject_id: P,
			blocked: true,
			message: "shop/prod blocks deleting this project. Destroy or release it first.",
			blockers: [
				{
					kind: "environment",
					ref: "shop/prod",
					project_id: P,
					project_name: "shop",
					environment_id: E,
					environment_name: "prod",
					runner_id: null,
					status: "ACTIVE",
					resources: 47,
					resolve: ["destroy", "release"],
					facts: "47 resources",
					reason:
						"This environment is running in your cloud. Deleting would leave it there with nothing in Alethia that names it.",
					may_destroy: true,
					may_release: false,
				},
			],
		});
	});

	it("the organization is the caller's own, and a runner row has no project or permissions", async () => {
		h.listDeleteBlockers.mockResolvedValue([RUNNER]);
		const result = await tool().call({ kind: "organization" }, CTX);
		expect(h.authorizeRead).toHaveBeenCalledWith("view", { type: "org", id: "org-1" });
		expect(result).toMatchObject({
			kind: "organization",
			subject_id: "org-1",
			blocked: true,
			message: "eu-runner blocks deleting this organization. Destroy or release it first.",
			blockers: [
				{
					kind: "runner",
					ref: "eu-runner",
					runner_id: R,
					project_id: null,
					status: null,
					facts: "Runner deployed by Alethia · 3 resources",
					reason: "Alethia deployed this runner and holds its state. Destroy it from Runners, or release it.",
					may_destroy: null,
					may_release: null,
				},
			],
		});
	});
});
