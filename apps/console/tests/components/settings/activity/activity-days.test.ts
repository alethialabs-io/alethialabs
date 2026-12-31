// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The Activity feed's day buckets (2026-12-31 design, Δ3), with a fixed `now` and zone.

import { describe, expect, it } from "vitest";
import { groupByDay } from "@/components/settings/activity/activity-days";

const WORDS = { today: "Today", yesterday: "Yesterday" };
const NOW = new Date("2026-12-31T14:05:00.000Z");

/** A row at an instant, with an id to follow it by. */
const r = (id: string, ts: string) => ({ id, ts });

describe("groupByDay", () => {
	it("groups consecutive rows by calendar day and names today, yesterday and older days", () => {
		const groups = groupByDay(
			[
				r("a", "2026-12-31T11:02:00.000Z"),
				r("b", "2026-12-31T09:30:00.000Z"),
				r("c", "2026-12-30T17:12:00.000Z"),
				r("d", "2026-12-29T16:40:00.000Z"),
				r("e", "2026-12-28T10:15:00.000Z"),
			],
			{ now: NOW, timeZone: "UTC", locale: "en-GB", words: WORDS },
		);
		expect(groups.map((g) => g.label)).toEqual([
			"Today · Thu 31 Dec",
			"Yesterday · Wed 30 Dec",
			"Tue 29 Dec",
			"Mon 28 Dec",
		]);
		expect(groups.map((g) => g.rows.map((x) => x.id))).toEqual([["a", "b"], ["c"], ["d"], ["e"]]);
		// Keys are unique per day and never the label.
		expect(new Set(groups.map((g) => g.key)).size).toBe(4);
	});

	it("reads the day in the zone it is given", () => {
		// 23:30 UTC on the 30th is already the 31st in Rome.
		const rows = [r("a", "2026-12-30T23:30:00.000Z")];
		expect(groupByDay(rows, { now: NOW, timeZone: "UTC", locale: "en-GB", words: WORDS })[0]?.label).toBe(
			"Yesterday · Wed 30 Dec",
		);
		expect(
			groupByDay(rows, { now: NOW, timeZone: "Europe/Rome", locale: "en-GB", words: WORDS })[0]?.label,
		).toBe("Today · Thu 31 Dec");
	});

	it("gives a day in another year its year and no weekday", () => {
		const groups = groupByDay([r("a", "2025-12-29T10:00:00.000Z")], {
			now: NOW,
			timeZone: "UTC",
			locale: "en-GB",
			words: WORDS,
		});
		expect(groups[0]?.label).toBe("29 Dec 2025");
	});

	it("says the relative words in the interface language", () => {
		const groups = groupByDay([r("a", "2026-12-31T11:02:00.000Z"), r("b", "2026-12-30T11:02:00.000Z")], {
			now: NOW,
			timeZone: "UTC",
			locale: "bg-BG",
			words: { today: "Днес", yesterday: "Вчера" },
		});
		// ICU builds differ on the abbreviated date's closing dot ("31.12" in CI, "31.12." on macOS).
		const labels = groups.map((g) => g.label.replace(/\.$/, ""));
		expect(labels).toEqual(["Днес · чт, 31.12", "Вчера · ср, 30.12"]);
	});

	it("keeps a day that comes back after another as its own bucket, in the order given", () => {
		const groups = groupByDay(
			[r("a", "2026-12-31T11:00:00.000Z"), r("b", "2026-12-30T11:00:00.000Z"), r("c", "2026-12-31T10:00:00.000Z")],
			{ now: NOW, timeZone: "UTC", locale: "en-GB", words: WORDS },
		);
		expect(groups.map((g) => g.rows.map((x) => x.id))).toEqual([["a"], ["b"], ["c"]]);
	});

	it("returns nothing for no rows", () => {
		expect(groupByDay([], { now: NOW, timeZone: "UTC", locale: "en-GB", words: WORDS })).toEqual([]);
	});
});
