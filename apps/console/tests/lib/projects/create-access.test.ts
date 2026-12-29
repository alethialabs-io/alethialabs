// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { beforeEach, describe, expect, it, vi } from "vitest";

const { can, rows } = vi.hoisted(() => ({ can: vi.fn(), rows: { org: [] as unknown[], admins: [] as unknown[] } }));

vi.mock("@/lib/authz/guard", () => ({
	currentActor: vi.fn(async () => ({ userId: "u1", orgId: "o1", credential: "session" })),
}));
vi.mock("@/lib/authz", () => ({ getPdp: () => ({ can }) }));
vi.mock("@/lib/db", () => {
	/** A select chain that answers the org-name read or the admin read, by whether it joins. */
	function chain() {
		let joined = false;
		const c = {
			from: () => c,
			innerJoin: () => {
				joined = true;
				return c;
			},
			where: () => c,
			limit: async () => (joined ? rows.admins : rows.org),
		};
		return c;
	}
	return { getServiceDb: () => ({ select: () => chain() }) };
});

import { createAccess } from "@/lib/projects/create-access";

beforeEach(() => {
	can.mockReset();
	rows.org = [{ name: "Acme Cloud" }];
	rows.admins = [
		{ name: "Dana Okoye", username: "dana" },
		{ name: "", username: "rafael" },
	];
});

describe("createAccess", () => {
	it("allows, asking the PDP quietly and reading nothing else", async () => {
		can.mockResolvedValue({ allowed: true });
		await expect(createAccess()).resolves.toEqual({ kind: "allowed" });
		expect(can).toHaveBeenCalledWith(expect.objectContaining({ orgId: "o1" }), "create", { type: "project" });
	});

	it("tells a lapsed plan apart: read-only, with the organization's name", async () => {
		can.mockResolvedValue({ allowed: false, reason: "plan_lapsed_read_only" });
		await expect(createAccess()).resolves.toEqual({ kind: "read_only", orgName: "Acme Cloud" });
	});

	it("names who can create for a role that may not", async () => {
		can.mockResolvedValue({ allowed: false, reason: "no_relation" });
		await expect(createAccess()).resolves.toEqual({
			kind: "forbidden",
			orgName: "Acme Cloud",
			admins: ["Dana Okoye", "rafael"],
		});
	});
});
