// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// @vitest-environment node

// Who may redeem (app/server/actions/gifts.ts `redeemPlanCode`): a person in a browser session, for
// the ACTIVE organization, who is an active owner or admin of it. The redemption itself
// (lib/gifts/redeem.ts) is mocked; what is asserted is the gate in front of it, and that the
// organization comes from the actor — never from the input.
//
// And `discardChooserOrganization` (#8080): the chooser's just-created organization is removed after
// a refused redemption only when it is the active one and still empty with the caller its sole owner,
// and the removal goes through better-auth's own delete.

import { beforeEach, describe, expect, it, vi } from "vitest";

const { rows, handler } = vi.hoisted(() => ({
	rows: [] as unknown[][],
	handler: vi.fn(async (_req: Request) => new Response("{}", { status: 200 })),
}));

vi.mock("@/lib/authz/guard", () => ({ authorize: vi.fn(), authorizeRead: vi.fn(), currentActor: vi.fn() }));
vi.mock("@/lib/billing/config", () => ({ deploymentMode: vi.fn(() => "hosted") }));
vi.mock("@/lib/gifts/redeem", () => ({ redeemCode: vi.fn(async () => ({ ok: false, reason: "invalid_code" })) }));
vi.mock("@/lib/auth", () => ({ auth: { options: { baseURL: "https://app.test" }, handler } }));
vi.mock("next/headers", () => ({ headers: async () => new Headers({ cookie: "session=1" }) }));
vi.mock("@/lib/authz/activity", () => ({ recordActivity: vi.fn() }));
vi.mock("@/lib/gifts/discard-new-org", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/gifts/discard-new-org")>()),
	readOrgEmptiness: vi.fn(),
}));
vi.mock("@/lib/db", () => {
	const chain = {
		from: () => chain,
		where: () => chain,
		limit: async () => rows.shift() ?? [],
	};
	return { getServiceDb: () => ({ select: () => chain }) };
});

import { discardChooserOrganization, redeemPlanCode } from "@/app/server/actions/gifts";
import { recordActivity } from "@/lib/authz/activity";
import { type OrgEmptinessFacts, readOrgEmptiness } from "@/lib/gifts/discard-new-org";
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

/** An organization the caller created a minute ago and is alone in. */
function emptyOrg(over: Partial<OrgEmptinessFacts> = {}): OrgEmptinessFacts {
	return {
		createdAt: new Date(Date.now() - 60_000),
		members: [{ userId: USER, role: "owner", status: "active" }],
		invitations: 0,
		projects: 0,
		credits: 0,
		payments: 0,
		billing: { plan: "community", stripeSubscriptionId: null, paddleSubscriptionId: null },
		...over,
	};
}

describe("discardChooserOrganization — removing the chooser's new organization (#8080)", () => {
	it("removes the active organization through better-auth's delete when it is empty and solely owned", async () => {
		vi.mocked(currentActor).mockResolvedValue(actor());
		vi.mocked(readOrgEmptiness).mockResolvedValue(emptyOrg());
		expect(await discardChooserOrganization({ orgId: ORG })).toEqual({ removed: true });
		expect(readOrgEmptiness).toHaveBeenCalledWith(ORG);
		const [request] = handler.mock.calls[0] ?? [];
		expect(request?.url).toBe("https://app.test/api/auth/organization/delete");
		expect(await request?.json()).toEqual({ organizationId: ORG });
		expect(request?.headers.get("cookie")).toBe("session=1");
		expect(recordActivity).toHaveBeenCalledWith(expect.objectContaining({ orgId: ORG }), "destroy", { type: "org", id: ORG });
	});

	it.each([
		["created more than half an hour ago", emptyOrg({ createdAt: new Date(Date.now() - 31 * 60_000) }), "too_old"],
		["gone", emptyOrg({ createdAt: null }), "not_found"],
		["with a second member", emptyOrg({ members: [{ userId: USER, role: "owner", status: "active" }, { userId: "x", role: "member", status: "active" }] }), "not_sole_owner"],
		["owned by someone else", emptyOrg({ members: [{ userId: "x", role: "owner", status: "active" }] }), "not_sole_owner"],
		["where the caller is an admin", emptyOrg({ members: [{ userId: USER, role: "admin", status: "active" }] }), "not_sole_owner"],
		["where the caller is suspended", emptyOrg({ members: [{ userId: USER, role: "owner", status: "suspended" }] }), "not_sole_owner"],
		["with an invitation", emptyOrg({ invitations: 1 }), "has_invitations"],
		["with a project", emptyOrg({ projects: 1 }), "has_projects"],
		["with plan credit", emptyOrg({ credits: 1 }), "has_credits"],
		["with a payment record", emptyOrg({ payments: 1 }), "has_billing"],
		["on a paid plan", emptyOrg({ billing: { plan: "team", stripeSubscriptionId: null, paddleSubscriptionId: null } }), "has_billing"],
		["with a subscription", emptyOrg({ billing: { plan: "community", stripeSubscriptionId: null, paddleSubscriptionId: "sub_1" } }), "has_billing"],
	])("leaves an organization %s alone", async (_case, facts, reason) => {
		vi.mocked(currentActor).mockResolvedValue(actor());
		vi.mocked(readOrgEmptiness).mockResolvedValue(facts);
		expect(await discardChooserOrganization({ orgId: ORG })).toEqual({ removed: false, reason });
		expect(handler).not.toHaveBeenCalled();
	});

	it("removes nothing but the active organization", async () => {
		vi.mocked(currentActor).mockResolvedValue(actor());
		expect(await discardChooserOrganization({ orgId: "33333333-3333-4333-8333-333333333333" })).toEqual({
			removed: false,
			reason: "not_active_org",
		});
		vi.mocked(currentActor).mockResolvedValue(actor({ orgId: USER }));
		expect(await discardChooserOrganization({ orgId: USER })).toEqual({ removed: false, reason: "not_active_org" });
		expect(readOrgEmptiness).not.toHaveBeenCalled();
		expect(handler).not.toHaveBeenCalled();
	});

	it("refuses a credential that is not a person in a browser, and malformed input", async () => {
		vi.mocked(currentActor).mockResolvedValue(actor({ credential: "cli_session" }));
		expect(await discardChooserOrganization({ orgId: ORG })).toEqual({ removed: false, reason: "not_signed_in_browser" });
		vi.mocked(currentActor).mockResolvedValue(actor());
		expect(await discardChooserOrganization({ orgId: "nope" })).toEqual({ removed: false, reason: "invalid_input" });
		expect(handler).not.toHaveBeenCalled();
	});

	it("says so when better-auth refuses the delete, and records nothing", async () => {
		vi.mocked(currentActor).mockResolvedValue(actor());
		vi.mocked(readOrgEmptiness).mockResolvedValue(emptyOrg());
		handler.mockResolvedValueOnce(new Response("{}", { status: 403 }));
		expect(await discardChooserOrganization({ orgId: ORG })).toEqual({ removed: false, reason: "delete_refused" });
		expect(recordActivity).not.toHaveBeenCalled();
	});
});
