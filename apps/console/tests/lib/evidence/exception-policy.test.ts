// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The one length policy every exception writer reads (lib/evidence/exception-policy.ts).

import { describe, expect, it } from "vitest";
import {
	DEFAULT_EXCEPTION_CAP_HOURS,
	EXCEPTION_CAP_RANGE,
	effectiveCapHours,
	presetsWithin,
	renewalPresetsWithin,
	resolveExceptionEnd,
} from "@/lib/evidence/exception-policy";

const now = new Date("2026-12-26T12:00:00.000Z");
const H = 3_600_000;

describe("exception length policy", () => {
	it("a preset ends that many hours from now", () => {
		expect(resolveExceptionEnd({ hours: 72 }, { now, capHours: 168 })).toEqual({ ok: true, endsAt: new Date(now.getTime() + 72 * H) });
	});

	it("an exact end inside the cap is taken as given", () => {
		const endsAt = "2026-12-29T09:30:00.000Z";
		expect(resolveExceptionEnd({ endsAt }, { now, capHours: 168 })).toEqual({ ok: true, endsAt: new Date(endsAt) });
	});

	it("refuses an end past the organization's maximum, and one shorter than an hour", () => {
		expect(resolveExceptionEnd({ hours: 169 }, { now, capHours: 168 })).toEqual({ ok: false, reason: "over-cap" });
		expect(resolveExceptionEnd({ endsAt: new Date(now.getTime() + 30 * 60_000).toISOString() }, { now, capHours: 168 })).toEqual({
			ok: false,
			reason: "too-short",
		});
		expect(resolveExceptionEnd({ endsAt: "2026-12-25T00:00:00Z" }, { now, capHours: 168 })).toEqual({ ok: false, reason: "too-short" });
	});

	it("refuses a length that is not one", () => {
		expect(resolveExceptionEnd({ endsAt: "next tuesday" }, { now, capHours: 168 })).toEqual({ ok: false, reason: "invalid" });
		expect(resolveExceptionEnd({ hours: 0 }, { now, capHours: 168 })).toEqual({ ok: false, reason: "invalid" });
		expect(resolveExceptionEnd({ hours: Number.NaN }, { now, capHours: 168 })).toEqual({ ok: false, reason: "invalid" });
	});

	it("a renewal counts from the current end, but the cap is still measured from now", () => {
		const from = new Date(now.getTime() + 24 * H);
		expect(resolveExceptionEnd({ hours: 72 }, { now, from, capHours: 168 })).toEqual({ ok: true, endsAt: new Date(now.getTime() + 96 * H) });
		// 24h left + 168h asked = 192h ahead of now: past a 168h cap, so renewing cannot stack past it.
		expect(resolveExceptionEnd({ hours: 168 }, { now, from, capHours: 168 })).toEqual({ ok: false, reason: "over-cap" });
	});

	it("an owner's maximum is clamped into 1..2160 hours; none set is 7 days", () => {
		expect(effectiveCapHours(null)).toBe(DEFAULT_EXCEPTION_CAP_HOURS);
		expect(effectiveCapHours(0)).toBe(EXCEPTION_CAP_RANGE.min);
		expect(effectiveCapHours(99_999)).toBe(EXCEPTION_CAP_RANGE.max);
		expect(effectiveCapHours(720)).toBe(720);
	});

	it("offers only the presets within the maximum", () => {
		expect(presetsWithin(168)).toEqual([24, 72, 168]);
		expect(presetsWithin(48)).toEqual([24]);
		expect(presetsWithin(12)).toEqual([]);
	});
});

describe("renewal presets", () => {
	const inHours = (h: number) => new Date(now.getTime() + h * H);

	it("offers only the lengths whose new end stays within the limit measured from now", () => {
		// Ends in 48 hours under the default 168-hour limit: +24 (72) and +72 (120) fit, +168 (216) does not.
		expect(renewalPresetsWithin(168, inHours(48), now)).toEqual([24, 72]);
	});

	it("offers none when the current end already sits near the limit — an exact end is the only way", () => {
		expect(renewalPresetsWithin(168, inHours(160), now)).toEqual([]);
	});

	it("agrees with the server rule for every preset it offers", () => {
		const from = inHours(30);
		for (const h of renewalPresetsWithin(720, from, now)) {
			expect(resolveExceptionEnd({ hours: h }, { now, from, capHours: 720 }).ok).toBe(true);
		}
	});
});
