// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The time zone cookie only picks a default region, and only when it holds a zone name.

import { describe, expect, it } from "vitest";
import { timeZoneFrom } from "@/components/create-project/time-zone";

describe("timeZoneFrom", () => {
	it("reads a zone name, encoded or not", () => {
		expect(timeZoneFrom("Europe/Sofia")).toBe("Europe/Sofia");
		expect(timeZoneFrom("America%2FArgentina%2FBuenos_Aires")).toBe("America/Argentina/Buenos_Aires");
		expect(timeZoneFrom("UTC")).toBe("UTC");
		expect(timeZoneFrom("Etc/GMT+3")).toBe("Etc/GMT+3");
	});

	it("answers no zone for a missing, malformed or oversized value", () => {
		expect(timeZoneFrom(undefined)).toBe("");
		expect(timeZoneFrom("")).toBe("");
		expect(timeZoneFrom("%E0%A4%A")).toBe("");
		expect(timeZoneFrom("<script>")).toBe("");
		expect(timeZoneFrom("Europe/../etc")).toBe("");
		expect(timeZoneFrom(`A/${"b".repeat(80)}`)).toBe("");
	});
});
