// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// The public contact-sales routes (#8227): nothing is recorded without a passed Turnstile check, from a
// refused origin, or with no challenge secret configured; a passed request is recorded and its
// confirmation emailed, answering 202; confirming takes the token from the body and refuses one whose
// MAC is wrong.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/billing/config", () => ({ deploymentMode: vi.fn(() => "hosted") }));
vi.mock("@/lib/db", () => ({ getServiceDb: () => ({}) }));
vi.mock("@/lib/auth/trusted-ip", () => ({ trustedClientIp: vi.fn(() => "203.0.113.7") }));
vi.mock("@/lib/rate-limit", () => ({ checkRateLimit: vi.fn(async () => ({ ok: true, remaining: 1 })) }));
vi.mock("@/lib/config/auth", () => ({ getAuthConfig: () => ({ secret: "test-secret-at-least-32-characters-long" }) }));
vi.mock("@/lib/enterprise-plan/turnstile", async (importOriginal) => {
	const real = await importOriginal<typeof import("@/lib/enterprise-plan/turnstile")>();
	return { ...real, verifyContactSalesChallenge: vi.fn(async () => "passed") };
});
vi.mock("@/lib/enterprise-plan/leads", async (importOriginal) => {
	const real = await importOriginal<typeof import("@/lib/enterprise-plan/leads")>();
	return {
		...real,
		createMarketingLead: vi.fn(async () => ({ ok: true, leadId: "33333333-3333-4333-8333-333333333333" })),
		confirmMarketingLead: vi.fn(async () => ({
			ok: true,
			alreadyConfirmed: false,
			request: { email: "jordan@halden.eu", company: "Halden", message: "SSO" },
		})),
	};
});
vi.mock("@/lib/enterprise-plan/notice-sender", () => ({ sendLeadConfirmation: vi.fn(async () => "sent") }));

import { POST as confirm } from "@/app/api/enterprise/leads/confirm/route";
import { POST as intake } from "@/app/api/enterprise/leads/route";
import { leadConfirmToken } from "@/lib/enterprise-plan/lead-confirm";
import { confirmMarketingLead, createMarketingLead } from "@/lib/enterprise-plan/leads";
import { sendLeadConfirmation } from "@/lib/enterprise-plan/notice-sender";
import { verifyContactSalesChallenge } from "@/lib/enterprise-plan/turnstile";

const BODY = { email: "jordan@halden.eu", company: "Halden", message: "SSO", turnstileToken: "tok" };
const original = process.env.TURNSTILE_SECRET_KEY;
const originalPage = process.env.ENTERPRISE_LEAD_CONFIRM_URL;

/** A POST to `path` from `origin`. */
function call(path: string, body: unknown, origin: string | null = "https://alethialabs.io"): Request {
	return new Request(`http://localhost${path}`, {
		method: "POST",
		headers: { "content-type": "application/json", ...(origin ? { origin } : {}) },
		body: JSON.stringify(body),
	});
}

beforeEach(() => {
	process.env.TURNSTILE_SECRET_KEY = "turnstile-secret";
	process.env.ENTERPRISE_LEAD_CONFIRM_URL = "https://web.example/contact/confirm";
});
afterEach(() => {
	process.env.TURNSTILE_SECRET_KEY = original;
	process.env.ENTERPRISE_LEAD_CONFIRM_URL = originalPage;
	vi.clearAllMocks();
});

describe("POST /api/enterprise/leads", () => {
	it("records the request and emails its confirmation link", async () => {
		const res = await intake(call("/api/enterprise/leads", BODY));
		expect(res.status).toBe(202);
		expect(res.headers.get("access-control-allow-origin")).toBe("https://alethialabs.io");
		expect(verifyContactSalesChallenge).toHaveBeenCalledWith("tok", "turnstile-secret", "203.0.113.7");
		expect(createMarketingLead).toHaveBeenCalledWith(expect.objectContaining({ email: "jordan@halden.eu", company: "Halden" }));
		expect(sendLeadConfirmation).toHaveBeenCalledWith("33333333-3333-4333-8333-333333333333");
	});

	it("records nothing without a passed challenge", async () => {
		vi.mocked(verifyContactSalesChallenge).mockResolvedValueOnce("failed");
		expect((await intake(call("/api/enterprise/leads", BODY))).status).toBe(400);
		vi.mocked(verifyContactSalesChallenge).mockResolvedValueOnce("unavailable");
		expect((await intake(call("/api/enterprise/leads", BODY))).status).toBe(503);
		expect(createMarketingLead).not.toHaveBeenCalled();
	});

	it("records nothing from another site, with no challenge secret, or with no confirmation page", async () => {
		expect((await intake(call("/api/enterprise/leads", BODY, "https://evil.example"))).status).toBe(403);
		delete process.env.ENTERPRISE_LEAD_CONFIRM_URL;
		expect((await intake(call("/api/enterprise/leads", BODY))).status).toBe(503);
		process.env.ENTERPRISE_LEAD_CONFIRM_URL = "https://web.example/contact/confirm";
		delete process.env.TURNSTILE_SECRET_KEY;
		expect((await intake(call("/api/enterprise/leads", BODY))).status).toBe(503);
		expect(createMarketingLead).not.toHaveBeenCalled();
	});
});

describe("POST /api/enterprise/leads/confirm", () => {
	it("confirms the lead the token in the body names", async () => {
		const token = leadConfirmToken("33333333-3333-4333-8333-333333333333", "test-secret-at-least-32-characters-long");
		const res = await confirm(call("/api/enterprise/leads/confirm", { token }));
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({
			ok: true,
			alreadyConfirmed: false,
			request: { email: "jordan@halden.eu", company: "Halden", message: "SSO" },
		});
		expect(confirmMarketingLead).toHaveBeenCalledWith("33333333-3333-4333-8333-333333333333", expect.any(Function));
	});

	it("refuses a token whose MAC is wrong", async () => {
		const token = leadConfirmToken("33333333-3333-4333-8333-333333333333", "another-secret-at-least-32-characters");
		expect((await confirm(call("/api/enterprise/leads/confirm", { token }))).status).toBe(404);
		expect(confirmMarketingLead).not.toHaveBeenCalled();
	});
});
