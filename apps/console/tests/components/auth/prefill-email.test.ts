// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The per-tab hand-off of an address between /login and /signup (components/auth/prefill-email.ts),
// which replaced `?email=` in the URL so the address reaches no log, analytics page view or Referer.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	clearPrefillEmail,
	PREFILL_EMAIL_KEY,
	PREFILL_EMAIL_TTL_MS,
	readPrefillEmail,
	writePrefillEmail,
} from "@/components/auth/prefill-email";

const NOW = 1_800_000_000_000;

beforeEach(() => {
	sessionStorage.clear();
	clearPrefillEmail();
});

afterEach(() => {
	vi.restoreAllMocks();
});

describe("the address hand-off", () => {
	it("hands over the trimmed address within its lifetime, in sessionStorage only", () => {
		writePrefillEmail("  ada@example.com ", NOW);
		expect(readPrefillEmail(NOW + 1000)).toBe("ada@example.com");
		expect(sessionStorage.getItem(PREFILL_EMAIL_KEY)).toContain("ada@example.com");
		expect(localStorage.getItem(PREFILL_EMAIL_KEY)).toBeNull();
	});

	it("expires, and never answers for a time before it was written", () => {
		writePrefillEmail("ada@example.com", NOW);
		expect(readPrefillEmail(NOW + PREFILL_EMAIL_TTL_MS + 1)).toBeNull();
		expect(readPrefillEmail(NOW - 1)).toBeNull();
	});

	it("writes nothing for an empty address, and forgets on clear", () => {
		writePrefillEmail("   ", NOW);
		expect(readPrefillEmail(NOW)).toBeNull();
		writePrefillEmail("ada@example.com", NOW);
		clearPrefillEmail();
		expect(readPrefillEmail(NOW)).toBeNull();
	});

	it("ignores a malformed stored value", () => {
		sessionStorage.setItem(PREFILL_EMAIL_KEY, "{not json");
		expect(readPrefillEmail(NOW)).toBeNull();
		sessionStorage.setItem(PREFILL_EMAIL_KEY, JSON.stringify({ email: 3, at: NOW }));
		expect(readPrefillEmail(NOW)).toBeNull();
	});

	it("falls back to the in-page copy when storage cannot be used", () => {
		vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
			throw new Error("blocked");
		});
		vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
			throw new Error("blocked");
		});
		writePrefillEmail("ada@example.com", NOW);
		expect(readPrefillEmail(NOW)).toBe("ada@example.com");
	});
});
