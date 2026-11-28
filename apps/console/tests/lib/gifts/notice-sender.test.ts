// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// The gift notice outbox sender (lib/gifts/notice-sender.ts, #8005). Two properties:
//
//   · WHAT EACH ROW COMES TO — sent to every recipient, or stamped with the reason it never can be
//     (its org is gone, nobody to tell, owed no email, not a notice) so it does not loop forever.
//   · THE STAMP FOLLOWS THE SEND. A row is stamped `delivered_at` in the transaction that sent it;
//     a send that throws leaves it undelivered for the next pass, and a row another instance holds
//     (the locked read returns nothing) is heldElsewhere, not sent twice.

import { beforeEach, describe, expect, it, vi } from "vitest";

/** The outbox the fake database serves: rows by id, and which are stamped or held elsewhere. */
const outbox = vi.hoisted(() => {
	const order: string[] = [];
	return {
		rows: new Map<string, { id: string; organizationId: string | null; payload: unknown }>(),
		stamped: new Set<string>(),
		heldElsewhere: new Set<string>(),
		/** The ids the candidate read returned, in order; each transaction takes the next. */
		order,
	};
});

vi.mock("@/lib/db", () => {
	let cursor = 0;
	/** The candidate read: every row not yet stamped, in insertion order. */
	const candidates = {
		select: () => candidates,
		from: () => candidates,
		where: () => candidates,
		orderBy: () => candidates,
		limit: async () => {
			cursor = 0;
			outbox.order = [...outbox.rows.keys()].filter((id) => !outbox.stamped.has(id));
			return outbox.order.map((id) => ({ id }));
		},
	};
	/** A transaction over the row at `cursor`: the locked read, then the stamp. */
	const transaction = async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => {
		const id = outbox.order[cursor++] ?? "";
		let pendingStamp = false;
		const read = {
			select: () => read,
			from: () => read,
			where: () => read,
			for: async () => {
				const row = outbox.rows.get(id);
				return row && !outbox.stamped.has(id) && !outbox.heldElsewhere.has(id) ? [row] : [];
			},
		};
		const write = { set: () => write, where: async () => void (pendingStamp = true) };
		const tx = { select: read.select, update: () => write };
		const out = await fn(tx);
		// Committed only if `fn` returned: a throw above rolls the stamp back.
		if (pendingStamp) outbox.stamped.add(id);
		return out;
	};
	return { getServiceDb: () => ({ ...candidates, transaction }) };
});
vi.mock("@/lib/email/guard", () => ({ sendGuardedEmail: vi.fn(async () => undefined) }));
vi.mock("@repo/email/config", () => ({
	getEmailConfig: () => ({ from: { general: "hello@example.test" }, configSet: { general: "general" } }),
}));
vi.mock("@/lib/auth/scope", () => ({ getActiveScope: vi.fn() }));
vi.mock("@/lib/authz", () => ({ getPdp: vi.fn() }));
vi.mock("@/lib/config/auth", () => ({ getAuthConfig: () => ({ baseURL: "https://console.example.test" }) }));
vi.mock("@/lib/observability/log", () => ({ log: { info: vi.fn(), error: vi.fn(), warn: vi.fn() } }));

import { PLAN_CREDIT_EVENT_KINDS } from "@/lib/db/schema/plan-gifts";
import type { RenderedEmail } from "@/lib/email/gift-email";
import {
	deliverNotice,
	NOTICE_EVENT_KINDS,
	type NoticeRow,
	type NoticeSenderDeps,
	runCreditNoticeSend,
} from "@/lib/gifts/notice-sender";
import type { PlanCreditEventPayload } from "@/types/jsonb.types";

const ENDING: PlanCreditEventPayload = {
	kind: "credit_ending",
	audience: "owners_and_billing_admins",
	leadDays: 7,
	creditId: "c1",
	source: "gift",
	plan: "team",
	applied: "granted",
	endsAt: "2027-02-28T12:00:00.000Z",
	fallsTo: "hobby",
};

/** A notice row for org `o1` carrying `payload`. */
function row(id: string, payload: PlanCreditEventPayload = ENDING, organizationId: string | null = "o1"): NoticeRow {
	return { id, organizationId, payload };
}

/** Dependencies with one org and two recipients, recording every send. */
function fakeDeps(overrides: Partial<NoticeSenderDeps> = {}): NoticeSenderDeps & { sends: { to: string; subject: string }[] } {
	const sends: { to: string; subject: string }[] = [];
	return {
		sends,
		org: async (id) => (id === "o1" ? { name: "Acme Cloud", slug: "acme", seats: 4, billingCountry: "DE" } : null),
		recipients: async () => ["owner@example.test", "billing@example.test"],
		send: async (to: string, email: RenderedEmail) => void sends.push({ to, subject: email.subject }),
		baseUrl: "https://console.example.test",
		...overrides,
	};
}

beforeEach(() => {
	outbox.rows.clear();
	outbox.stamped.clear();
	outbox.heldElsewhere.clear();
});

describe("the kinds it drains", () => {
	it("is every notice kind the outbox defines, and nothing else", () => {
		const notices = PLAN_CREDIT_EVENT_KINDS.filter((k) => k.startsWith("credit_"));
		expect([...NOTICE_EVENT_KINDS].sort()).toEqual([...notices].sort());
	});
});

describe("deliverNotice — what a row comes to", () => {
	it("sends the rendered email to every recipient", async () => {
		const deps = fakeDeps();
		expect(await deliverNotice(row("e1"), deps)).toBe("sent");
		expect(deps.sends).toEqual([
			{ to: "owner@example.test", subject: "Your Alethia Pro gift ends in 7 days" },
			{ to: "billing@example.test", subject: "Your Alethia Pro gift ends in 7 days" },
		]);
	});

	it("an org that is gone, or no org at all", async () => {
		expect(await deliverNotice(row("e1", ENDING, "gone"), fakeDeps())).toBe("no_org");
		expect(await deliverNotice(row("e1", ENDING, null), fakeDeps())).toBe("no_org");
	});

	it("nobody to tell", async () => {
		expect(await deliverNotice(row("e1"), fakeDeps({ recipients: async () => [] }))).toBe("no_recipients");
	});

	it("a credit that falls back to its own paid plan is owed no email", async () => {
		const deps = fakeDeps();
		expect(await deliverNotice(row("e1", { ...ENDING, fallsTo: "own_plan" }), deps)).toBe("not_owed");
		expect(deps.sends).toEqual([]);
	});

	it("a row whose payload is not a notice", async () => {
		expect(await deliverNotice(row("e1", { kind: "gift_revoked" }), fakeDeps())).toBe("malformed");
	});

	it("a failed send throws, so the caller does not stamp", async () => {
		const deps = fakeDeps({ send: async () => Promise.reject(new Error("ses down")) });
		await expect(deliverNotice(row("e1"), deps)).rejects.toThrow("ses down");
	});
});

describe("runCreditNoticeSend — the stamp follows the send", () => {
	it("stamps a sent row, and a row that can never be sent", async () => {
		outbox.rows.set("e1", row("e1"));
		outbox.rows.set("e2", row("e2", ENDING, "gone"));
		const result = await runCreditNoticeSend(new Date(), fakeDeps());
		expect(result).toMatchObject({ sent: 1, noOrg: 1, sendErrors: 0, heldElsewhere: 0 });
		expect([...outbox.stamped].sort()).toEqual(["e1", "e2"]);
	});

	it("leaves a row whose send failed undelivered, and sends it on the next pass", async () => {
		outbox.rows.set("e1", row("e1"));
		const failing = await runCreditNoticeSend(new Date(), fakeDeps({ send: async () => Promise.reject(new Error("ses down")) }));
		expect(failing).toMatchObject({ sent: 0, sendErrors: 1 });
		expect(outbox.stamped.has("e1")).toBe(false);
		const retried = await runCreditNoticeSend(new Date(), fakeDeps());
		expect(retried).toMatchObject({ sent: 1, sendErrors: 0 });
		expect(outbox.stamped.has("e1")).toBe(true);
	});

	it("skips a row another instance holds, without sending it", async () => {
		outbox.rows.set("e1", row("e1"));
		outbox.heldElsewhere.add("e1");
		const deps = fakeDeps();
		const result = await runCreditNoticeSend(new Date(), deps);
		expect(result).toMatchObject({ sent: 0, heldElsewhere: 1 });
		expect(deps.sends).toEqual([]);
		expect(outbox.stamped.has("e1")).toBe(false);
	});
});
