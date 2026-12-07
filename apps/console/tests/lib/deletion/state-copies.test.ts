// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// What a delete leaves in state storage (#6927, unit 6): a released environment's read-only state
// "stays downloadable until the environment or its project is deleted". These pin which objects a
// delete names (never a tenant's shared Fabric state on an environment delete), and that removal
// survives a storage failure without throwing past the committed delete.

import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/storage", () => ({ storage: { del: vi.fn() } }));
vi.mock("@/lib/observability/log", () => ({ log: { warn: vi.fn(), error: vi.fn(), info: vi.fn() } }));

import { projectEnvironments, projectFabrics } from "@/lib/db/schema";
import { environmentStateKey, projectStateKeys, removeStateCopies } from "@/lib/deletion/state-copies";
import { log } from "@/lib/observability/log";
import { TOFU_STATE_BUCKET } from "@/lib/storage/tofu-state";

const P = "11111111-1111-4111-8111-111111111111";
const ENV_A = "22222222-2222-4222-8222-222222222222";
const ENV_B = "33333333-3333-4333-8333-333333333333";
const FAB = "44444444-4444-4444-8444-444444444444";

/** A db whose SELECT answers `rows` by the table read. */
function dbWith(rows: Map<unknown, unknown[]>) {
	return {
		select: () => ({
			from: (table: unknown) => ({ where: async () => rows.get(table) ?? [] }),
		}),
	};
}

describe("environmentStateKey", () => {
	it("names a dedicated environment's own state", () => {
		expect(environmentStateKey({ id: ENV_A, project_id: P, placement_mode: "dedicated" })).toBe(
			`projects/${P}/${ENV_A}/tofu.tfstate`,
		);
	});

	it.each(["namespace", "vcluster"])("names nothing for a %s tenant, whose state is its Fabric's", (mode) => {
		expect(environmentStateKey({ id: ENV_A, project_id: P, placement_mode: mode })).toBeNull();
	});
});

describe("projectStateKeys", () => {
	it("names each dedicated environment's state and each Fabric's, once", async () => {
		const db = dbWith(
			new Map<unknown, unknown[]>([
				[
					projectEnvironments,
					[
						{ id: ENV_A, project_id: P, placement_mode: "dedicated" },
						{ id: ENV_B, project_id: P, placement_mode: "namespace" },
					],
				],
				[projectFabrics, [{ id: FAB }]],
			]),
		);
		// The fake answers only the shape the function reads; the real query builder is not under test.
		const keys = await projectStateKeys(db as never, P);
		expect(keys.sort()).toEqual([`projects/${P}/${ENV_A}/tofu.tfstate`, `projects/${P}/${FAB}/tofu.tfstate`].sort());
	});

	it("names nothing for a project with no environments or Fabrics", async () => {
		expect(await projectStateKeys(dbWith(new Map()) as never, P)).toEqual([]);
	});
});

describe("removeStateCopies", () => {
	it("removes every key from the state bucket", async () => {
		const del = vi.fn(async () => undefined);
		await removeStateCopies(["a", "b"], { del });
		expect(del).toHaveBeenCalledWith(TOFU_STATE_BUCKET, "a");
		expect(del).toHaveBeenCalledWith(TOFU_STATE_BUCKET, "b");
	});

	it("logs a failed removal, still removes the rest, and does not throw", async () => {
		const del = vi.fn(async (_bucket: string, key: string) => {
			if (key === "a") throw new Error("storage down");
		});
		await expect(removeStateCopies(["a", "b"], { del })).resolves.toBeUndefined();
		expect(del).toHaveBeenCalledWith(TOFU_STATE_BUCKET, "b");
		expect(vi.mocked(log.warn)).toHaveBeenCalledWith(
			expect.stringContaining("state copy was not removed"),
			expect.objectContaining({ key: "a" }),
		);
	});
});
