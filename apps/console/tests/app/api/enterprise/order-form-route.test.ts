// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// The order form download (#8081): only the activation's verified contact gets the bytes; everyone
// else gets a status and no PDF, and nothing is cached. The token travels in the POST body (#8227).

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/auth/owner", () => ({ getOwner: vi.fn(async () => null) }));
vi.mock("@/lib/billing/config", () => ({ deploymentMode: vi.fn(() => "hosted") }));
vi.mock("@/lib/db", () => ({ getServiceDb: () => ({}) }));
vi.mock("@/lib/enterprise-plan/activate", () => ({
	activationViewer: vi.fn(async (userId: string) => ({ userId, email: "jordan@halden.eu", emailVerified: true })),
	orderFormForContact: vi.fn(),
}));

import { POST } from "@/app/api/enterprise/activations/order-form/route";
import { getOwner } from "@/lib/auth/owner";
import { orderFormForContact } from "@/lib/enterprise-plan/activate";

const TOKEN = "t";

/** A POST carrying `body` as JSON. */
function call(body: unknown = { token: TOKEN }): Request {
	return new Request("http://localhost/api/enterprise/activations/order-form", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	});
}

beforeEach(() => vi.clearAllMocks());

describe("POST /api/enterprise/activations/order-form", () => {
	it("refuses a body without a token before asking anything", async () => {
		expect((await POST(call({}))).status).toBe(404);
		expect(orderFormForContact).not.toHaveBeenCalled();
	});

	it("answers the refusal's status, without the PDF", async () => {
		vi.mocked(orderFormForContact).mockResolvedValueOnce({ ok: false, reason: "not_signed_in" });
		const res = await POST(call());
		expect(res.status).toBe(401);
		expect(res.headers.get("content-type")).toMatch(/json/);
		expect(orderFormForContact).toHaveBeenCalledWith(TOKEN, null);

		vi.mocked(orderFormForContact).mockResolvedValueOnce({ ok: false, reason: "wrong_account" });
		expect((await POST(call())).status).toBe(403);
	});

	it("answers the PDF to the contact, uncached", async () => {
		vi.mocked(getOwner).mockResolvedValueOnce("u1");
		vi.mocked(orderFormForContact).mockResolvedValueOnce({ ok: true, bytes: new TextEncoder().encode("%PDF-1.7"), reference: "AL 2026/0142" });
		const res = await POST(call());
		expect(res.status).toBe(200);
		expect(res.headers.get("content-type")).toBe("application/pdf");
		expect(res.headers.get("cache-control")).toBe("private, no-store");
		expect(res.headers.get("content-disposition")).toBe('inline; filename="order-form-AL_2026_0142.pdf"');
		expect(orderFormForContact).toHaveBeenCalledWith(TOKEN, { userId: "u1", email: "jordan@halden.eu", emailVerified: true });
	});
});
