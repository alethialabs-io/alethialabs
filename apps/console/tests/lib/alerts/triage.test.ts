// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from "vitest";
import { ALERT_SNOOZE_MAX_MS, snoozeChoices } from "@/lib/alerts/triage";

describe("snoozeChoices", () => {
	it("offers an hour, four hours, tomorrow at 09:00 and the next Monday at 09:00", () => {
		// A Saturday afternoon, local time.
		const now = new Date(2026, 11, 26, 15, 30);
		const [h1, h4, morning, monday] = snoozeChoices(now);
		expect(h1.until.getTime() - now.getTime()).toBe(60 * 60 * 1000);
		expect(h4.until.getTime() - now.getTime()).toBe(4 * 60 * 60 * 1000);
		expect(morning.until).toEqual(new Date(2026, 11, 27, 9, 0));
		expect(monday.until).toEqual(new Date(2026, 11, 28, 9, 0));
	});

	it("on a Monday, Monday morning is the next week's, never today", () => {
		const now = new Date(2026, 11, 28, 8, 0);
		expect(snoozeChoices(now)[3].until).toEqual(new Date(2027, 0, 4, 9, 0));
	});

	it("every choice is in the future and within the longest snooze", () => {
		for (let day = 0; day < 7; day++) {
			const now = new Date(2026, 11, 21 + day, 23, 59);
			for (const c of snoozeChoices(now)) {
				const ahead = c.until.getTime() - now.getTime();
				expect({ id: c.id, future: ahead > 0, withinMax: ahead <= ALERT_SNOOZE_MAX_MS }).toEqual({
					id: c.id,
					future: true,
					withinMax: true,
				});
			}
		}
	});
});
