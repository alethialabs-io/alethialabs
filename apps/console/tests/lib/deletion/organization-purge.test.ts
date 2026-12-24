// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// What an organization delete leaves behind (#6927): better-auth removes only what has a foreign key
// to `organization`, and `projects` / `runners` have none. These pin that the purge deletes the org's
// projects and its self-operated runners, names every state object they held (each dedicated
// environment's, each Fabric's, each runner's), and never throws past a delete that already happened.

import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/storage", () => ({ storage: { del: vi.fn() } }));
vi.mock("@/lib/observability/log", () => ({ log: { warn: vi.fn(), error: vi.fn(), info: vi.fn() } }));

import { projectEnvironments, projectFabrics, projects, runners } from "@/lib/db/schema";
import { purgeDeletedOrganization, purgeOrganizationRowsIn } from "@/lib/deletion/organization-purge";
import { log } from "@/lib/observability/log";

const ORG = "99999999-9999-4999-8999-999999999999";
const P1 = "11111111-1111-4111-8111-111111111111";
const P2 = "55555555-5555-4555-8555-555555555555";
const ENV_A = "22222222-2222-4222-8222-222222222222";
const ENV_SHARED = "33333333-3333-4333-8333-333333333333";
const FAB = "44444444-4444-4444-8444-444444444444";
const RUNNER = "66666666-6666-4666-8666-666666666666";

/**
 * A transaction whose SELECT answers by the table read (environments and Fabrics by the project the
 * test is on, in call order) and whose DELETE records the table it was asked to delete from.
 */
function txWith(rows: { projects: unknown[]; runners: unknown[]; envs: unknown[][]; fabrics: unknown[][] }) {
	const deleted: unknown[] = [];
	let envCall = 0;
	let fabricCall = 0;
	const tx = {
		select: () => ({
			from: (table: unknown) => ({
				where: async () => {
					if (table === projects) return rows.projects;
					if (table === runners) return rows.runners;
					if (table === projectEnvironments) return rows.envs[envCall++] ?? [];
					if (table === projectFabrics) return rows.fabrics[fabricCall++] ?? [];
					return [];
				},
			}),
		}),
		delete: (table: unknown) => ({
			where: async () => {
				deleted.push(table);
			},
		}),
	};
	return { tx, deleted };
}

describe("purgeOrganizationRowsIn", () => {
	it("deletes the org's projects and runners and names every state object they held", async () => {
		const { tx, deleted } = txWith({
			projects: [{ id: P1 }, { id: P2 }],
			runners: [{ id: RUNNER }],
			envs: [
				[
					{ id: ENV_A, project_id: P1, placement_mode: "dedicated" },
					{ id: ENV_SHARED, project_id: P1, placement_mode: "namespace" },
				],
				[],
			],
			fabrics: [[{ id: FAB }], []],
		});
		const purge = await purgeOrganizationRowsIn(tx as never, ORG);
		expect(purge.projectIds).toEqual([P1, P2]);
		expect(purge.runnerIds).toEqual([RUNNER]);
		expect([...purge.stateKeys].sort()).toEqual(
			[`projects/${P1}/${ENV_A}/tofu.tfstate`, `projects/${P1}/${FAB}/tofu.tfstate`, `runners/${RUNNER}/tofu.tfstate`].sort(),
		);
		expect(deleted).toEqual([projects, runners]);
	});

	it("deletes nothing from an org that holds nothing", async () => {
		const { tx, deleted } = txWith({ projects: [], runners: [], envs: [], fabrics: [] });
		expect(await purgeOrganizationRowsIn(tx as never, ORG)).toEqual({ projectIds: [], runnerIds: [], stateKeys: [] });
		expect(deleted).toEqual([]);
	});
});

describe("purgeDeletedOrganization", () => {
	it("removes the state objects after the rows' transaction", async () => {
		const { tx } = txWith({ projects: [], runners: [{ id: RUNNER }], envs: [], fabrics: [] });
		const removeStates = vi.fn(async () => {});
		const db = { transaction: async <T,>(run: (t: never) => Promise<T>) => run(tx as never) };
		const purge = await purgeDeletedOrganization(db as never, ORG, removeStates);
		expect(purge?.runnerIds).toEqual([RUNNER]);
		expect(removeStates).toHaveBeenCalledWith([`runners/${RUNNER}/tofu.tfstate`]);
	});

	it("never throws past the delete: a failed purge is logged and removes no state", async () => {
		const removeStates = vi.fn(async () => {});
		const db = {
			transaction: async () => {
				throw new Error("connection reset");
			},
		};
		expect(await purgeDeletedOrganization(db as never, ORG, removeStates)).toBeNull();
		expect(removeStates).not.toHaveBeenCalled();
		expect(log.error).toHaveBeenCalledWith(
			"deletion: a deleted organization's projects and runners were not removed",
			expect.objectContaining({ orgId: ORG }),
		);
	});
});
