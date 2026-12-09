// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The trial's server seams (lib/billing/trial/index.ts, REL-L19 #6907): the offer is paid checkout's
// own seller-aware predicate, a start spends every ceiling or none, and a refusal names the ceiling that was full. The
// store is replaced (its SQL is exercised against Postgres in tests/integration/trial-ceilings.test.ts);
// the decision and the market predicate are real.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const store = vi.hoisted(() => ({
	reserveTrialSlots: vi.fn(),
	releaseTrialSlots: vi.fn(),
	peekFullCounter: vi.fn(),
}));
vi.mock("@/lib/billing/trial/store", () => store);
const request = vi.hoisted(() => ({ headers: vi.fn() }));
vi.mock("next/headers", () => request);
// A live direct sale needs NRA_ESHOP_NUMBER to equal the number the imprint publishes
// (LEGAL_ENTITY.eShopRegistrationNumber, null until the NRA issues it), so the live fixtures below run
// against a package that publishes theirs.
vi.mock("@repo/legal/entity", async (importActual) => {
	const actual = await importActual<typeof import("@repo/legal/entity")>();
	return { ...actual, LEGAL_ENTITY: { ...actual.LEGAL_ENTITY, eShopRegistrationNumber: "RF0001234" } };
});

import { ABUSE_LIMITS } from "@/lib/abuse/limits";
import { paidSalesOpen, TEST_MODE_MARKET_FLAG } from "@/lib/billing/eligibility";
import { trialNetworkKey } from "@/lib/billing/trial/ceilings";
import {
	personTrialAvailable,
	releaseTrial,
	reserveTrial,
	TrialNotAllowedError,
	trialSalesOpen,
} from "@/lib/billing/trial";
import type { TrialCounter } from "@/lib/billing/trial/ceilings";
import { getAuthConfig } from "@/lib/config/auth";
import { log } from "@/lib/observability/log";

/** The counters the last reservation was asked for. */
function reservedCounters(): TrialCounter[] {
	const call = store.reserveTrialSlots.mock.calls.at(-1);
	if (!call) throw new Error("reserveTrialSlots was not called");
	return call[0];
}

beforeEach(() => {
	vi.clearAllMocks();
	request.headers.mockResolvedValue(new Headers({ [getAuthConfig().trustedIpHeader]: "198.51.100.7" }));
	store.reserveTrialSlots.mockImplementation(async (counters: TrialCounter[]) => ({
		ok: true,
		slots: counters.map((c) => ({ key: c.key, windowStart: new Date(0) })),
	}));
});

afterEach(() => {
	vi.restoreAllMocks();
});

type Env = Readonly<Record<string, string | undefined>>;

/** A complete, coherent Paddle SANDBOX configuration (fake values of the right shapes). */
const PADDLE_SANDBOX: Env = {
	PADDLE_ENVIRONMENT: "sandbox",
	PADDLE_API_KEY: "pdl_sdbx_apikey_example",
	PADDLE_WEBHOOK_SECRET: "pdl_ntfset_example",
	NEXT_PUBLIC_PADDLE_CLIENT_TOKEN: "test_example",
	PADDLE_PRICE_PRO: "pri_example",
	NEXT_PUBLIC_APP_URL: "https://console.example.test",
};

/** The same Paddle configuration on a LIVE key. */
const PADDLE_LIVE: Env = {
	...PADDLE_SANDBOX,
	PADDLE_ENVIRONMENT: "live",
	PADDLE_API_KEY: "pdl_live_apikey_example",
	NEXT_PUBLIC_PADDLE_CLIENT_TOKEN: "live_example",
};

/**
 * A LIVE direct (Stripe, Alethia-as-seller) sale, fully configured, with the first sale day moved into
 * the past so the rows below measure the keys and not today's date (direct-card.test.ts measures the day).
 */
const STRIPE_DIRECT_LIVE: Env = {
	STRIPE_SECRET_KEY: "sk_live_example",
	STRIPE_CARD_CHECKOUT: "1",
	NRA_ESHOP_NUMBER: "RF0001234",
	STRIPE_TAX_ENABLED: "true",
	DIRECT_SALE_OPENS_ON: "2026-01-01",
};

// The offer follows paid checkout, per provider and per basis (#8376's seller-aware rule). Every row is
// asserted against `paidSalesOpen` too, so the trial and the upgrade sheet cannot drift apart.
const OFFER_CELLS: ReadonlyArray<[string, Env, boolean]> = [
	["no provider, nothing set", {}, false],
	["no provider, Stripe test key + the release gate's flag", { STRIPE_SECRET_KEY: "sk_test_x", [TEST_MODE_MARKET_FLAG]: "1" }, true],
	["no provider, live key + the flag", { STRIPE_SECRET_KEY: "sk_live_x", [TEST_MODE_MARKET_FLAG]: "1" }, false],
	["no provider, test key without the flag", { STRIPE_SECRET_KEY: "sk_test_x" }, false],
	["no provider, live direct sale configured (needs a Stripe provider)", STRIPE_DIRECT_LIVE, false],
	["stripe, live key, direct sale not configured", { BILLING_PROVIDER: "stripe", STRIPE_SECRET_KEY: "sk_live_x" }, false],
	["stripe, live direct sale configured", { ...STRIPE_DIRECT_LIVE, BILLING_PROVIDER: "stripe" }, true],
	["stripe, direct sale without Stripe Tax", { ...STRIPE_DIRECT_LIVE, STRIPE_TAX_ENABLED: undefined, BILLING_PROVIDER: "stripe" }, false],
	["stripe, direct sale without the NRA e-shop number", { ...STRIPE_DIRECT_LIVE, NRA_ESHOP_NUMBER: undefined, BILLING_PROVIDER: "stripe" }, false],
	["stripe, test key + the flag", { BILLING_PROVIDER: "stripe", STRIPE_SECRET_KEY: "sk_test_x", [TEST_MODE_MARKET_FLAG]: "1" }, true],
	["stripe, a Paddle sandbox set (the waiver is Paddle's only)", { ...PADDLE_SANDBOX, BILLING_PROVIDER: "stripe" }, false],
	["paddle, nothing set", { BILLING_PROVIDER: "paddle" }, false],
	["paddle sandbox", { ...PADDLE_SANDBOX, BILLING_PROVIDER: "paddle" }, true],
	["paddle live key", { ...PADDLE_LIVE, BILLING_PROVIDER: "paddle" }, false],
	["paddle, a Stripe test key + flag (the waiver is Stripe's only)", { BILLING_PROVIDER: "paddle", STRIPE_SECRET_KEY: "sk_test_x", [TEST_MODE_MARKET_FLAG]: "1" }, false],
	["paddle, a live Stripe direct sale set", { ...STRIPE_DIRECT_LIVE, BILLING_PROVIDER: "paddle" }, false],
];

describe("trialSalesOpen", () => {
	it.each(OFFER_CELLS)("%s → %s", (_label, env, open) => {
		expect(trialSalesOpen(env)).toBe(open);
		expect(trialSalesOpen(env)).toBe(paidSalesOpen(env));
	});
});

describe("reserveTrial", () => {
	it("spends the organization, the person and the request's network together", async () => {
		const reservation = await reserveTrial({ orgId: "org-1", email: "ada@example.test" });
		const counters = reservedCounters();
		expect(counters.map((c) => c.refusal)).toEqual(["trial_org_used", "trial_person_limit", "trial_network_limit"]);
		expect(counters[2]?.key).toBe(trialNetworkKey("198.51.100.7", getAuthConfig().secret));
		expect(reservation.slots).toHaveLength(3);
	});

	it("does not count a network when the request has no trusted client address, and says so", async () => {
		request.headers.mockResolvedValue(new Headers());
		const warned = vi.spyOn(log, "warn").mockImplementation(() => {});
		await reserveTrial({ orgId: "org-1", email: "ada@example.test" });
		expect(reservedCounters().map((c) => c.refusal)).toEqual(["trial_org_used", "trial_person_limit"]);
		expect(warned).toHaveBeenCalledWith(expect.stringMatching(/no trusted client address/));
	});

	it("has no network to count outside a request", async () => {
		request.headers.mockRejectedValue(new Error("headers() was called outside a request scope"));
		vi.spyOn(log, "warn").mockImplementation(() => {});
		await reserveTrial({ orgId: "org-1", email: "ada@example.test" });
		expect(reservedCounters()).toHaveLength(2);
	});

	it.each([
		["trial_org_used", /organization has already used/],
		["trial_person_limit", /account has already used/],
		["trial_network_limit", /from your network/],
	] as const)("throws %s with its message, logging the reason only", async (refusal, message) => {
		store.reserveTrialSlots.mockImplementation(async (counters: TrialCounter[]) => ({
			ok: false,
			refused: counters.find((c) => c.refusal === refusal),
		}));
		const warned = vi.spyOn(log, "warn").mockImplementation(() => {});
		const attempt = reserveTrial({ orgId: "org-1", email: "ada@example.test" });
		await expect(attempt).rejects.toBeInstanceOf(TrialNotAllowedError);
		await expect(attempt).rejects.toThrow(message);
		expect(warned).toHaveBeenCalledWith("[billing] trial start refused by a ceiling", { reason: refusal });
		expect(JSON.stringify(warned.mock.calls)).not.toContain("198.51");
		expect(JSON.stringify(warned.mock.calls)).not.toContain("ada@");
	});

	it("propagates a store failure, so the trial does not start", async () => {
		store.reserveTrialSlots.mockRejectedValue(new Error("database unavailable"));
		await expect(reserveTrial({ orgId: "org-1", email: "ada@example.test" })).rejects.toThrow(/database unavailable/);
	});
});

describe("releaseTrial", () => {
	it("gives the slots back", async () => {
		const slots = [{ key: "trial:org:org-1", windowStart: new Date(0) }];
		await releaseTrial({ slots });
		expect(store.releaseTrialSlots).toHaveBeenCalledWith(slots);
	});

	it("logs and swallows a failed release, so the caller's own failure is the one reported", async () => {
		store.releaseTrialSlots.mockRejectedValue(new Error("boom"));
		const logged = vi.spyOn(log, "error").mockImplementation(() => {});
		await expect(releaseTrial({ slots: [] })).resolves.toBeUndefined();
		expect(logged).toHaveBeenCalledWith("[billing] trial reservation release failed", { error: "Error" });
	});
});

describe("personTrialAvailable", () => {
	it("peeks at the person counter alone, under the table's per-person number", async () => {
		store.peekFullCounter.mockResolvedValue(null);
		expect(await personTrialAvailable("ada@example.test")).toBe(true);
		const [counters] = store.peekFullCounter.mock.calls[0] ?? [];
		expect(counters).toHaveLength(1);
		expect(counters?.[0]).toMatchObject({
			refusal: "trial_person_limit",
			limit: ABUSE_LIMITS.trial_per_person.defaultValue,
		});
	});

	it("is false once the person counter is full", async () => {
		store.peekFullCounter.mockImplementation(async (counters: TrialCounter[]) => counters[0]);
		expect(await personTrialAvailable("ada@example.test")).toBe(false);
	});
});
