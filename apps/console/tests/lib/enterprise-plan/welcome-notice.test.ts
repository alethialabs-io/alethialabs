// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// The welcome email when Enterprise starts (#8227). What must hold: it goes to the org's owners, says
// what is unlocked, when the contract ends and who to contact, and it is sent ONCE — a second attempt
// (the caller's, then the sweep's) finds the row stamped and sends nothing. A failed send leaves the
// row for the sweep and never throws at the caller.

import { render } from "@react-email/components";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeDb } from "./fake-db";

const h = vi.hoisted(() => {
	const state: { db: unknown } = { db: null };
	return state;
});

vi.mock("@/lib/db", () => ({ getServiceDb: () => h.db }));
vi.mock("@/lib/email/guard", () => ({ sendGuardedEmail: vi.fn() }));

import { enterpriseEvent } from "@/lib/db/schema";
import { type EnterpriseNoticeDeps, enterpriseUnlocks, sendActivationWelcome } from "@/lib/enterprise-plan/notice-sender";

const ACT = "33333333-3333-4333-8333-333333333333";
const ORG = "44444444-4444-4444-8444-444444444444";
const NOW = new Date("2026-12-01T00:00:00.000Z");

/** A welcome row, undelivered. */
function seed() {
	const fake = createFakeDb();
	h.db = fake.handle();
	fake.rows.set(enterpriseEvent, [
		{
			id: "e1",
			organizationId: ORG,
			deliveredAt: null,
			payload: {
				kind: "activation_welcome_notice",
				audience: "org_owners",
				planEndsAt: "2027-12-31T00:00:00.000Z",
				activationId: ACT,
				activationKind: "contract",
				contactEmail: "jordan@halden.eu",
				contactName: "Jordan",
				salesOwnerEmail: "dana@alethialabs.io",
				organizationId: ORG,
				seats: 25,
				termStart: "2026-12-01T00:00:00.000Z",
				termEnd: "2027-12-01T00:00:00.000Z",
				orderFormReference: "AL 2026/0142",
			},
		},
	]);
	return fake;
}

/** Dependencies that record each send. */
function deps(send: EnterpriseNoticeDeps["send"]): EnterpriseNoticeDeps {
	return {
		org: async () => ({ name: "Halden Systems", slug: "halden" }),
		owners: async () => ["owner@halden.eu", "cofounder@halden.eu"],
		send,
		baseUrl: "https://console.test",
		secret: "test-secret-at-least-32-characters-long",
	};
}

beforeEach(() => vi.clearAllMocks());

describe("the welcome email", () => {
	it("goes to every owner once, and a second attempt sends nothing", async () => {
		const fake = seed();
		const send = vi.fn<EnterpriseNoticeDeps["send"]>(async () => undefined);
		expect(await sendActivationWelcome(ACT, deps(send), NOW)).toBe("sent");
		expect(send.mock.calls.map(([to]) => to)).toEqual(["owner@halden.eu", "cofounder@halden.eu"]);
		const [, email] = send.mock.calls[0] ?? [];
		expect(email?.subject).toBe("Alethia Enterprise is on for Halden Systems");
		if (!email) throw new Error("no email was sent");
		const html = await render(email.react);
		expect(html).toContain("until <strong>1 Dec 2027</strong>");
		expect(html).toContain("25<!-- --> seats");
		expect(html).toContain("mailto:dana@alethialabs.io");
		expect(html).toContain("https://console.test/halden");
		for (const line of enterpriseUnlocks()) expect(html).toContain(line.replace(/&/g, "&amp;"));

		// Stamped: the fake keeps the delivered row, so remove it from what an undelivered read sees.
		const [row] = fake.rows.get(enterpriseEvent) ?? [];
		expect(row?.deliveredAt).toEqual(NOW);
		fake.rows.set(enterpriseEvent, []);
		expect(await sendActivationWelcome(ACT, deps(send), NOW)).toBeNull();
		expect(send).toHaveBeenCalledTimes(2);
	});

	it("leaves a failed send for the sweep and never throws", async () => {
		const fake = seed();
		const send = vi.fn<EnterpriseNoticeDeps["send"]>(async () => {
			throw new Error("SES throttled");
		});
		expect(await sendActivationWelcome(ACT, deps(send), NOW)).toBeNull();
		const [row] = fake.rows.get(enterpriseEvent) ?? [];
		expect(row?.deliveredAt).toBeNull();
	});
});
