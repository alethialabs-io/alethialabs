// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// The forensic session record's IP comes from the same header the auth throttle trusts, so the two
// can never disagree about who a request came from.

import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/config/auth", () => ({
	getAuthConfig: () => ({ trustedIpHeader: "cf-connecting-ip" }),
	getAuthRateLimit: () => ({ enabled: true }),
}));
// The guard's operator resolution loads the whole auth stack; provenance needs none of it.
vi.mock("@/lib/breakglass/auth", () => ({ resolveBreakglassOperator: vi.fn() }));
vi.mock("@/lib/breakglass/config", () => ({ isBreakglassEnabled: vi.fn() }));

import { requestProvenance } from "@/lib/breakglass/guard";

/** Builds a request carrying the given headers. */
function req(headers: Record<string, string>): Request {
	return new Request("https://console.example.com/api/breakglass/session", { headers });
}

describe("break-glass request provenance", () => {
	it("records the trusted header's IP and the user agent", () => {
		expect(
			requestProvenance(
				req({ "cf-connecting-ip": "203.0.113.9", "x-forwarded-for": "198.51.100.1", "user-agent": "UA/1" }),
			),
		).toEqual({ ip: "203.0.113.9", userAgent: "UA/1" });
	});

	it("does not fall back to X-Forwarded-For when the trusted header is absent", () => {
		expect(requestProvenance(req({ "x-forwarded-for": "198.51.100.1, 10.0.0.1" })).ip).toBeNull();
	});

	it("records null for a trusted header that is not an IP", () => {
		expect(requestProvenance(req({ "cf-connecting-ip": "not-an-ip" })).ip).toBeNull();
	});
});
