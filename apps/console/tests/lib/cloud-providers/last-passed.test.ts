// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from "vitest";
import { lastPassedPatch } from "@/lib/cloud-providers/last-passed";

describe("lastPassedPatch", () => {
	const now = new Date("2026-12-29T09:00:00Z");

	it("moves the last-passed time only on a connected result", () => {
		expect(lastPassedPatch("connected", now)).toEqual({ last_passed_at: now });
	});

	it("leaves it out of the update on a degraded or failed result, so a failure never clears it", () => {
		expect(lastPassedPatch("degraded", now)).toEqual({});
		expect(lastPassedPatch("disconnected", now)).toEqual({});
	});
});
