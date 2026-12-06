// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// The owner email the enterprise modules send through `CoreContext.emailOrgOwners`
// (lib/enterprise.ts). Held here: each active owner is emailed once, a failed send is logged and
// skipped rather than failing the rest, and a notice's PATH link is resolved against the console's
// origin — the SCIM expiry worker (#8652 Q12) has no request to build an absolute URL from — while an
// absolute link, or none, is passed on as given.

import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
	owners: [] as string[],
	sent: [] as { to: string; subject: string; context: { link?: string } }[],
	failFor: null as string | null,
	logged: [] as unknown[],
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/db", () => ({ getServiceDb: vi.fn(() => ({})) }));
vi.mock("@/lib/authz/member-lifecycle", () => ({ activeOwnerEmails: async () => h.owners }));
vi.mock("@repo/email/config", () => ({
	getEmailConfig: () => ({ from: { general: "Alethia <no-reply@alethia.test>" }, configSet: { general: "general" } }),
}));
vi.mock("@/emails/alert", () => ({
	AlertEmail: ({ context }: { context: { link?: string } }) => ({ context }),
}));
vi.mock("@/lib/email/guard", () => ({
	sendGuardedEmail: async ({ to, subject, react }: { to: string; subject: string; react: { context: { link?: string } } }) => {
		if (to === h.failFor) throw new Error("ses refused");
		h.sent.push({ to, subject, context: react.context });
	},
}));
vi.mock("@/lib/config/auth", () => ({ getAuthConfig: () => ({ baseURL: "https://console.alethia.test/" }) }));
vi.mock("@/lib/observability/log", () => ({
	log: { error: (...args: unknown[]) => h.logged.push(args), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

import { emailOrgOwners } from "@/lib/enterprise";

beforeEach(() => {
	h.owners = ["ana@acme.test", "bo@acme.test"];
	h.sent = [];
	h.failFor = null;
	h.logged = [];
});

describe("emailOrgOwners", () => {
	it("emails every active owner, and resolves a path link against the console's origin", async () => {
		const sent = await emailOrgOwners("org-1", {
			title: "Okta's SCIM credential expires in 7 days",
			summary: "…",
			link: "/acme/~/settings/sso#scim",
		});
		expect(sent).toBe(2);
		expect(h.sent.map((m) => m.to)).toEqual(["ana@acme.test", "bo@acme.test"]);
		expect(h.sent[0]?.subject).toBe("[Alethia] Okta's SCIM credential expires in 7 days");
		expect(h.sent[0]?.context.link).toBe("https://console.alethia.test/acme/~/settings/sso#scim");
	});

	it("passes an absolute link, or none, on as given", async () => {
		await emailOrgOwners("org-1", { title: "t", summary: "s", link: "https://console.alethia.test/approvals/1" });
		await emailOrgOwners("org-1", { title: "t", summary: "s" });
		// A protocol-relative link is not a console path and is not rewritten.
		await emailOrgOwners("org-1", { title: "t", summary: "s", link: "//elsewhere.test/x" });
		expect(h.sent.map((m) => m.context.link)).toEqual([
			"https://console.alethia.test/approvals/1",
			"https://console.alethia.test/approvals/1",
			undefined,
			undefined,
			"//elsewhere.test/x",
			"//elsewhere.test/x",
		]);
	});

	it("logs a failed send and keeps emailing the other owners", async () => {
		h.failFor = "ana@acme.test";
		expect(await emailOrgOwners("org-1", { title: "t", summary: "s" })).toBe(1);
		expect(h.sent.map((m) => m.to)).toEqual(["bo@acme.test"]);
		expect(h.logged).toHaveLength(1);
	});
});
