// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// What an organization delete leaves behind (#6927): better-auth removes only what has a foreign key
// to `organization`, and `projects` / `runners` have none. These pin that the purge deletes the org's
// projects and its self-operated runners, names every state object they held (each dedicated
// environment's, each Fabric's, each runner's), and never throws past a delete that already happened —
// and that, inside the same transaction, it cancels the org's queued jobs, keeps what a running job
// still holds (so nothing in the cloud is left without a state object), and records counts only.

import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/storage", () => ({ storage: { del: vi.fn() } }));
vi.mock("@/lib/observability/log", () => ({ log: { warn: vi.fn(), error: vi.fn(), info: vi.fn() } }));

import { SYSTEM_ACTOR_ID } from "@/lib/authz/system-actor";
import { authzActivityLog, jobs, projectEnvironments, projectFabrics, projects, runners } from "@/lib/db/schema";
import { ORG_PURGE_ACTION, purgeDeletedOrganization, purgeOrganizationRowsIn } from "@/lib/deletion/organization-purge";
import { log } from "@/lib/observability/log";

const ORG = "99999999-9999-4999-8999-999999999999";
const P1 = "11111111-1111-4111-8111-111111111111";
const P2 = "55555555-5555-4555-8555-555555555555";
const ENV_A = "22222222-2222-4222-8222-222222222222";
const ENV_SHARED = "33333333-3333-4333-8333-333333333333";
const FAB = "44444444-4444-4444-8444-444444444444";
const RUNNER = "66666666-6666-4666-8666-666666666666";

const JOB_QUEUED = "77777777-7777-4777-8777-777777777777";
const USER = "88888888-8888-4888-8888-888888888888";

interface TxRows {
	projects: unknown[];
	runners: unknown[];
	envs: unknown[][];
	fabrics: unknown[][];
	/** The QUEUED jobs the cancel flips. */
	queued?: { id: string }[];
	/** The jobs a runner holds after the cancel. */
	held?: { projectId: string | null; jobType: string }[];
	/** The environments mid-deploy or mid-destroy. */
	running?: { projectId: string }[];
}

/**
 * A transaction whose SELECT answers by the table read (environments and Fabrics by the project the
 * test is on, in call order; the running-environment read is told apart by the field it selects),
 * and which records every DELETE, the job cancel and the Activity insert.
 */
function txWith(rows: TxRows) {
	const deleted: unknown[] = [];
	const updates: { table: unknown; set: Record<string, unknown> }[] = [];
	const inserts: { table: unknown; values: Record<string, unknown> }[] = [];
	let envCall = 0;
	let fabricCall = 0;
	const tx = {
		select: (fields: Record<string, unknown>) => ({
			from: (table: unknown) => ({
				where: async () => {
					if (table === projects) return rows.projects;
					if (table === runners) return rows.runners;
					if (table === jobs) return rows.held ?? [];
					if (table === projectEnvironments && "projectId" in fields) return rows.running ?? [];
					if (table === projectEnvironments) return rows.envs[envCall++] ?? [];
					if (table === projectFabrics) return rows.fabrics[fabricCall++] ?? [];
					return [];
				},
			}),
		}),
		update: (table: unknown) => ({
			set: (set: Record<string, unknown>) => ({
				where: () => ({
					returning: async () => {
						updates.push({ table, set });
						return rows.queued ?? [];
					},
				}),
			}),
		}),
		insert: (table: unknown) => ({
			values: async (values: Record<string, unknown>) => {
				inserts.push({ table, values });
			},
		}),
		delete: (table: unknown) => ({
			where: async () => {
				deleted.push(table);
			},
		}),
	};
	return { tx, deleted, updates, inserts };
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
		expect(purge.deferredProjectIds).toEqual([]);
		expect([...purge.stateKeys].sort()).toEqual(
			[`projects/${P1}/${ENV_A}/tofu.tfstate`, `projects/${P1}/${FAB}/tofu.tfstate`, `runners/${RUNNER}/tofu.tfstate`].sort(),
		);
		expect(deleted).toEqual([projects, runners]);
	});

	it("deletes nothing from an org that holds nothing, and still records the purge", async () => {
		const { tx, deleted, inserts } = txWith({ projects: [], runners: [], envs: [], fabrics: [] });
		expect(await purgeOrganizationRowsIn(tx as never, ORG)).toEqual({
			projectIds: [],
			runnerIds: [],
			stateKeys: [],
			cancelledJobIds: [],
			deferredProjectIds: [],
			deferredRunnerIds: [],
		});
		expect(deleted).toEqual([]);
		expect(inserts).toHaveLength(1);
	});

	it("cancels the org's queued jobs inside the purge, so no runner starts one on a deleted project", async () => {
		const { tx, updates } = txWith({ projects: [{ id: P1 }], runners: [], envs: [[]], fabrics: [[]], queued: [{ id: JOB_QUEUED }] });
		const purge = await purgeOrganizationRowsIn(tx as never, ORG);
		expect(purge.cancelledJobIds).toEqual([JOB_QUEUED]);
		expect(updates).toHaveLength(1);
		expect(updates[0].table).toBe(jobs);
		expect(updates[0].set).toMatchObject({ status: "CANCELLED" });
	});

	it("keeps a project, and its state, while a runner holds one of its jobs", async () => {
		const { tx, deleted } = txWith({
			projects: [{ id: P1 }, { id: P2 }],
			runners: [],
			// Only P2's state is read: P1 is kept, so its state keys are never collected.
			envs: [[{ id: ENV_A, project_id: P2, placement_mode: "dedicated" }]],
			fabrics: [[]],
			held: [{ projectId: P1, jobType: "DEPLOY" }],
		});
		const purge = await purgeOrganizationRowsIn(tx as never, ORG);
		expect(purge.deferredProjectIds).toEqual([P1]);
		expect(purge.projectIds).toEqual([P2]);
		expect(purge.stateKeys).toEqual([`projects/${P2}/${ENV_A}/tofu.tfstate`]);
		expect(deleted).toEqual([projects]);
	});

	it("keeps a project whose environment is mid-deploy or mid-destroy, even with no held job", async () => {
		const { tx, deleted } = txWith({
			projects: [{ id: P1 }],
			runners: [],
			envs: [],
			fabrics: [],
			running: [{ projectId: P1 }],
		});
		const purge = await purgeOrganizationRowsIn(tx as never, ORG);
		expect(purge.deferredProjectIds).toEqual([P1]);
		expect(purge.projectIds).toEqual([]);
		expect(purge.stateKeys).toEqual([]);
		expect(deleted).toEqual([]);
	});

	it("keeps the self-operated runners while a runner-lifecycle job is held", async () => {
		const { tx, deleted } = txWith({
			projects: [],
			runners: [{ id: RUNNER }],
			envs: [],
			fabrics: [],
			held: [{ projectId: null, jobType: "DESTROY_RUNNER" }],
		});
		const purge = await purgeOrganizationRowsIn(tx as never, ORG);
		expect(purge.runnerIds).toEqual([]);
		expect(purge.deferredRunnerIds).toEqual([RUNNER]);
		expect(purge.stateKeys).toEqual([]);
		expect(deleted).toEqual([]);
	});

	it("does not keep the runners for a held job that is not a runner's", async () => {
		const { tx } = txWith({
			projects: [],
			runners: [{ id: RUNNER }],
			envs: [],
			fabrics: [],
			held: [{ projectId: null, jobType: "ANALYZE_REPO" }],
		});
		expect((await purgeOrganizationRowsIn(tx as never, ORG)).runnerIds).toEqual([RUNNER]);
	});

	it("writes one Activity record, as the person who deleted the org, carrying counts only", async () => {
		const { tx, inserts } = txWith({
			projects: [{ id: P1 }, { id: P2 }],
			runners: [{ id: RUNNER }],
			envs: [[{ id: ENV_A, project_id: P2, placement_mode: "dedicated" }]],
			fabrics: [[]],
			queued: [{ id: JOB_QUEUED }],
			held: [{ projectId: P1, jobType: "DESTROY" }],
		});
		await purgeOrganizationRowsIn(tx as never, ORG, USER);
		expect(inserts).toHaveLength(1);
		expect(inserts[0].table).toBe(authzActivityLog);
		expect(inserts[0].values).toMatchObject({
			org_id: ORG,
			actor_id: USER,
			action: ORG_PURGE_ACTION,
			resource_type: "org",
			resource_id: ORG,
			resource_name: null,
			decision: true,
		});
		const reason = String(inserts[0].values.reason);
		expect(reason).toBe(
			"1 projects removed · 1 runners removed · 2 state objects removed · 1 queued jobs cancelled · 1 projects and 0 runners kept: a job was running on them",
		);
		// Counts only: no id of anything purged reaches the record.
		for (const id of [P1, P2, RUNNER, ENV_A, JOB_QUEUED]) expect(reason).not.toContain(id);
	});

	it("records the purge as the system when no person is named", async () => {
		const { tx, inserts } = txWith({ projects: [], runners: [], envs: [], fabrics: [] });
		await purgeOrganizationRowsIn(tx as never, ORG);
		expect(inserts[0].values.actor_id).toBe(SYSTEM_ACTOR_ID);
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

	it("logs what it kept for a running job, and does not remove that project's state", async () => {
		const { tx } = txWith({ projects: [{ id: P1 }], runners: [], envs: [], fabrics: [], running: [{ projectId: P1 }] });
		const removeStates = vi.fn(async () => {});
		const db = { transaction: async <T,>(run: (t: never) => Promise<T>) => run(tx as never) };
		const purge = await purgeDeletedOrganization(db as never, ORG, removeStates, USER);
		expect(purge?.deferredProjectIds).toEqual([P1]);
		expect(removeStates).toHaveBeenCalledWith([]);
		expect(log.warn).toHaveBeenCalledWith(
			"deletion: a deleted organization's purge kept rows a running job holds",
			expect.objectContaining({ orgId: ORG, deferredProjectIds: [P1] }),
		);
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
