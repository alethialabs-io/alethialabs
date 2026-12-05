// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// EDN-E9-UI (#8656 Q9) — `account.secondFactorRequirements`, the read behind the account dialog's
// "acme requires a second factor" notices: the CALLER's own active memberships (never a user named by
// the input), the personal organization left out, only organizations that require a second factor,
// and only the two policy columns the notices need. A build with no sign-in policy gate enforces
// nothing, so it answers none without a query. The tenancy half (the same answer at every org
// address) is tests/integration/rpc-tenancy/fixtures/account.ts.

import { beforeEach, describe, expect, it, vi } from "vitest";

const USER = "0c8f6a4e-3a0b-4c9e-8a43-5d1f2e9b7c10";

const h = vi.hoisted(() => ({
	gate: true,
	rows: [] as unknown[],
	selected: [] as string[],
	where: null as unknown,
	queried: 0,
}));

vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("@/lib/auth", () => ({ auth: { api: { getSession: vi.fn() } } }));
vi.mock("@/lib/auth/owner", () => ({ getOwnerScope: async () => ({ userId: USER, sessionId: "s", activeOrgId: undefined }) }));
vi.mock("@/lib/enterprise", () => ({ getSignInPolicyGate: () => (h.gate ? () => ({ kind: "ok" }) : null) }));
vi.mock("@/lib/db", () => ({
	getServiceDb: () => {
		h.queried += 1;
		const chain = {
			from: () => chain,
			innerJoin: () => chain,
			where: (w: unknown) => {
				h.where = w;
				return chain;
			},
			orderBy: async () => h.rows,
		};
		return {
			select: (fields: object) => {
				h.selected.push(...Object.keys(fields));
				return chain;
			},
		};
	},
}));

import { readSecondFactorRequirements } from "@/lib/rpc/procedures/account";

beforeEach(() => {
	h.gate = true;
	h.rows = [];
	h.selected = [];
	h.queried = 0;
});

describe("readSecondFactorRequirements", () => {
	it("answers the caller's requiring organizations, with a slug for each", async () => {
		h.rows = [
			{ orgId: "o1", name: "acme", slug: "acme", passkeyOnly: false },
			{ orgId: "o2", name: "vault", slug: null, passkeyOnly: true },
		];
		await expect(readSecondFactorRequirements()).resolves.toEqual({
			requirements: [
				{ orgId: "o1", name: "acme", slug: "acme", passkeyOnly: false },
				{ orgId: "o2", name: "vault", slug: "o2", passkeyOnly: true },
			],
		});
	});

	it("reads only who the organization is and whether it counts only passkeys", async () => {
		await readSecondFactorRequirements();
		expect(h.selected.sort()).toEqual(["name", "orgId", "passkeyOnly", "slug"]);
	});

	it("answers none, without a query, where no sign-in policy gate enforces anything", async () => {
		h.gate = false;
		await expect(readSecondFactorRequirements()).resolves.toEqual({ requirements: [] });
		expect(h.queried).toBe(0);
	});
});
