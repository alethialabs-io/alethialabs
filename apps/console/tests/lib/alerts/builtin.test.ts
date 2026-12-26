// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The built-in "Problems with alerting" rule (lib/alerts/builtin.ts): a destination whose delivery
// was given up raises "Destination failing" as an alert of the built-in rule; when it OPENS, the
// owners and admins are emailed once, directly (never through a destination); a repeat only counts;
// the next successful delivery resolves it. The lifecycle is stubbed; the email boundary is recorded.

import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
	sent: [] as { to: string; subject: string; context: { link?: string; alert_id?: string; summary?: string } }[],
	recipients: ["owner@acme.test", "admin@acme.test"],
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/db", () => ({
	getServiceDb: () => {
		const db: Record<string, unknown> = {};
		Object.assign(db, {
			select: () => db,
			from: () => db,
			where: () => db,
			limit: () => Promise.resolve([{ slug: "acme" }]),
		});
		return db;
	},
}));
vi.mock("@/lib/alerts/lifecycle", () => ({
	builtinRuleKey: (name: string) => `builtin:${name}`,
	raiseAlert: vi.fn(),
	resolveAlert: vi.fn(async () => ({ resolved: [], deliveries: 0 })),
	markNotified: vi.fn(async () => {}),
}));
vi.mock("@/lib/alerts/recipients", () => ({ ownerAndAdminEmails: async () => h.recipients }));
vi.mock("@repo/email/config", () => ({
	getEmailConfig: () => ({ from: { general: "Alethia <no-reply@alethia.test>" }, configSet: { general: "general" } }),
}));
vi.mock("@/emails/alert", () => ({
	AlertEmail: ({ context }: { context: { link?: string } }) => ({ context }),
}));
vi.mock("@/lib/email/guard", () => ({
	sendGuardedEmail: async ({ to, subject, react }: { to: string; subject: string; react: { context: { link?: string } } }) => {
		h.sent.push({ to, subject, context: react.context });
	},
}));
vi.mock("@/lib/config/auth", () => ({ getAuthConfig: () => ({ baseURL: "https://console.alethia.test/" }) }));

import {
	DESTINATION_FAILING_KEY,
	PROBLEMS_RULE_KEY,
	raiseDestinationFailing,
	resolveDestinationFailing,
} from "@/lib/alerts/builtin";
import { markNotified, raiseAlert, resolveAlert } from "@/lib/alerts/lifecycle";

const channel = { id: "c1", org_id: "org-1", name: "Ops hook", type: "webhook" as const };

beforeEach(() => {
	vi.clearAllMocks();
	h.sent.length = 0;
});

describe("Destination failing", () => {
	it("opens an alert of the built-in rule and emails the owners and admins once, linked to it", async () => {
		vi.mocked(raiseAlert).mockResolvedValue({
			alert: { id: "a1", context: { title: "Destination failing: Ops hook", severity: "critical" } },
			created: true,
			notify: true,
		} as never);
		await raiseDestinationFailing(channel, "webhook responded 503 Service Unavailable");

		expect(raiseAlert).toHaveBeenCalledWith(
			expect.objectContaining({
				orgId: "org-1",
				ruleId: null,
				ruleKey: PROBLEMS_RULE_KEY,
				signal: DESTINATION_FAILING_KEY,
				subjectKey: "channel:c1",
				severity: "critical",
				context: expect.objectContaining({
					title: "Destination failing: Ops hook",
					summary: expect.stringContaining("Last error: webhook responded 503 Service Unavailable"),
				}),
			}),
		);
		expect(h.sent.map((m) => m.to)).toEqual(["owner@acme.test", "admin@acme.test"]);
		expect(h.sent[0].context).toMatchObject({
			alert_id: "a1",
			link: "https://console.alethia.test/acme/~/alerts?alert=a1",
		});
		expect(markNotified).toHaveBeenCalledWith(["a1"]);
	});

	it("a repeat of the open alert only counts: nobody is emailed again", async () => {
		vi.mocked(raiseAlert).mockResolvedValue({ alert: { id: "a1", context: { title: "t" } }, created: false, notify: true } as never);
		await raiseDestinationFailing(channel, "boom");
		expect(h.sent).toEqual([]);
		expect(markNotified).not.toHaveBeenCalled();
	});

	it("never throws into the delivery path", async () => {
		vi.mocked(raiseAlert).mockRejectedValue(new Error("db down"));
		await expect(raiseDestinationFailing(channel, "boom")).resolves.toBeUndefined();
	});

	it("the next successful delivery resolves it", async () => {
		await resolveDestinationFailing("org-1", "c1");
		expect(resolveAlert).toHaveBeenCalledWith("org-1", DESTINATION_FAILING_KEY, "channel:c1");
	});
});
