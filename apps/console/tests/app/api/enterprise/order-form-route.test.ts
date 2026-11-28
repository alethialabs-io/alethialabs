// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// The order form download (#8081): only the activation's verified contact gets the bytes; everyone
// else gets a status and no PDF, and nothing is cached.

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/auth/owner", () => ({ getOwner: vi.fn(async () => null) }));
vi.mock("@/lib/billing/config", () => ({ deploymentMode: vi.fn(() => "hosted") }));
vi.mock("@/lib/db", () => ({ getServiceDb: () => ({}) }));
vi.mock("@/lib/enterprise-plan/activate", () => ({
	activationViewer: vi.fn(async (userId: string) => ({ userId, email: "jordan@halden.eu", emailVerified: true })),
	orderFormForContact: vi.fn(),
}));

import { GET } from "@/app/api/enterprise/activations/[token]/order-form/route";
import { getOwner } from "@/lib/auth/owner";
import { orderFormForContact } from "@/lib/enterprise-plan/activate";

const TOKEN = "t";
const ctx = { params: Promise.resolve({ token: TOKEN }) };

beforeEach(() => vi.clearAllMocks());

describe("GET /api/enterprise/activations/{token}/order-form", () => {
	it("answers the refusal's status, without the PDF", async () => {
		vi.mocked(orderFormForContact).mockResolvedValueOnce({ ok: false, reason: "not_signed_in" });
		const res = await GET(new Request("http://localhost/x"), ctx);
		expect(res.status).toBe(401);
		expect(res.headers.get("content-type")).toMatch(/json/);
		expect(orderFormForContact).toHaveBeenCalledWith(TOKEN, null);

		vi.mocked(orderFormForContact).mockResolvedValueOnce({ ok: false, reason: "wrong_account" });
		expect((await GET(new Request("http://localhost/x"), ctx)).status).toBe(403);
	});

	it("answers the PDF to the contact, uncached", async () => {
		vi.mocked(getOwner).mockResolvedValueOnce("u1");
		vi.mocked(orderFormForContact).mockResolvedValueOnce({ ok: true, bytes: new TextEncoder().encode("%PDF-1.7"), reference: "AL 2026/0142" });
		const res = await GET(new Request("http://localhost/x"), ctx);
		expect(res.status).toBe(200);
		expect(res.headers.get("content-type")).toBe("application/pdf");
		expect(res.headers.get("cache-control")).toBe("private, no-store");
		expect(res.headers.get("content-disposition")).toBe('inline; filename="order-form-AL_2026_0142.pdf"');
		expect(orderFormForContact).toHaveBeenCalledWith(TOKEN, { userId: "u1", email: "jordan@halden.eu", emailVerified: true });
	});
});
