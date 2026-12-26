// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The build comparison behind "Alethia was updated" (#10094): an unknown build on either side is never
// a skew, so a console with no build id configured never tells everyone to reload.

import { describe, expect, it } from "vitest";
import { isBuildSkew } from "@/lib/build-id";

describe("isBuildSkew", () => {
	it("is a skew only when both builds are known and differ", () => {
		expect(isBuildSkew("aaaaaaa", "bbbbbbb")).toBe(true);
		expect(isBuildSkew("aaaaaaa", "aaaaaaa")).toBe(false);
	});

	it("is never a skew with an unknown build on either side", () => {
		expect(isBuildSkew(null, "bbbbbbb")).toBe(false);
		expect(isBuildSkew("aaaaaaa", undefined)).toBe(false);
		expect(isBuildSkew("aaaaaaa", null)).toBe(false);
		expect(isBuildSkew("aaaaaaa", "")).toBe(false);
	});
});
