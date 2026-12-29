// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// What the viewer of the setup guide may do about its steps (first-run design 2026-12-29, Δ1). Each
// answer is the question the action's own server path asks: `manage_connectors` for a cloud or a
// repository, and the organization plugin's `invitation: ["create"]` on an ACTIVE member row.

import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ can: vi.fn(), row: null as unknown }));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/authz", () => ({ getPdp: () => ({ can: h.can }) }));

import { membershipMayInvite } from "@/lib/authz/org-access-control";
import type { Actor } from "@/lib/authz/types";
import type { Db } from "@/lib/db";
import { readViewerSetupAccess } from "@/lib/onboarding/viewer-setup-access";

/** A db whose one select answers `h.row`. */
function fakeDb(): Db {
	const chain = {
		from: () => chain,
		leftJoin: () => chain,
		where: () => chain,
		limit: () => Promise.resolve(h.row === null ? [] : [h.row]),
	};
	return { select: () => chain } as unknown as Db;
}

const ACTOR = { userId: "u-1", orgId: "org-1", credential: "session" } as unknown as Actor;

beforeEach(() => {
	h.can.mockReset();
	h.row = null;
});

describe("membershipMayInvite", () => {
	it.each([
		["owner", true],
		["admin", true],
		["operator", false],
		["viewer", false],
		["member", false],
		["viewer,admin", true],
	])("%s may invite: %s", (role, may) => {
		expect(membershipMayInvite(role)).toBe(may);
	});
});

describe("readViewerSetupAccess", () => {
	it("asks the PDP the connectors question, and names the role in the console's words", async () => {
		h.can.mockResolvedValue({ allowed: false });
		h.row = { name: "Acme Cloud", role: "member", status: "active" };
		const access = await readViewerSetupAccess(fakeDb(), ACTOR);

		expect(h.can).toHaveBeenCalledWith(ACTOR, "manage_connectors", { type: "connector" });
		expect(access).toEqual({
			orgName: "Acme Cloud",
			role: "Viewer",
			may: { connectCloud: false, connectGit: false, invite: false },
		});
	});

	it("lets an active admin invite, and not a suspended one", async () => {
		h.can.mockResolvedValue({ allowed: true });
		h.row = { name: "Acme Cloud", role: "admin", status: "active" };
		expect((await readViewerSetupAccess(fakeDb(), ACTOR)).may).toEqual({ connectCloud: true, connectGit: true, invite: true });

		h.row = { name: "Acme Cloud", role: "admin", status: "suspended" };
		expect((await readViewerSetupAccess(fakeDb(), ACTOR)).may.invite).toBe(false);
	});
});
