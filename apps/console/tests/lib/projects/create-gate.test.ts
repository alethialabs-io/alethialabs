// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The create page asks the PDP before it paints the form: allowed shows the form, a lapsed plan
// shows it read-only, and any other refusal shows who can create a project instead of a form.

import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
	authorizeQuiet: vi.fn(),
	members: [] as Array<{ name: string | null; username: string | null; role: string; status: string }>,
	orgName: "Acme Cloud" as string | null,
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/authz/guard", () => ({
	authorizeQuiet: h.authorizeQuiet,
	currentActor: async () => ({ userId: "u1", orgId: "org-1", credential: "session" }),
}));
vi.mock("@/lib/rpc/procedures/members", () => ({ listOrgMembers: async () => h.members }));
vi.mock("@/lib/db", () => ({
	getServiceDb: () => ({
		select: () => ({
			from: () => ({ where: () => ({ limit: async () => (h.orgName === null ? [] : [{ name: h.orgName }]) }) }),
		}),
	}),
}));

const { readCreateGate, creatorNames } = await import("@/lib/projects/create-gate");
const { ForbiddenError } = await import("@/lib/authz/types");
const { PLAN_LAPSED_READ_ONLY } = await import("@/lib/authz/scope-ceiling");

beforeEach(() => {
	h.authorizeQuiet.mockReset();
	h.orgName = "Acme Cloud";
	h.members = [
		{ name: "Dana Okoye", username: "dana", role: "owner", status: "active" },
		{ name: null, username: "rafael", role: "admin", status: "active" },
		{ name: "Sam Ito", username: "sam", role: "member", status: "active" },
		{ name: "Old Admin", username: "old", role: "admin", status: "suspended" },
	];
});

describe("readCreateGate", () => {
	it("shows the form to a viewer who may create", async () => {
		h.authorizeQuiet.mockResolvedValue({});
		expect(await readCreateGate()).toEqual({ kind: "ok" });
		expect(h.authorizeQuiet).toHaveBeenCalledWith("create", { type: "project" });
	});

	it("shows the form read-only when the plan lapsed", async () => {
		h.authorizeQuiet.mockRejectedValue(new ForbiddenError("create", { type: "project" }, PLAN_LAPSED_READ_ONLY));
		expect(await readCreateGate()).toEqual({ kind: "read_only", orgName: "Acme Cloud" });
	});

	it("names the active owners and admins to a viewer whose role cannot create", async () => {
		h.authorizeQuiet.mockRejectedValue(new ForbiddenError("create", { type: "project" }));
		expect(await readCreateGate()).toEqual({ kind: "forbidden", orgName: "Acme Cloud", creators: ["Dana Okoye", "rafael"] });
	});

	it("rethrows anything that is not a refusal", async () => {
		h.authorizeQuiet.mockRejectedValue(new Error("pdp down"));
		await expect(readCreateGate()).rejects.toThrow("pdp down");
	});
});

describe("creatorNames", () => {
	it("keeps active owners and admins, by name and else by username", () => {
		expect(creatorNames(h.members)).toEqual(["Dana Okoye", "rafael"]);
		expect(creatorNames([])).toEqual([]);
	});
});
