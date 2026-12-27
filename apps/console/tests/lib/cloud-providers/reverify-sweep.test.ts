// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// lib/cloud-providers/reverify-sweep.ts: each due connected account is re-verified through the same
// path a person's "Test" takes, and one account's failure does not stop the pass.

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/cloud-providers/connections", () => ({ reverifyConnection: vi.fn() }));

import { reverifyConnection } from "@/lib/cloud-providers/connections";
import { sweepCloudReverify } from "@/lib/cloud-providers/reverify-sweep";

/** A db whose one SELECT answers `rows`. */
function db(rows: unknown[]) {
	const chain = {
		select: () => chain,
		from: () => chain,
		where: () => chain,
		orderBy: () => chain,
		limit: () => Promise.resolve(rows),
	};
	return chain as never;
}

beforeEach(() => vi.clearAllMocks());

describe("sweepCloudReverify", () => {
	it("re-verifies each due account in its own org, counting the ones now failing", async () => {
		vi.mocked(reverifyConnection)
			.mockResolvedValueOnce({ identityId: "a", verified: true, status: "connected" } as never)
			.mockRejectedValueOnce(new Error("probe boom"))
			.mockResolvedValueOnce({ identityId: "c", verified: false, status: "disconnected" } as never);
		const out = await sweepCloudReverify(
			db([
				{ id: "a", org_id: "o1", user_id: "u1" },
				{ id: "b", org_id: "o1", user_id: "u1" },
				{ id: "c", org_id: "o2", user_id: "u2" },
			]),
		);
		expect(out).toEqual({ reverified: 2, failing: 1 });
		expect(vi.mocked(reverifyConnection).mock.calls).toEqual([
			[{ orgId: "o1", userId: "u1" }, "a"],
			[{ orgId: "o1", userId: "u1" }, "b"],
			[{ orgId: "o2", userId: "u2" }, "c"],
		]);
	});
});
