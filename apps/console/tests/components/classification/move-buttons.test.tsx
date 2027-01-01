// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// F-29: the keyboard reorder's order arithmetic (the "Move up" / "Move down" menu items write it).

import { describe, expect, it } from "vitest";
import { movedBy } from "@/components/classification/move-buttons";

describe("movedBy", () => {
	it("moves one place up or down", () => {
		expect(movedBy(["a", "b", "c"], "b", -1)).toEqual(["b", "a", "c"]);
		expect(movedBy(["a", "b", "c"], "b", 1)).toEqual(["a", "c", "b"]);
	});

	it("leaves the order alone past either end, or for an unknown id", () => {
		expect(movedBy(["a", "b"], "a", -1)).toEqual(["a", "b"]);
		expect(movedBy(["a", "b"], "b", 1)).toEqual(["a", "b"]);
		expect(movedBy(["a", "b"], "z", 1)).toEqual(["a", "b"]);
	});
});
