// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// The Enterprise activation platform routes (#8081): the same gate as every staff route (secret,
// bearer, verified staff token, no body-named actor) before anything is read, stored or written; the
// acting staff member is the verified token's; refusals map to their statuses; and no answer ever
// carries the activation link.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ACT = "33333333-3333-4333-8333-333333333333";
const VIEW = { id: ACT, kind: "pilot", state: "sent", linkGeneration: 1 };

// The platform gate also asks whether the staff identity is an inspector (#9136, lib/inspector/guard.ts);
// none of these staff members holds a grant. tests/lib/inspector/ proves the refusal for one who does.
vi.mock("@/lib/inspector/grants", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/inspector/grants")>()),
	hasEverHeldGrant: vi.fn(async () => false),
}));
vi.mock("@/lib/auth/staff-access", () => ({ verifiedStaffEmail: vi.fn() }));
vi.mock("@/lib/db", () => ({ getServiceDb: () => ({}) }));
vi.mock("@/lib/storage", () => ({ storage: { put: vi.fn(), get: vi.fn(), del: vi.fn() } }));
vi.mock("@/lib/enterprise-plan/activations", async (importOriginal) => {
	const real = await importOriginal<typeof import("@/lib/enterprise-plan/activations")>();
	return {
		...real,
		createActivation: vi.fn(async () => ({ ok: true, activation: VIEW })),
		listActivations: vi.fn(async () => ({ activations: [VIEW], nextCursor: null })),
		readActivation: vi.fn(async () => VIEW),
		resendActivation: vi.fn(async () => ({ ok: true, activation: VIEW })),
		revokeActivation: vi.fn(async () => ({ ok: false, reason: "already_used" })),
		extendPilot: vi.fn(async () => ({ ok: false, reason: "pilot_too_long" })),
		retryProHandover: vi.fn(async () => ({ ok: true, outcome: "failed", activation: VIEW })),
	};
});

import { POST as retryHandover } from "@/app/api/internal/platform/enterprise/activations/[activationId]/pro-handover/route";
import { POST as extend } from "@/app/api/internal/platform/enterprise/activations/[activationId]/extend/route";
import { POST as resend } from "@/app/api/internal/platform/enterprise/activations/[activationId]/resend/route";
import { POST as revoke } from "@/app/api/internal/platform/enterprise/activations/[activationId]/revoke/route";
import { GET as readOne } from "@/app/api/internal/platform/enterprise/activations/[activationId]/route";
import { GET as list, POST as create } from "@/app/api/internal/platform/enterprise/activations/route";
import { POST as upload } from "@/app/api/internal/platform/enterprise/order-forms/route";
import { verifiedStaffEmail } from "@/lib/auth/staff-access";
import {
	createActivation,
	extendPilot,
	listActivations,
	readActivation,
	resendActivation,
	retryProHandover,
	revokeActivation,
} from "@/lib/enterprise-plan/activations";
import { storage } from "@/lib/storage";

const original = process.env.PLATFORM_PROVISION_SECRET;
const originalAdmins = process.env.PLATFORM_ADMIN_EMAILS;
beforeEach(() => {
	process.env.PLATFORM_PROVISION_SECRET = "s3cret";
	process.env.PLATFORM_ADMIN_EMAILS = "dana@alethialabs.io";
	vi.mocked(verifiedStaffEmail).mockResolvedValue("dana@alethialabs.io");
});
afterEach(() => {
	process.env.PLATFORM_PROVISION_SECRET = original;
	process.env.PLATFORM_ADMIN_EMAILS = originalAdmins;
	vi.clearAllMocks();
});

/** A JSON request to `path`. */
function call(path: string, bearer: string | null, method = "GET", body?: unknown): Request {
	return new Request(`http://localhost/api/internal/platform/enterprise${path}`, {
		method,
		headers: { ...(bearer ? { authorization: `Bearer ${bearer}` } : {}), "content-type": "application/json" },
		body: body === undefined ? undefined : JSON.stringify(body),
	});
}

const params = (activationId: string) => ({ params: Promise.resolve({ activationId }) });
const PILOT = { kind: "pilot", contactEmail: "jordan@halden.eu", seats: 25, pilotDays: 30 };

describe("the gate", () => {
	it("refuses before anything runs", async () => {
		expect((await create(call("/activations", "wrong", "POST", PILOT))).status).toBe(401);
		vi.mocked(verifiedStaffEmail).mockResolvedValue(null);
		expect((await create(call("/activations", "s3cret", "POST", PILOT))).status).toBe(401);
		expect((await resend(call(`/activations/${ACT}/resend`, "s3cret", "POST", {}), params(ACT))).status).toBe(401);
		delete process.env.PLATFORM_PROVISION_SECRET;
		expect((await list(call("/activations", "s3cret"))).status).toBe(503);
		expect(createActivation).not.toHaveBeenCalled();
		expect(resendActivation).not.toHaveBeenCalled();
		expect(listActivations).not.toHaveBeenCalled();
	});

	it("refuses a body that names its own actor", async () => {
		expect((await create(call("/activations", "s3cret", "POST", { ...PILOT, actorUserId: ACT }))).status).toBe(400);
		expect(createActivation).not.toHaveBeenCalled();
	});

	it("stores no order form for an unverified caller", async () => {
		vi.mocked(verifiedStaffEmail).mockResolvedValue(null);
		const form = new FormData();
		form.set("file", new Blob([new TextEncoder().encode("%PDF-1.7")]), "x.pdf");
		const res = await upload(
			new Request("http://localhost/api/internal/platform/enterprise/order-forms", {
				method: "POST",
				headers: { authorization: "Bearer s3cret" },
				body: form,
			}),
		);
		expect(res.status).toBe(401);
		expect(storage.put).not.toHaveBeenCalled();
	});
});

describe("POST /activations", () => {
	it("creates as the verified staff member and answers 201 without a link", async () => {
		const res = await create(call("/activations", "s3cret", "POST", PILOT));
		expect(res.status).toBe(201);
		expect(createActivation).toHaveBeenCalledWith("dana@alethialabs.io", expect.objectContaining({ kind: "pilot", pilotDays: 30 }));
		expect(JSON.stringify(await res.json())).not.toMatch(/enterprise\/activate|token/);
	});

	it("refuses a pilot outside 14–30 days with the reason", async () => {
		expect((await create(call("/activations", "s3cret", "POST", { ...PILOT, pilotDays: 45 }))).status).toBe(400);
		expect(createActivation).not.toHaveBeenCalled();
	});

	it("maps a refusal to its status", async () => {
		vi.mocked(createActivation).mockResolvedValueOnce({ ok: false, reason: "org_on_enterprise" });
		const res = await create(call("/activations", "s3cret", "POST", PILOT));
		expect(res.status).toBe(409);
		expect(await res.json()).toEqual({ error: "org_on_enterprise" });
	});
});

describe("per-activation acts", () => {
	it("refuses an id that is not a uuid", async () => {
		expect((await readOne(call("/activations/x", "s3cret"), params("x"))).status).toBe(400);
	});

	it("answers each refusal with its status", async () => {
		expect((await revoke(call(`/activations/${ACT}/revoke`, "s3cret", "POST", {}), params(ACT))).status).toBe(409);
		expect((await extend(call(`/activations/${ACT}/extend`, "s3cret", "POST", { days: 30 }), params(ACT))).status).toBe(409);
		expect(extendPilot).toHaveBeenCalledWith("dana@alethialabs.io", ACT, 30);
	});

	it("refuses an extension that is not 1–30 days", async () => {
		expect((await extend(call(`/activations/${ACT}/extend`, "s3cret", "POST", { days: 0 }), params(ACT))).status).toBe(400);
	});
});

describe("POST /order-forms", () => {
	/** An upload of `bytes`. */
	function uploadOf(bytes: Uint8Array): Request {
		const form = new FormData();
		form.set("file", new Blob([new Uint8Array(bytes)]), "form.pdf");
		return new Request("http://localhost/api/internal/platform/enterprise/order-forms", {
			method: "POST",
			headers: { authorization: "Bearer s3cret" },
			body: form,
		});
	}

	it("stores a PDF under a minted key and answers its hash", async () => {
		const res = await upload(uploadOf(new TextEncoder().encode("%PDF-1.7\n")));
		expect(res.status).toBe(201);
		const body = await res.json();
		expect(body.orderForm.key).toMatch(/^order-forms\/[0-9a-f-]+\.pdf$/);
		expect(body.orderForm.sha256).toMatch(/^[0-9a-f]{64}$/);
		expect(storage.put).toHaveBeenCalledWith("enterprise-order-forms", body.orderForm.key, expect.any(Uint8Array), "application/pdf");
	});

	it("refuses a file that is not a PDF", async () => {
		expect((await upload(uploadOf(new TextEncoder().encode("<html>")))).status).toBe(415);
		expect(storage.put).not.toHaveBeenCalled();
	});
});

describe("staff roles (#8227)", () => {
	beforeEach(() => {
		vi.mocked(verifiedStaffEmail).mockResolvedValue("sam@alethialabs.io");
	});

	it("lets support read activations", async () => {
		expect((await list(call("/activations", "s3cret"))).status).toBe(200);
		expect((await readOne(call(`/activations/${ACT}`, "s3cret"), params(ACT))).status).toBe(200);
		expect(listActivations).toHaveBeenCalled();
		expect(readActivation).toHaveBeenCalled();
	});

	it("refuses support every mutation, before anything runs", async () => {
		const answers = [
			await create(call("/activations", "s3cret", "POST", PILOT)),
			await resend(call(`/activations/${ACT}/resend`, "s3cret", "POST", {}), params(ACT)),
			await revoke(call(`/activations/${ACT}/revoke`, "s3cret", "POST", {}), params(ACT)),
			await extend(call(`/activations/${ACT}/extend`, "s3cret", "POST", { days: 7 }), params(ACT)),
			await retryHandover(call(`/activations/${ACT}/pro-handover`, "s3cret", "POST", {}), params(ACT)),
		];
		for (const res of answers) {
			expect(res.status).toBe(403);
			expect(await res.json()).toMatchObject({ error: "admin_required" });
		}
		expect(createActivation).not.toHaveBeenCalled();
		expect(resendActivation).not.toHaveBeenCalled();
		expect(revokeActivation).not.toHaveBeenCalled();
		expect(extendPilot).not.toHaveBeenCalled();
		expect(retryProHandover).not.toHaveBeenCalled();
	});

	it("makes nobody an admin while PLATFORM_ADMIN_EMAILS is unset", async () => {
		vi.mocked(verifiedStaffEmail).mockResolvedValue("dana@alethialabs.io");
		delete process.env.PLATFORM_ADMIN_EMAILS;
		expect((await create(call("/activations", "s3cret", "POST", PILOT))).status).toBe(403);
		expect(createActivation).not.toHaveBeenCalled();
	});

	it("lets an admin retry a Pro handover, and answers a provider that still refuses as `failed`", async () => {
		vi.mocked(verifiedStaffEmail).mockResolvedValue("dana@alethialabs.io");
		const res = await retryHandover(call(`/activations/${ACT}/pro-handover`, "s3cret", "POST", {}), params(ACT));
		expect(res.status).toBe(200);
		expect(await res.json()).toMatchObject({ outcome: "failed" });
		expect(retryProHandover).toHaveBeenCalledWith("dana@alethialabs.io", ACT);
	});
});
