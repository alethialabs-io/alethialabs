// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// `POST /api/license/check` (EDN-E4, #6939): who may ask, and that the answer is the check's own.
// The check itself is tests/lib/license/license-check-and-notice.test.ts; here it is stubbed so the
// gates are what is measured.

import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
	mode: "self-managed" as "hosted" | "self-managed",
	credential: "session" as "session" | "cli",
	canManage: true,
	check: vi.fn(async () => ({ kind: "unusable" })),
}));

vi.mock("@/lib/billing/config", () => ({ deploymentMode: () => h.mode }));
vi.mock("@/lib/edition/instance-edition", () => ({ getInstanceEdition: async () => ({}) }));
vi.mock("@/lib/git/app-registration/http", () => ({
	json: (status: number, body: object) => Response.json(body, { status }),
	requireJson: (req: Request) =>
		req.headers.get("content-type") === "application/json" ? null : Response.json({ error: "Send application/json." }, { status: 415 }),
	actorOrAnswer: async () => ({ actor: { userId: "u1", orgId: "o1", credential: h.credential } }),
}));
vi.mock("@/lib/license/manage", () => ({
	licenseManagementFor: async () => ({ canManage: h.canManage, contact: { kind: "nobody" } }),
}));
vi.mock("@/lib/license/check", () => ({ checkPastedLicense: h.check }));

import { POST } from "@/app/api/license/check/route";

/** A JSON POST carrying `body`. */
function post(body: unknown): Request {
	return new Request("http://localhost/api/license/check", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	});
}

beforeEach(() => {
	h.mode = "self-managed";
	h.credential = "session";
	h.canManage = true;
	h.check.mockClear();
});

describe("POST /api/license/check", () => {
	it("does not exist on the hosted service", async () => {
		h.mode = "hosted";
		expect((await POST(post({ license: "a.b.c" }))).status).toBe(404);
		expect(h.check).not.toHaveBeenCalled();
	});

	it("refuses anyone without license:manage, and a non-session credential", async () => {
		h.canManage = false;
		expect((await POST(post({ license: "a.b.c" }))).status).toBe(403);
		h.canManage = true;
		h.credential = "cli";
		expect((await POST(post({ license: "a.b.c" }))).status).toBe(403);
		expect(h.check).not.toHaveBeenCalled();
	});

	it("answers the check's own result for a license holder, with the pasted text trimmed", async () => {
		const response = await POST(post({ license: "  a.b.c\n" }));
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ result: { kind: "unusable" } });
		expect(h.check).toHaveBeenCalledWith("a.b.c", {});
	});

	it("empty or oversized text is not a license, and is never checked", async () => {
		expect(await (await POST(post({ license: "   " }))).json()).toEqual({ result: { kind: "not-a-license" } });
		expect(await (await POST(post({ license: "x".repeat(20_000) }))).json()).toEqual({ result: { kind: "not-a-license" } });
		expect(h.check).not.toHaveBeenCalled();
	});
});
