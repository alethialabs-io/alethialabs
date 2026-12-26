// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The announced maintenance window (#10094): structured, read leniently, and a scheduled window
// that has passed announces nothing, so a forgotten setting never haunts every screen.

import { afterEach, describe, expect, it } from "vitest";
import { currentMaintenance, parseMaintenanceNotice } from "@/lib/maintenance";

const NOW = Date.parse("2026-12-30T12:00:00Z");

describe("parseMaintenanceNotice", () => {
	it("reads a scheduled window and an active one, from JSON or an object", () => {
		expect(parseMaintenanceNotice('{"state":"scheduled","startsAt":"2026-12-30T22:00:00Z","minutes":30}', NOW)).toEqual({
			state: "scheduled",
			startsAt: "2026-12-30T22:00:00Z",
			minutes: 30,
		});
		expect(parseMaintenanceNotice({ state: "active" }, NOW)).toEqual({ state: "active" });
	});

	it("announces nothing for an empty, malformed or unknown value", () => {
		for (const raw of [undefined, null, "", "  ", "{", '{"state":"later"}', { state: "active", minutes: -5 }]) {
			expect(parseMaintenanceNotice(raw, NOW)).toBeNull();
		}
	});

	it("announces nothing for a scheduled window with no start, or one already over", () => {
		expect(parseMaintenanceNotice({ state: "scheduled" }, NOW)).toBeNull();
		expect(parseMaintenanceNotice({ state: "scheduled", startsAt: "2026-12-30T10:00:00Z", minutes: 60 }, NOW)).toBeNull();
		expect(parseMaintenanceNotice({ state: "scheduled", startsAt: "2026-12-30T11:30:00Z", minutes: 60 }, NOW)).not.toBeNull();
	});
});

describe("currentMaintenance", () => {
	afterEach(() => {
		delete process.env.ALETHIA_MAINTENANCE;
	});

	it("reads ALETHIA_MAINTENANCE at the time of the call", () => {
		expect(currentMaintenance()).toBeNull();
		process.env.ALETHIA_MAINTENANCE = '{"state":"active"}';
		expect(currentMaintenance()).toEqual({ state: "active" });
	});
});
