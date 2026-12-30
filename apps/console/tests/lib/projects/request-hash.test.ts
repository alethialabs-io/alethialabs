// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from "vitest";
import { consoleCreateKey, createRequestHash } from "@/lib/projects/request-hash";

const ATTEMPT = "0f8fad5b-d9cb-469f-a165-70867728950e";

describe("createRequestHash", () => {
	it("is the same for the same request written in another member order", () => {
		expect(createRequestHash({ a: 1, b: { c: [1, 2], d: "x" } })).toBe(createRequestHash({ b: { d: "x", c: [1, 2] }, a: 1 }));
	});

	it("changes with any value, and with array order", () => {
		const base = createRequestHash({ a: [1, 2] });
		expect(createRequestHash({ a: [2, 1] })).not.toBe(base);
		expect(createRequestHash({ a: [1, 3] })).not.toBe(base);
		expect(base).toMatch(/^[0-9a-f]{64}$/);
	});

	it("drops absent members, so an omitted optional field hashes like a missing one", () => {
		expect(createRequestHash({ a: 1, b: undefined })).toBe(createRequestHash({ a: 1 }));
	});
});

describe("consoleCreateKey", () => {
	it("binds the attempt to the organisation and the person", () => {
		const key = consoleCreateKey("org-1", "user-1", ATTEMPT);
		expect(key).toMatch(/^[0-9a-f]{64}$/);
		expect(consoleCreateKey("org-2", "user-1", ATTEMPT)).not.toBe(key);
		expect(consoleCreateKey("org-1", "user-2", ATTEMPT)).not.toBe(key);
		expect(consoleCreateKey("org-1", "user-1", ATTEMPT)).toBe(key);
	});
});
