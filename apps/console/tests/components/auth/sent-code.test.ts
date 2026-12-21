// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The record the sign-in form's email gate reads (components/auth/sent-code.ts, #6953): what the
// server last did for an address in this tab, for as long as the code it sent can be used.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	clearSentCode,
	readLatestSentCode,
	readSentCode,
	RESEND_COOLDOWNS_S,
	resendCooldownLeft,
	SENT_CODE_KEY,
	SENT_CODE_TTL_MS,
	writeSentCode,
} from "@/components/auth/sent-code";

const NOW = 1_800_000_000_000;

beforeEach(() => {
	sessionStorage.clear();
	clearSentCode();
});

afterEach(() => {
	vi.restoreAllMocks();
});

describe("the sent-code record", () => {
	it("answers for the same mode and address, however the address was typed", () => {
		writeSentCode("login", " Ada@Example.com ", "code", NOW);
		expect(readSentCode("login", "ada@example.com", NOW)).toMatchObject({ route: "code", email: "ada@example.com" });
	});

	it("answers nothing for another address or the other mode", () => {
		writeSentCode("login", "ada@example.com", "no-account", NOW);
		expect(readSentCode("login", "grace@example.com", NOW)).toBeNull();
		expect(readSentCode("signup", "ada@example.com", NOW)).toBeNull();
	});

	it("lasts as long as the code does, and no longer", () => {
		writeSentCode("login", "ada@example.com", "code", NOW);
		expect(readSentCode("login", "ada@example.com", NOW + SENT_CODE_TTL_MS)).not.toBeNull();
		expect(readSentCode("login", "ada@example.com", NOW + SENT_CODE_TTL_MS + 1)).toBeNull();
		expect(readSentCode("login", "ada@example.com", NOW - 1)).toBeNull();
	});

	it("keeps only the latest answer, and clear forgets it", () => {
		writeSentCode("login", "ada@example.com", "code", NOW);
		writeSentCode("login", "grace@example.com", "code", NOW);
		expect(readSentCode("login", "ada@example.com", NOW)).toBeNull();
		clearSentCode();
		expect(readSentCode("login", "grace@example.com", NOW)).toBeNull();
		expect(sessionStorage.getItem(SENT_CODE_KEY)).toBeNull();
	});

	it("reads a record it cannot parse as none", () => {
		sessionStorage.setItem(SENT_CODE_KEY, "{not json");
		expect(readSentCode("login", "ada@example.com", NOW)).toBeNull();
		sessionStorage.setItem(SENT_CODE_KEY, JSON.stringify({ mode: "login", email: "ada@example.com" }));
		expect(readSentCode("login", "ada@example.com", NOW)).toBeNull();
	});

	it("keeps the record in the page when sessionStorage refuses", () => {
		vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
			throw new Error("blocked");
		});
		vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
			throw new Error("blocked");
		});
		writeSentCode("login", "ada@example.com", "code", NOW);
		expect(readSentCode("login", "ada@example.com", NOW)).toMatchObject({ route: "code" });
	});
});

describe("the Resend wait (#8271)", () => {
	it("keeps how many resends led to the send, and reads an older record as a first send", () => {
		writeSentCode("login", "ada@example.com", "code", NOW, 2);
		expect(readSentCode("login", "ada@example.com", NOW)).toMatchObject({ resends: 2 });
		sessionStorage.setItem(
			SENT_CODE_KEY,
			JSON.stringify({ mode: "login", email: "ada@example.com", route: "code", sentAt: NOW }),
		);
		expect(readSentCode("login", "ada@example.com", NOW)).toMatchObject({ resends: 0 });
	});

	it("counts down from the send time, rounding up, and opens at zero", () => {
		const record = { sentAt: NOW, resends: 0 };
		expect(resendCooldownLeft(record, NOW)).toBe(30);
		expect(resendCooldownLeft(record, NOW + 10_000)).toBe(20);
		expect(resendCooldownLeft(record, NOW + 29_001)).toBe(1);
		expect(resendCooldownLeft(record, NOW + 30_000)).toBe(0);
		expect(resendCooldownLeft(record, NOW + 120_000)).toBe(0);
	});

	it("escalates with each resend, and the last wait repeats", () => {
		expect(RESEND_COOLDOWNS_S.map((_, resends) => resendCooldownLeft({ sentAt: NOW, resends }, NOW))).toEqual([
			30, 60, 120, 300,
		]);
		expect(resendCooldownLeft({ sentAt: NOW, resends: 9 }, NOW)).toBe(300);
	});
});

describe("readLatestSentCode — where a refreshed code step learns its address", () => {
	it("answers with the address for this mode, so the URL never has to carry it", () => {
		writeSentCode("signup", " Ada@Example.com ", "code", NOW);
		expect(readLatestSentCode("signup", NOW + 1000)).toMatchObject({ email: "ada@example.com", route: "code" });
	});

	it("never answers for the other mode, an expired code, or an empty tab", () => {
		expect(readLatestSentCode("signup", NOW)).toBeNull();
		writeSentCode("login", "ada@example.com", "code", NOW);
		expect(readLatestSentCode("signup", NOW)).toBeNull();
		expect(readLatestSentCode("login", NOW + SENT_CODE_TTL_MS + 1)).toBeNull();
	});
});
