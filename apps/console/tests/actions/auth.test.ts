// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Mocked-boundary tests for the pre-auth email gate (requestEmailCode): stub a
// thenable drizzle chain for the account lookup, the auth config, the request
// headers, `after()` and the no-account email sender, and count limits in the
// in-memory stand-in for lib/rate-limit.ts. Each branch is asserted — login/no-account
// emails (after the response) + returns "no-account", login/has-account and signup
// return "send-otp", input is normalized, a failing email is swallowed — and the
// limits: per address, per network, the window reset, and the switch.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
	ip: "203.0.113.7" as string | null,
	pending: [] as Array<() => unknown>,
}));

vi.mock("@/lib/db", () => ({ getServiceDb: vi.fn() }));
vi.mock("@/lib/email/auth-email", () => ({ sendNoAccountEmail: vi.fn() }));
vi.mock("@/lib/config/auth", () => ({ getAuthConfig: vi.fn(), getAuthRateLimit: vi.fn() }));
vi.mock("@/lib/rate-limit", async () =>
	(await import("@/tests/fixtures/memory-rate-limit")).memoryRateLimitModule(),
);
vi.mock("next/headers", () => ({
	headers: vi.fn(async () => new Headers(h.ip === null ? {} : { "cf-connecting-ip": h.ip })),
}));
vi.mock("next/server", () => ({
	after: vi.fn((task: () => unknown) => {
		h.pending.push(task);
	}),
}));

import { requestEmailCode } from "@/app/server/actions/auth";
import { EMAIL_STEP_LIMITS, EMAIL_STEP_WINDOW_MS } from "@/lib/auth/email-step-limits";
import { getAuthConfig, getAuthRateLimit } from "@/lib/config/auth";
import { getServiceDb } from "@/lib/db";
import { sendNoAccountEmail } from "@/lib/email/auth-email";
import { log } from "@/lib/observability/log";

/**
 * A drizzle-ish select chain that records the `where` predicate and resolves the
 * terminal `.limit()` to the seeded account-lookup rows.
 */
function mockDb(rows: unknown[]) {
	const whereSpy = vi.fn();
	const db: Record<string, unknown> = {};
	Object.assign(db, {
		select: () => db,
		from: () => db,
		where: (...a: unknown[]) => {
			whereSpy(...a);
			return db;
		},
		limit: () => Promise.resolve(rows),
	});
	vi.mocked(getServiceDb).mockReturnValue(db as never);
	return { whereSpy };
}

/** Runs the work the action handed to `after()`, the way Next does once the response is sent. */
async function runAfterResponse(): Promise<void> {
	const tasks = h.pending.splice(0);
	for (const task of tasks) await task();
}

// Every test starts at the beginning of its own counting window, so no test sees another's hits.
let windowIndex = 0;

beforeEach(() => {
	vi.clearAllMocks();
	h.ip = "203.0.113.7";
	h.pending.length = 0;
	vi.useFakeTimers({ toFake: ["Date"] });
	windowIndex += 4;
	vi.setSystemTime(new Date(Date.UTC(2027, 0, 1) + windowIndex * EMAIL_STEP_WINDOW_MS));
	vi.mocked(getAuthConfig).mockReturnValue({
		baseURL: "https://app.test",
		secret: "test-secret-test-secret-test-secret-0123",
		trustedIpHeader: "cf-connecting-ip",
	} as never);
	vi.mocked(getAuthRateLimit).mockReturnValue({ enabled: true } as never);
	vi.mocked(sendNoAccountEmail).mockResolvedValue(undefined as never);
});

afterEach(() => {
	vi.useRealTimers();
});

describe("requestEmailCode", () => {
	it("login with no account: sends the no-account email and returns no-account", async () => {
		mockDb([]); // lookup finds no user

		const result = await requestEmailCode({ email: "nobody@test.dev", mode: "login" });
		await runAfterResponse();

		expect(result).toEqual({ outcome: "no-account" });
		expect(sendNoAccountEmail).toHaveBeenCalledTimes(1);
		expect(sendNoAccountEmail).toHaveBeenCalledWith(
			"nobody@test.dev",
			"https://app.test/signup",
		);
	});

	it("answers before the no-account email is sent", async () => {
		mockDb([]);
		// A provider that never answers: the response must not wait for it.
		vi.mocked(sendNoAccountEmail).mockReturnValue(new Promise<void>(() => {}) as never);

		const result = await requestEmailCode({ email: "slow@test.dev", mode: "login" });

		expect(result).toEqual({ outcome: "no-account" });
		expect(sendNoAccountEmail).not.toHaveBeenCalled();
		expect(h.pending).toHaveLength(1);
	});

	it("login with an existing account: returns send-otp and does not email", async () => {
		mockDb([{ id: "user-1" }]); // lookup finds a user

		const result = await requestEmailCode({ email: "someone@test.dev", mode: "login" });
		await runAfterResponse();

		expect(result).toEqual({ outcome: "send-otp" });
		expect(sendNoAccountEmail).not.toHaveBeenCalled();
	});

	it("signup always returns send-otp without checking the DB or emailing", async () => {
		mockDb([]); // would be empty, but signup must not consult it

		const result = await requestEmailCode({ email: "newuser@test.dev", mode: "signup" });
		await runAfterResponse();

		expect(result).toEqual({ outcome: "send-otp" });
		// signup short-circuits before the account lookup / no-account email
		expect(getServiceDb).not.toHaveBeenCalled();
		expect(sendNoAccountEmail).not.toHaveBeenCalled();
	});

	it("normalizes the email (trim + lowercase) for both the lookup and the email", async () => {
		const { whereSpy } = mockDb([]); // no account → exercises the email path

		const result = await requestEmailCode({ email: "  MixedCase@Test.DEV  ", mode: "login" });
		await runAfterResponse();

		expect(result).toEqual({ outcome: "no-account" });
		// the lookup ran (predicate captured) and the email used the normalized address
		expect(whereSpy).toHaveBeenCalledTimes(1);
		expect(sendNoAccountEmail).toHaveBeenCalledWith(
			"mixedcase@test.dev",
			"https://app.test/signup",
		);
	});

	it("uses the configured baseURL for the signup link", async () => {
		vi.mocked(getAuthConfig).mockReturnValue({
			baseURL: "https://other.example",
			secret: "test-secret-test-secret-test-secret-0123",
			trustedIpHeader: "cf-connecting-ip",
		} as never);
		mockDb([]);

		await requestEmailCode({ email: "x@test.dev", mode: "login" });
		await runAfterResponse();

		expect(sendNoAccountEmail).toHaveBeenCalledWith(
			"x@test.dev",
			"https://other.example/signup",
		);
	});

	it("swallows a failing no-account email and still returns no-account", async () => {
		mockDb([]);
		vi.mocked(sendNoAccountEmail).mockRejectedValue(new Error("SES down") as never);
		const errSpy = vi.spyOn(log, "error").mockImplementation(() => undefined);

		const result = await requestEmailCode({ email: "boom@test.dev", mode: "login" });
		await runAfterResponse();

		expect(result).toEqual({ outcome: "no-account" });
		// The caught error goes to the logger under `err`, so its serializer decides what is written.
		expect(errSpy).toHaveBeenCalledWith("[auth] no-account email failed", {
			err: expect.objectContaining({ message: "SES down" }),
		});
		errSpy.mockRestore();
	});
});

describe("requestEmailCode limits", () => {
	const perAddress = EMAIL_STEP_LIMITS["request-address-network"];
	const perMailbox = EMAIL_STEP_LIMITS["request-mailbox"];
	const perNetwork = EMAIL_STEP_LIMITS["request-network"];

	it("refuses an address over its limit on one network, sending and reading nothing", async () => {
		mockDb([]);
		for (let i = 0; i < perAddress; i++) {
			expect(await requestEmailCode({ email: "flood@test.dev", mode: "login" })).toEqual({
				outcome: "no-account",
			});
		}
		await runAfterResponse();
		vi.mocked(sendNoAccountEmail).mockClear();
		vi.mocked(getServiceDb).mockClear();

		// Spelled differently, it is still the same address.
		const result = await requestEmailCode({ email: " FLOOD@test.dev", mode: "login" });
		await runAfterResponse();

		expect(result).toEqual({ outcome: "rate-limited" });
		expect(sendNoAccountEmail).not.toHaveBeenCalled();
		expect(getServiceDb).not.toHaveBeenCalled();
	});

	it("does not let requests from one network refuse the address on another", async () => {
		mockDb([{ id: "user-1" }]);
		h.ip = "198.51.100.66"; // someone else, asking for the owner's address
		for (let i = 0; i <= perAddress; i++) await requestEmailCode({ email: "owner@test.dev", mode: "login" });
		expect((await requestEmailCode({ email: "owner@test.dev", mode: "login" })).outcome).toBe("rate-limited");

		h.ip = "203.0.113.50"; // the owner
		expect((await requestEmailCode({ email: "owner@test.dev", mode: "login" })).outcome).toBe("send-otp");
	});

	it("bounds the mail one mailbox is sent across networks and +tags, without refusing anyone", async () => {
		mockDb([]);
		for (let i = 0; i < perMailbox; i++) {
			h.ip = `198.51.100.${i + 1}`;
			expect((await requestEmailCode({ email: `inbox+${i}@test.dev`, mode: "login" })).outcome).toBe("no-account");
		}
		await runAfterResponse();
		vi.mocked(sendNoAccountEmail).mockClear();

		// Over the ceiling the answer does not change; the email is just not sent.
		h.ip = "198.51.100.200";
		expect((await requestEmailCode({ email: "inbox+new@test.dev", mode: "login" })).outcome).toBe("no-account");
		await runAfterResponse();
		expect(sendNoAccountEmail).not.toHaveBeenCalled();
		// A different mailbox is untouched.
		expect((await requestEmailCode({ email: "other@test.dev", mode: "login" })).outcome).toBe("no-account");
		await runAfterResponse();
		expect(sendNoAccountEmail).toHaveBeenCalledTimes(1);
	});

	it("looks the account up by the address as typed, never by its mailbox", async () => {
		const { whereSpy } = mockDb([]);
		await requestEmailCode({ email: "Someone+Tag@test.dev", mode: "login" });
		await runAfterResponse();

		expect(whereSpy).toHaveBeenCalledTimes(1);
		expect(sendNoAccountEmail).toHaveBeenCalledWith("someone+tag@test.dev", "https://app.test/signup");
	});

	it("never lets requests for an inbox from elsewhere refuse a registered owner", async () => {
		mockDb([{ id: "user-1" }]);
		for (let i = 0; i < perMailbox * 2; i++) {
			h.ip = `198.51.100.${i + 1}`;
			await requestEmailCode({ email: "owner@test.dev", mode: "login" });
		}
		h.ip = "203.0.113.50";
		expect((await requestEmailCode({ email: "owner@test.dev", mode: "login" })).outcome).toBe("send-otp");
	});

	it("answers a registered and an unregistered address the same once over the limit", async () => {
		mockDb([{ id: "user-1" }]);
		for (let i = 0; i <= perAddress; i++) await requestEmailCode({ email: "has@test.dev", mode: "login" });
		mockDb([]);
		for (let i = 0; i <= perAddress; i++) await requestEmailCode({ email: "none@test.dev", mode: "login" });

		mockDb([{ id: "user-1" }]);
		const known = await requestEmailCode({ email: "has@test.dev", mode: "login" });
		mockDb([]);
		const unknown = await requestEmailCode({ email: "none@test.dev", mode: "login" });

		expect(known).toEqual({ outcome: "rate-limited" });
		expect(unknown).toEqual(known);
	});

	it("counts sign-up requests against the same address limit", async () => {
		mockDb([]);
		for (let i = 0; i < perAddress; i++) {
			expect((await requestEmailCode({ email: "su@test.dev", mode: "signup" })).outcome).toBe("send-otp");
		}
		expect(await requestEmailCode({ email: "su@test.dev", mode: "login" })).toEqual({
			outcome: "rate-limited",
		});
	});

	it("admits the address again once the window has passed", async () => {
		mockDb([]);
		for (let i = 0; i < perAddress; i++) await requestEmailCode({ email: "later@test.dev", mode: "login" });
		expect((await requestEmailCode({ email: "later@test.dev", mode: "login" })).outcome).toBe("rate-limited");

		vi.setSystemTime(new Date(Date.now() + EMAIL_STEP_WINDOW_MS));

		expect((await requestEmailCode({ email: "later@test.dev", mode: "login" })).outcome).toBe("no-account");
	});

	it("refuses a network over its limit, whatever the address, and leaves other networks alone", async () => {
		mockDb([]);
		for (let i = 0; i < perNetwork; i++) {
			expect((await requestEmailCode({ email: `n${i}@test.dev`, mode: "login" })).outcome).toBe("no-account");
		}
		expect((await requestEmailCode({ email: "fresh@test.dev", mode: "login" })).outcome).toBe("rate-limited");

		h.ip = "198.51.100.9";
		expect((await requestEmailCode({ email: "fresh@test.dev", mode: "login" })).outcome).toBe("no-account");
	});

	it("counts an IPv6 client by its /64", async () => {
		mockDb([]);
		for (let i = 0; i < perNetwork; i++) {
			h.ip = `2001:db8:1:2::${(i + 1).toString(16)}`;
			await requestEmailCode({ email: `v6-${i}@test.dev`, mode: "login" });
		}
		h.ip = "2001:db8:1:2::ffff";
		expect((await requestEmailCode({ email: "v6-new@test.dev", mode: "login" })).outcome).toBe("rate-limited");
	});

	it("still limits per address when no trusted client address is known", async () => {
		h.ip = null;
		mockDb([]);
		for (let i = 0; i < perNetwork + 1; i++) {
			expect((await requestEmailCode({ email: `x${i}@test.dev`, mode: "login" })).outcome).toBe("no-account");
		}
		for (let i = 0; i < perAddress - 1; i++) await requestEmailCode({ email: "x0@test.dev", mode: "login" });
		expect((await requestEmailCode({ email: "x0@test.dev", mode: "login" })).outcome).toBe("rate-limited");
	});

	it("applies no limit when the auth rate limit is switched off", async () => {
		vi.mocked(getAuthRateLimit).mockReturnValue({ enabled: false } as never);
		mockDb([]);
		for (let i = 0; i < perAddress * 3; i++) {
			expect((await requestEmailCode({ email: "e2e@test.dev", mode: "login" })).outcome).toBe("no-account");
		}
	});
});
