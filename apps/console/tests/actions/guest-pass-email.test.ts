// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// @vitest-environment node

// "Email it" (app/server/actions/guest-pass-email.ts): the gate, the issue, the send — and that a
// send that fails gives the pass back, so a failed email does not spend one of the month's passes.

import { beforeEach, describe, expect, it, vi } from "vitest";

const { rows } = vi.hoisted(() => ({ rows: [] as unknown[][] }));

vi.mock("@/lib/authz/guard", () => ({ authorize: vi.fn() }));
vi.mock("@/lib/billing/config", () => ({ deploymentMode: vi.fn(() => "hosted") }));
vi.mock("@/lib/config/auth", () => ({ getAuthConfig: () => ({ baseURL: "https://console.test/" }) }));
vi.mock("@repo/email/config", () => ({ getEmailConfig: () => ({ from: { general: "hello@test" }, configSet: { general: "general" } }) }));
vi.mock("@/lib/email/guard", () => ({ sendGuardedEmail: vi.fn() }));
vi.mock("@/lib/observability/log", () => ({ log: { error: vi.fn(), info: vi.fn() } }));
vi.mock("@/lib/gifts/guest-passes", () => ({ issueGuestPass: vi.fn(), revokeGuestPass: vi.fn(async () => ({ ok: true })) }));
vi.mock("@/lib/db", () => {
	const chain = {
		from: () => chain,
		where: () => chain,
		limit: async () => rows.shift() ?? [],
	};
	return { getServiceDb: () => ({ select: () => chain }) };
});

import { emailGuestPass } from "@/app/server/actions/guest-pass-email";
import { authorize } from "@/lib/authz/guard";
import { sendGuardedEmail } from "@/lib/email/guard";
import { issueGuestPass, revokeGuestPass } from "@/lib/gifts/guest-passes";

const ACTOR = { userId: "u-1", orgId: "o-1", credential: "session" as const };
const PASS = {
	id: "p-1",
	state: "issued" as const,
	allowanceMonth: "2026-11",
	createdAt: "2026-11-28T10:00:00.000Z",
	expiresAt: "2026-12-28T10:00:00.000Z",
	redeemedAt: null,
};

beforeEach(() => {
	vi.clearAllMocks();
	rows.length = 0;
	rows.push([{ name: "Ana Petrova" }], [{ name: "Acme Cloud" }]);
	vi.mocked(authorize).mockResolvedValue(ACTOR);
	vi.mocked(issueGuestPass).mockResolvedValue({ ok: true, pass: PASS, code: "PASS-AAAAA-BBBBB-CCCCC-DDDDD" });
});

describe("emailGuestPass", () => {
	it("refuses a bad address before issuing anything", async () => {
		expect(await emailGuestPass({ email: "not-an-address" })).toEqual({ ok: false, reason: "invalid_input" });
		expect(issueGuestPass).not.toHaveBeenCalled();
	});

	it("issues for the actor's organization and sends the link", async () => {
		const result = await emailGuestPass({ email: "lea@example.com", note: "Try the plan view." });
		expect(result).toEqual({ ok: true, pass: PASS });
		expect(issueGuestPass).toHaveBeenCalledWith({ orgId: "o-1", userId: "u-1" });
		const sent = vi.mocked(sendGuardedEmail).mock.calls[0]?.[0];
		expect(sent?.to).toBe("lea@example.com");
		expect(sent?.subject).toBe("Ana Petrova sent you 14 days of Alethia Pro");
	});

	it("passes an allowance refusal through and sends nothing", async () => {
		vi.mocked(issueGuestPass).mockResolvedValue({ ok: false, reason: "allowance_used" });
		expect(await emailGuestPass({ email: "lea@example.com" })).toEqual({ ok: false, reason: "allowance_used" });
		expect(sendGuardedEmail).not.toHaveBeenCalled();
	});

	it("gives the pass back when the email cannot be sent", async () => {
		vi.mocked(sendGuardedEmail).mockRejectedValue(new Error("ses down"));
		expect(await emailGuestPass({ email: "lea@example.com" })).toEqual({ ok: false, reason: "send_failed" });
		expect(revokeGuestPass).toHaveBeenCalledWith({ orgId: "o-1", userId: "u-1", passId: "p-1" });
	});
});
