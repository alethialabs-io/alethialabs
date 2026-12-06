// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// EDN-E4 (#6939): what Check a license answers (B2, B3), the license notice bar's decision (A2–A4,
// Q4), and the page read's licensee rule (Q8). The enterprise module's raw answer is untrusted input,
// so the malformed cases are as important as the good ones. Expected values are written by hand.

import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/enterprise", () => ({ getEnterprise: () => null }));

import { licenseCheckResultOf } from "@/lib/license/check";
import { licenseNoticeFor } from "@/lib/license/notice";
import { licensePageReadOf } from "@/lib/license/read";
import type { InstanceEdition, InstanceLicense } from "@/types/edition.types";

const NOW = new Date("2026-12-06T12:00:00Z");

/** A license the instance runs now, ending 24 Dec 2026, granting two capabilities. */
function current(overrides: Partial<InstanceEdition> = {}): InstanceEdition {
	return {
		deployment: "self-managed",
		edition: "enterprise",
		offering: "enterprise",
		license: {
			state: "expiring",
			subject: "Example GmbH",
			tier: "enterprise",
			expiresAt: "2026-12-24T00:00:00.000Z",
			graceEndsAt: "2027-01-23T00:00:00.000Z",
		},
		capabilitySource: "instance-license",
		capabilities: ["organizations", "teams"],
		features: [],
		diagnostic: "ok",
		...overrides,
	};
}

/** A verified report for a license that is active until 1 Dec 2027. */
const VERIFIED = {
	outcome: "verified",
	installed: false,
	license: {
		state: "active",
		subject: "Example GmbH",
		tier: "enterprise",
		expiresAt: "2027-12-01T00:00:00.000Z",
		graceEndsAt: "2027-12-31T00:00:00.000Z",
	},
	capabilities: ["teams", "organizations", "sso", "not-a-capability-this-build-knows"],
};

describe("licenseCheckResultOf", () => {
	it("a valid license: what it unlocks in display order, the change from now, and what it replaces", () => {
		expect(licenseCheckResultOf(VERIFIED, current())).toEqual({
			kind: "valid",
			subject: "Example GmbH",
			tier: "enterprise",
			expiresAt: "2027-12-01T00:00:00.000Z",
			graceEndsAt: "2027-12-31T00:00:00.000Z",
			capabilities: ["organizations", "teams", "sso"],
			capabilityDelta: 1,
			replaces: { expiresAt: "2026-12-24T00:00:00.000Z" },
		});
	});

	it("replaces nothing when no license is installed", () => {
		const none = current({ license: { state: "none", subject: null, tier: null, expiresAt: null, graceEndsAt: null }, capabilities: [] });
		const result = licenseCheckResultOf(VERIFIED, none);
		expect(result.kind === "valid" ? result.replaces : "not valid").toBeNull();
		expect(result.kind === "valid" ? result.capabilityDelta : "not valid").toBe(3);
	});

	it("the running license is 'installed'", () => {
		expect(licenseCheckResultOf({ ...VERIFIED, installed: true }, current())).toEqual({ kind: "installed" });
	});

	it("a license past its grace is 'expired', with its dates, never an error", () => {
		const expired = { ...VERIFIED, license: { ...VERIFIED.license, state: "expired" }, capabilities: [] };
		expect(licenseCheckResultOf(expired, current())).toEqual({
			kind: "expired",
			subject: "Example GmbH",
			expiresAt: "2027-12-01T00:00:00.000Z",
			graceEndsAt: "2027-12-31T00:00:00.000Z",
		});
	});

	it("the two refusals pass through with no reason attached", () => {
		expect(licenseCheckResultOf({ outcome: "not-a-license" }, current())).toEqual({ kind: "not-a-license" });
		expect(licenseCheckResultOf({ outcome: "unusable", reason: "signature" }, current())).toEqual({ kind: "unusable" });
	});

	it("a verified report whose state grants nothing it could name is 'unusable'", () => {
		expect(licenseCheckResultOf({ ...VERIFIED, license: { ...VERIFIED.license, state: "invalid" } }, current())).toEqual({
			kind: "unusable",
		});
	});

	it("an answer that is not the stated shape is a failed check, never a valid license", () => {
		expect(licenseCheckResultOf(null, current())).toEqual({ kind: "failed" });
		expect(licenseCheckResultOf({ outcome: "verified" }, current())).toEqual({ kind: "failed" });
		expect(licenseCheckResultOf({ ...VERIFIED, capabilities: [1] }, current())).toEqual({ kind: "failed" });
		expect(licenseCheckResultOf({ ...VERIFIED, license: { state: "trial" } }, current())).toEqual({ kind: "failed" });
	});
});

/** A license in `state`, with the given dates. */
function license(state: InstanceLicense["state"], expiresAt: string | null, graceEndsAt: string | null): InstanceLicense {
	return { state, subject: "Example GmbH", tier: "enterprise", expiresAt, graceEndsAt };
}

describe("licenseNoticeFor", () => {
	it("is shown to license holders only (Q4)", () => {
		expect(licenseNoticeFor(license("grace", "2026-12-02T00:00:00Z", "2027-01-01T00:00:00Z"), false, NOW)).toBeNull();
	});

	it("expiring: calm with more than 7 days left, strong in the last 7", () => {
		expect(licenseNoticeFor(license("expiring", "2026-12-24T00:00:00Z", "2027-01-23T00:00:00Z"), true, NOW)).toEqual({
			kind: "expiring",
			strong: false,
			endsAt: "2026-12-24T00:00:00Z",
			daysLeft: 18,
		});
		expect(licenseNoticeFor(license("expiring", "2026-12-13T00:00:00Z", "2027-01-12T00:00:00Z"), true, NOW)).toEqual({
			kind: "expiring",
			strong: true,
			endsAt: "2026-12-13T00:00:00Z",
			daysLeft: 7,
		});
	});

	it("grace: the days until read-only; expired: the day grace ended", () => {
		expect(licenseNoticeFor(license("grace", "2026-12-02T00:00:00Z", "2027-01-01T00:00:00Z"), true, NOW)).toEqual({
			kind: "grace",
			graceEndsAt: "2027-01-01T00:00:00Z",
			daysLeft: 26,
		});
		expect(licenseNoticeFor(license("expired", "2026-10-01T00:00:00Z", "2026-10-31T00:00:00Z"), true, NOW)).toEqual({
			kind: "expired",
			graceEndedAt: "2026-10-31T00:00:00Z",
		});
	});

	it("an active, missing, invalid or unknown license has no notice", () => {
		for (const state of ["active", "none", "invalid", "unknown"] as const) {
			expect(licenseNoticeFor(license(state, null, null), true, NOW)).toBeNull();
		}
	});
});

describe("licensePageReadOf", () => {
	it("withholds the licensee from anyone without license:manage (Q8), and keeps status, tier and expiry", () => {
		const read = licensePageReadOf(current(), { canManage: false, contact: { kind: "org-owners" } });
		expect(read.status).toEqual({
			state: "expiring",
			subject: null,
			tier: "enterprise",
			expiresAt: "2026-12-24T00:00:00.000Z",
			graceEndsAt: "2027-01-23T00:00:00.000Z",
			capabilities: ["organizations", "teams"],
		});
		expect(read.canManage).toBe(false);
	});

	it("names the licensee to a license holder", () => {
		expect(licensePageReadOf(current(), { canManage: true, contact: { kind: "org-owners" } }).status.subject).toBe("Example GmbH");
	});
});
