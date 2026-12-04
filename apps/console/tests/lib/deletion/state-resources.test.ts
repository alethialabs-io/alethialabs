// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// What a tofu state object holds, for the delete-blocker decision (lib/deletion/state-resources.ts,
// #6927): managed instances only, an absent object is zero, and an unparseable one is never zero.

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/storage", () => ({ storage: { get: vi.fn() } }));

import { countManagedInstances, stateResources } from "@/lib/deletion/state-resources";
import { storage } from "@/lib/storage";

/** The bytes of a JSON document, as storage returns them. */
function bytes(doc: unknown): Uint8Array {
	return new TextEncoder().encode(JSON.stringify(doc));
}

beforeEach(() => vi.clearAllMocks());

describe("countManagedInstances", () => {
	it("counts every instance of every managed resource, and no data source", () => {
		expect(
			countManagedInstances({
				resources: [
					{ mode: "managed", type: "aws_eks_cluster", instances: [{}] },
					{ mode: "managed", type: "aws_subnet", instances: [{}, {}, {}] },
					{ mode: "data", type: "aws_caller_identity", instances: [{}] },
				],
			}),
		).toBe(4);
	});

	it("counts a resource written before modes existed as managed", () => {
		expect(countManagedInstances({ resources: [{ type: "x", instances: [{}, {}] }] })).toBe(2);
	});

	it("reads a state with no resources, or no resources key, as zero", () => {
		expect(countManagedInstances({ resources: [] })).toBe(0);
		expect(countManagedInstances({ version: 4 })).toBe(0);
	});
});

describe("stateResources", () => {
	it("an absent object is zero — a FAILED first plan wrote nothing", async () => {
		vi.mocked(storage.get).mockResolvedValue(null);
		expect(await stateResources("projects/p/e/tofu.tfstate")).toEqual({ kind: "count", count: 0 });
	});

	it("counts what the object holds", async () => {
		vi.mocked(storage.get).mockResolvedValue(bytes({ resources: [{ mode: "managed", instances: [{}, {}] }] }));
		expect(await stateResources("projects/p/e/tofu.tfstate")).toEqual({ kind: "count", count: 2 });
	});

	it("an unparseable object is unreadable, never zero", async () => {
		vi.mocked(storage.get).mockResolvedValue(new TextEncoder().encode("{not json"));
		expect(await stateResources("projects/p/e/tofu.tfstate")).toEqual({ kind: "unreadable" });
	});
});
