// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// @vitest-environment node

// Who may redeem (app/server/actions/gifts.ts `redeemPlanCode`): a person in a browser session, for
// the ACTIVE organization, who is an active owner or admin of it. The redemption itself
// (lib/gifts/redeem.ts) is mocked; what is asserted is the gate in front of it, and that the
// organization comes from the actor — never from the input.

import { beforeEach, describe, expect, it, vi } from "vitest";

const { rows } = vi.hoisted(() => ({ rows: [] as unknown[][] }));

vi.mock("@/lib/authz/guard", () => ({ authorize: vi.fn(), authorizeRead: vi.fn(), currentActor: vi.fn() }));
vi.mock("@/lib/billing/config", () => ({ deploymentMode: vi.fn(() => "hosted") }));
vi.mock("@/lib/gifts/redeem", () => ({ redeemCode: vi.fn(async () => ({ ok: false, reason: "invalid_code" })) }));
vi.mock("@/lib/db", () => {
	const chain = {
		from: () => chain,
		where: () => chain,
		limit: async () => rows.shift() ?? [],
	};
	return { getServiceDb: () => ({ select: () => chain }) };
});

import { redeemPlanCode } from "@/app/server/actions/gifts";
import { currentActor } from "@/lib/authz/guard";
import type { Actor } from "@/lib/authz/types";
import { deploymentMode } from "@/lib/billing/config";
import { redeemCode } from "@/lib/gifts/redeem";

const USER = "11111111-1111-4111-8111-111111111111";
const ORG = "22222222-2222-4222-8222-222222222222";
const CODE = "GIFT-00000-00000-00000-00000";

/** A session actor in ORG, overridden by `over`. */
function actor(over: Partial<Actor> = {}): Actor {
	return { userId: USER, orgId: ORG, credential: "session", ...over };
}

beforeEach(() => {
	vi.clearAllMocks();
	rows.length = 0;
	vi.mocked(deploymentMode).mockReturnValue("hosted");
});

describe("redeemPlanCode — the gate", () => {
	it("refuses a credential that is not a person in a browser", async () => {
		vi.mocked(currentActor).mockResolvedValue(actor({ credential: "cli_session" }));
		expect(await redeemPlanCode({ code: CODE })).toEqual({ ok: false, reason: "not_signed_in_browser" });
		expect(redeemCode).not.toHaveBeenCalled();
	});

	it("refuses the personal scope", async () => {
		vi.mocked(currentActor).mockResolvedValue(actor({ orgId: USER }));
		expect(await redeemPlanCode({ code: CODE })).toEqual({ ok: false, reason: "personal_scope" });
	});

	it("refuses malformed input before reading anything", async () => {
		vi.mocked(currentActor).mockResolvedValue(actor());
		expect(await redeemPlanCode({ code: "" })).toEqual({ ok: false, reason: "invalid_input" });
		expect(await redeemPlanCode("GIFT")).toEqual({ ok: false, reason: "invalid_input" });
	});

	it.each([
		["an operator", { role: "operator", status: "active" }],
		["a viewer", { role: "viewer", status: "active" }],
		["a suspended admin", { role: "admin", status: "suspended" }],
	])("refuses %s", async (_who, membership) => {
		vi.mocked(currentActor).mockResolvedValue(actor());
		rows.push([membership]);
		expect(await redeemPlanCode({ code: CODE })).toEqual({ ok: false, reason: "not_owner_or_admin" });
		expect(redeemCode).not.toHaveBeenCalled();
	});

	it("refuses someone who is not a member at all", async () => {
		vi.mocked(currentActor).mockResolvedValue(actor());
		rows.push([]);
		expect(await redeemPlanCode({ code: CODE })).toEqual({ ok: false, reason: "not_owner_or_admin" });
	});

	it("admits an active admin, for the ACTOR's organization, with the account's own email", async () => {
		vi.mocked(currentActor).mockResolvedValue(actor());
		rows.push([{ role: "admin", status: "active" }], [{ email: "ana@example.com", emailVerified: true }]);
		await redeemPlanCode({ code: ` ${CODE} `, orgId: "33333333-3333-4333-8333-333333333333" });
		expect(redeemCode).toHaveBeenCalledWith(
			{ userId: USER, email: "ana@example.com", emailVerified: true, orgId: ORG },
			CODE,
		);
	});

	it("is hosted-only", async () => {
		vi.mocked(currentActor).mockResolvedValue(actor());
		vi.mocked(deploymentMode).mockReturnValue("self-managed");
		await expect(redeemPlanCode({ code: CODE })).rejects.toThrow(/hosted/);
	});
});
