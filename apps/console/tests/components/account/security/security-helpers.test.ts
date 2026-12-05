// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// EDN-E9-UI (#8656) — the pure parts of Sign-in security and the step-up screens: what a passkey
// failure means, the default passkey name, the grouped seed, the recovery-code file, the parse of the
// module's status and the passkey plugin's rows, which organizations a person falls short of, which
// lifetime limit ended a session, and the passkey sign-in's quiet autofill abort.

import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { lifetimeLimitOf } from "@/app/(public)/step-up/second-factor/step-up-read";
import { shouldReportPasskeyFailure } from "@/components/auth/passkey/passkey-sign-in";
import { parseFactorStatus, parsePasskeyRow } from "@/components/account/security/factor-reads";
import {
	defaultPasskeyName,
	groupedSecret,
	passkeyFailureOf,
	passkeyKindLabel,
	recoveryCodesFileName,
	recoveryCodesText,
	recoveryCodeUsedMessage,
	unusedCodesPhrase,
} from "@/components/account/security/security-copy";
import { unmetRequirements } from "@/components/account/security/sign-in-security";

describe("passkeyFailureOf", () => {
	it("reads the module's proof refusal, a cancelled prompt and a key already on the account", () => {
		expect(passkeyFailureOf({ code: "SECOND_FACTOR_REQUIRED" })).toBe("second-factor-required");
		expect(passkeyFailureOf({ code: "ERROR_CEREMONY_ABORTED" })).toBe("cancelled");
		expect(passkeyFailureOf({ code: "AUTH_CANCELLED" })).toBe("cancelled");
		expect(passkeyFailureOf({ code: "ERROR_AUTHENTICATOR_PREVIOUSLY_REGISTERED" })).toBe("already-added");
		expect(passkeyFailureOf({ code: "ERROR_INVALID_RP_ID" })).toBe("unsupported");
		expect(passkeyFailureOf({ code: "SOMETHING_ELSE" })).toBe("other");
		expect(passkeyFailureOf(null)).toBe("other");
	});
});

describe("defaultPasskeyName", () => {
	it("names the browser and the device", () => {
		const mac = "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15";
		const winChrome = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";
		const edge = `${winChrome} Edg/131.0`;
		const iphone = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 Version/17.5 Mobile Safari/604.1";
		expect(defaultPasskeyName(mac)).toBe("Safari on macOS");
		expect(defaultPasskeyName(winChrome)).toBe("Chrome on Windows");
		expect(defaultPasskeyName(edge)).toBe("Edge on Windows");
		expect(defaultPasskeyName(iphone)).toBe("Safari on iOS");
		expect(defaultPasskeyName("curl/8")).toBe("Browser");
	});
});

describe("the authenticator app's seed and the recovery codes", () => {
	it("groups the seed in fours, as an app's manual entry shows it", () => {
		expect(groupedSecret("JBSWY3DPEHPK3PXP4F2A7QKD")).toBe("JBSW Y3DP EHPK 3PXP 4F2A 7QKD");
	});

	it("writes one code per line under a line saying what they are, named for the address", () => {
		const text = recoveryCodesText(["k7m2p-x9qrt", "a4nvc-8hw3e"], "mira@acme.com");
		expect(text.split("\n")).toEqual([
			"Alethia recovery codes for mira@acme.com",
			"Each code works once.",
			"",
			"k7m2p-x9qrt",
			"a4nvc-8hw3e",
			"",
		]);
		expect(recoveryCodesFileName("Mira.Ivanova@acme.com")).toBe("alethia-recovery-codes-mira-ivanova.txt");
		expect(recoveryCodesFileName("@acme.com")).toBe("alethia-recovery-codes.txt");
	});

	it("says how many are left after one was used, and asks for new ones at three or fewer", () => {
		expect(recoveryCodeUsedMessage(7)).toEqual({ title: "Recovery code used. 7 left." });
		expect(recoveryCodeUsedMessage(2)).toEqual({
			title: "Recovery code used. 2 left.",
			description: "Regenerate them in Account settings.",
		});
		expect(unusedCodesPhrase(8, true)).toBe("8 unused recovery codes");
		expect(unusedCodesPhrase(1, false)).toBe("1 unused code");
	});

	it("labels a passkey by where it lives", () => {
		expect(passkeyKindLabel("multiDevice")).toBe("synced passkey");
		expect(passkeyKindLabel("singleDevice")).toBe("this device only");
	});
});

describe("the reads' parse", () => {
	it("reads the module's status, and anything it does not say as absent", () => {
		expect(parseFactorStatus({ totp: { verified: true, recoveryCodesLeft: 8, locked: false }, passkey: true })).toEqual({
			available: true,
			totp: { verified: true, recoveryCodesLeft: 8, locked: false },
			passkey: true,
		});
		expect(parseFactorStatus({ totp: null, passkey: false })).toEqual({ available: true, totp: null, passkey: false });
		expect(parseFactorStatus(null)).toEqual({ available: true, totp: null, passkey: false });
	});

	it("reads a passkey row's name, date and kind, and drops a row without an id", () => {
		expect(parsePasskeyRow({ id: "k1", name: "YubiKey 5C", createdAt: "2026-12-04T10:00:00.000Z", deviceType: "singleDevice" })).toEqual({
			id: "k1",
			name: "YubiKey 5C",
			createdAt: new Date("2026-12-04T10:00:00.000Z"),
			deviceType: "singleDevice",
		});
		expect(parsePasskeyRow({ id: "k2", name: " " })?.name).toBeNull();
		expect(parsePasskeyRow({ name: "no id" })).toBeNull();
	});
});

describe("unmetRequirements", () => {
	const acme = { orgId: "o1", name: "acme", slug: "acme", passkeyOnly: false };
	const vault = { orgId: "o2", name: "vault", slug: "vault", passkeyOnly: true };

	it("names every requiring organization to a person with no factor", () => {
		expect(unmetRequirements([acme, vault], { totp: null, passkey: false })).toEqual([acme, vault]);
	});

	it("names only the passkey-only organization to a person with an app", () => {
		const app = { verified: true, recoveryCodesLeft: 10, locked: false };
		expect(unmetRequirements([acme, vault], { totp: app, passkey: false })).toEqual([vault]);
	});

	it("names nobody to a person with a passkey, and counts an unconfirmed app as nothing", () => {
		expect(unmetRequirements([acme, vault], { totp: null, passkey: true })).toEqual([]);
		const pending = { verified: false, recoveryCodesLeft: 0, locked: false };
		expect(unmetRequirements([acme], { totp: pending, passkey: false })).toEqual([acme]);
	});
});

describe("lifetimeLimitOf", () => {
	const now = new Date("2026-12-05T12:00:00Z");
	const hoursAgo = (h: number) => new Date(now.getTime() - h * 3_600_000);

	it("names the absolute lifetime first, as the gate checks it", () => {
		const session = { createdAt: hoursAgo(13), lastActiveAt: hoursAgo(2) };
		expect(lifetimeLimitOf({ maxAgeMinutes: 720, idleMinutes: 60 }, session, now)).toBe("absolute");
	});

	it("names the idle timeout, from the last activity or else from the start", () => {
		expect(lifetimeLimitOf({ maxAgeMinutes: 720, idleMinutes: 60 }, { createdAt: hoursAgo(5), lastActiveAt: hoursAgo(2) }, now)).toBe("idle");
		expect(lifetimeLimitOf({ maxAgeMinutes: null, idleMinutes: 60 }, { createdAt: hoursAgo(2), lastActiveAt: null }, now)).toBe("idle");
		expect(lifetimeLimitOf({ maxAgeMinutes: null, idleMinutes: null }, { createdAt: hoursAgo(900), lastActiveAt: null }, now)).toBeNull();
	});
});

describe("shouldReportPasskeyFailure", () => {
	it("stays quiet when the browser ends an autofill ceremony, and reports a pressed button that failed", () => {
		expect(shouldReportPasskeyFailure(true, { code: "ERROR_CEREMONY_ABORTED" })).toBe(false);
		expect(shouldReportPasskeyFailure(true, { code: "AUTH_CANCELLED" })).toBe(false);
		expect(shouldReportPasskeyFailure(true, { code: "PASSKEY_NOT_FOUND" })).toBe(true);
		expect(shouldReportPasskeyFailure(false, { code: "AUTH_CANCELLED" })).toBe(true);
		expect(shouldReportPasskeyFailure(false, null)).toBe(false);
	});
});
