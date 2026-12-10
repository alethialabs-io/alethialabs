// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// #8095: staff gift creation takes an optional recipient email, and when one is named the
// gift-received email built in #8008 carries the link and the code to it. A failed send never fails
// the create (the code is shown to staff once), the log never names the code or the address, and
// staff's private note never reaches the email.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
	verifiedStaffEmail: vi.fn(),
	createGift: vi.fn(),
	send: vi.fn(),
	logError: vi.fn(),
}));
// The platform gate also asks whether the staff identity is an inspector (#9136, lib/inspector/guard.ts);
// none of these staff members holds a grant. tests/lib/inspector/ proves the refusal for one who does.
vi.mock("@/lib/inspector/grants", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/inspector/grants")>()),
	hasEverHeldGrant: vi.fn(async () => false),
}));
vi.mock("@/lib/auth/staff-access", () => ({ verifiedStaffEmail: h.verifiedStaffEmail }));
vi.mock("@/lib/observability/log", () => ({ log: { error: h.logError } }));
vi.mock("@/lib/privacy/case-steps", () => ({
	accountIdForEmail: vi.fn(),
	PrivacyStepRefusal: class PrivacyStepRefusal extends Error {},
}));
vi.mock("@/lib/config/auth", () => ({ getAuthConfig: () => ({ baseURL: "https://console.test", secret: "x" }) }));
vi.mock("@/lib/email/gift-email", () => ({ sendGiftReceivedEmail: h.send }));
vi.mock("@/lib/gifts/staff", async (importActual) => ({
	...(await importActual<typeof import("@/lib/gifts/staff")>()),
	createGift: h.createGift,
}));

import { POST } from "@/app/api/internal/platform/gifts/route";

const SECRET = "s3cret";
const CODE = "K7Q2-M9XD";
const CREATED = {
	code: CODE,
	gift: { id: "gift-1", termMonths: 3, expiresAt: "2026-12-28T00:00:00.000Z" },
};

const saved = process.env.PLATFORM_PROVISION_SECRET;
beforeEach(() => {
	process.env.PLATFORM_PROVISION_SECRET = SECRET;
	h.verifiedStaffEmail.mockResolvedValue("staff@alethialabs.io");
	h.createGift.mockResolvedValue(CREATED);
	h.send.mockResolvedValue(undefined);
});
afterEach(() => {
	process.env.PLATFORM_PROVISION_SECRET = saved;
	vi.resetAllMocks();
});

/** POSTs a create with `body`. */
async function create(body: unknown): Promise<{ status: number; json: Record<string, unknown> }> {
	const res = await POST(
		new Request("http://console.test/api/internal/platform/gifts", {
			method: "POST",
			headers: { "content-type": "application/json", authorization: `Bearer ${SECRET}` },
			body: JSON.stringify(body),
		}),
	);
	const json: unknown = await res.json();
	if (typeof json !== "object" || json === null) throw new Error("the route did not answer an object");
	return { status: res.status, json: Object.fromEntries(Object.entries(json)) };
}

describe("POST /api/internal/platform/gifts with a recipient", () => {
	it("emails the gift's code and link to the recipient, and says so", async () => {
		const { status, json } = await create({ termMonths: 3, note: "private: met at KubeCon", recipientEmail: "ana@example.com" });
		expect(status).toBe(201);
		expect(json.emailed).toBe(true);
		expect(json.code).toBe(CODE);
		expect(h.send).toHaveBeenCalledTimes(1);
		const [args, base] = h.send.mock.calls[0];
		expect(args).toEqual({ to: "ana@example.com", termMonths: 3, expiresAt: new Date(CREATED.gift.expiresAt), code: CODE });
		expect(base).toBe("https://console.test");
		// Staff's note is private: it is not handed to the email.
		expect(JSON.stringify(args)).not.toContain("KubeCon");
	});

	it("sends nothing, and answers emailed: null, when no recipient is named", async () => {
		const { status, json } = await create({ termMonths: 1 });
		expect(status).toBe(201);
		expect(json.emailed).toBeNull();
		expect(h.send).not.toHaveBeenCalled();
	});

	it("still creates the gift, and returns its code, when the send fails — logging neither code nor address", async () => {
		h.send.mockRejectedValue(new Error(`Failed to send to ana@example.com with ${CODE}`));
		const { status, json } = await create({ termMonths: 3, recipientEmail: "ana@example.com" });
		expect(status).toBe(201);
		expect(json.code).toBe(CODE);
		expect(json.emailed).toBe(false);
		expect(h.logError).toHaveBeenCalledTimes(1);
		const logged = JSON.stringify(h.logError.mock.calls);
		expect(logged).not.toContain(CODE);
		expect(logged).not.toContain("ana@example.com");
	});

	it("refuses an address that is not one, before creating anything", async () => {
		const { status } = await create({ termMonths: 3, recipientEmail: "not an address" });
		expect(status).toBe(400);
		expect(h.createGift).not.toHaveBeenCalled();
	});
});
