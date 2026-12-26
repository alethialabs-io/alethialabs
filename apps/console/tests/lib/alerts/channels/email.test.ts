// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The email destination's recipients (lib/alerts/channels/email.ts): a typed list is re-checked
// against membership at each send; an "Owners and admins" destination resolves its owners and
// admins at each send instead, so a new admin is included and a demoted one is not.

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/email/guard", () => ({ sendGuardedEmail: vi.fn(async () => {}) }));
vi.mock("@repo/email/config", () => ({
	getEmailConfig: () => ({ from: { general: "alerts@example.com" }, configSet: { general: "cs" } }),
}));
vi.mock("@/emails/alert", () => ({ AlertEmail: (props: unknown) => props }));
vi.mock("@/lib/alerts/recipients", () => ({ memberRecipients: vi.fn(), ownerAndAdminEmails: vi.fn() }));

import { emailSender } from "@/lib/alerts/channels/email";
import { memberRecipients, ownerAndAdminEmails } from "@/lib/alerts/recipients";
import { sendGuardedEmail } from "@/lib/email/guard";

const channel = (config: Record<string, unknown>) =>
	({ id: "c1", org_id: "org-1", type: "email", name: "x", config }) as never;

/** The delivery a send carries; email ignores it, the type requires it. */
const MESSAGE = { id: "d1", eventKey: "system.deploy.failed", occurredAt: new Date(0) };

beforeEach(() => vi.clearAllMocks());

describe("email destination recipients", () => {
	it("an Owners and admins destination sends to the owners and admins of now", async () => {
		vi.mocked(ownerAndAdminEmails).mockResolvedValue(["ana@acme.io", "bo@acme.io"]);
		await emailSender.send(channel({ audience: "owners_and_admins" }), { title: "Deploy failed" }, MESSAGE);
		expect(memberRecipients).not.toHaveBeenCalled();
		expect(vi.mocked(sendGuardedEmail).mock.calls.map((c) => c[0].to)).toEqual(["ana@acme.io", "bo@acme.io"]);
	});

	it("an Owners and admins destination with nobody to send to fails the delivery", async () => {
		vi.mocked(ownerAndAdminEmails).mockResolvedValue([]);
		await expect(emailSender.send(channel({ audience: "owners_and_admins" }), { title: "x" }, MESSAGE)).rejects.toThrow(
			"no owner or admin",
		);
	});

	it("a typed list sends only to the addresses that are still members", async () => {
		vi.mocked(memberRecipients).mockResolvedValue(["ana@acme.io"]);
		await emailSender.send(channel({ recipients: ["ana@acme.io", "gone@acme.io"] }), { title: "x" }, MESSAGE);
		expect(memberRecipients).toHaveBeenCalledWith("org-1", ["ana@acme.io", "gone@acme.io"]);
		expect(vi.mocked(sendGuardedEmail).mock.calls.map((c) => c[0].to)).toEqual(["ana@acme.io"]);
	});
});
