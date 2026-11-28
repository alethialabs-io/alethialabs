// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// @vitest-environment node

// The per-account daily ceiling on organization creates (lib/abuse/org-create-limit.ts, #8080): what is
// counted, under which key and number, the refusal, and that a create which made no organization
// gives its place back. The bucket store is mocked; lib/rate-limit.ts has its own tests.

import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
	ok: true,
	update: vi.fn(),
	where: vi.fn(async () => []),
}));

vi.mock("@/lib/rate-limit", () => ({ checkRateLimit: vi.fn(async () => ({ ok: h.ok, remaining: 0 })) }));
vi.mock("@/lib/db", () => ({
	getServiceDb: () => ({
		update: (table: unknown) => {
			h.update(table);
			return { set: () => ({ where: h.where }) };
		},
	}),
}));

import { ABUSE_LIMITS, abuseLimit } from "@/lib/abuse/limits";
import { ORG_CREATE_LIMIT_CODE, ORG_CREATE_LIMIT_MESSAGE } from "@/lib/abuse/org-create-limit-copy";
import { createOrgFailure } from "@/components/gifts/redeem/redeem-model";
import {
	ORG_CREATE_WINDOW_MS,
	orgCreateKey,
	orgCreateLimitResponse,
	runLimitedOrgCreate,
} from "@/lib/abuse/org-create-limit";
import { checkRateLimit } from "@/lib/rate-limit";

const USER = "11111111-1111-4111-8111-111111111111";

beforeEach(() => {
	vi.clearAllMocks();
	h.ok = true;
	h.where.mockImplementation(async () => []);
});

describe("the ceilings-table row", () => {
	it("counts organizations per account per UTC day, ten by default, for every plan", () => {
		const row = ABUSE_LIMITS.org_creates_per_account_daily;
		expect(row).toMatchObject({ unit: "organizations", window: "utc-day", scope: "account", appliesTo: "all" });
		expect(abuseLimit("org_creates_per_account_daily", {})).toBe(10);
		expect(abuseLimit("org_creates_per_account_daily", { ALETHIA_ORG_CREATES_PER_ACCOUNT_DAILY: "3" })).toBe(3);
	});
});

describe("runLimitedOrgCreate", () => {
	it("counts the create under the account's key, the table's number and a one-day window", async () => {
		const run = vi.fn(async () => new Response("{}", { status: 200 }));
		const res = await runLimitedOrgCreate(USER, run);
		expect(res.status).toBe(200);
		expect(run).toHaveBeenCalledTimes(1);
		expect(checkRateLimit).toHaveBeenCalledWith(orgCreateKey(USER), 10, ORG_CREATE_WINDOW_MS);
		expect(ORG_CREATE_WINDOW_MS).toBe(24 * 60 * 60 * 1000);
		// A create that made an organization keeps its place.
		expect(h.update).not.toHaveBeenCalled();
	});

	it("refuses with a 429 and never runs the create once today's ceiling is reached", async () => {
		h.ok = false;
		const run = vi.fn(async () => new Response("{}", { status: 200 }));
		const res = await runLimitedOrgCreate(USER, run);
		expect(res.status).toBe(429);
		expect(await res.json()).toMatchObject({ code: ORG_CREATE_LIMIT_CODE, message: expect.stringContaining("00:00 UTC") });
		expect(run).not.toHaveBeenCalled();
	});

	it("gives the place back when the create made no organization", async () => {
		const res = await runLimitedOrgCreate(USER, async () => new Response("{}", { status: 400 }));
		expect(res.status).toBe(400);
		expect(h.update).toHaveBeenCalledTimes(1);
	});

	it("gives the place back when the create throws, and still throws", async () => {
		await expect(
			runLimitedOrgCreate(USER, async () => {
				throw new Error("boom");
			}),
		).rejects.toThrow("boom");
		expect(h.update).toHaveBeenCalledTimes(1);
	});

	it("answers the create's own response when giving the place back fails", async () => {
		h.where.mockImplementation(async () => {
			throw new Error("db down");
		});
		const res = await runLimitedOrgCreate(USER, async () => new Response("{}", { status: 409 }));
		expect(res.status).toBe(409);
	});

	it("passes a request with no account straight through, counting nothing", async () => {
		const run = vi.fn(async () => new Response(null, { status: 401 }));
		expect((await runLimitedOrgCreate(null, run)).status).toBe(401);
		expect(checkRateLimit).not.toHaveBeenCalled();
	});

	it("is never read by the create forms as a slug collision", () => {
		expect(/slug|unique|exist|taken/i.test(ORG_CREATE_LIMIT_MESSAGE)).toBe(false);
		expect(createOrgFailure({ code: ORG_CREATE_LIMIT_CODE, message: ORG_CREATE_LIMIT_MESSAGE }, "RESERVED")).toBe("failed");
	});

	it("says the refusal in Better Auth's error shape", async () => {
		const body: unknown = await orgCreateLimitResponse().json();
		expect(body).toEqual({ code: ORG_CREATE_LIMIT_CODE, message: expect.any(String) });
	});
});
