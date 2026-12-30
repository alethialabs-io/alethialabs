// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// An in-memory lib/proposals/repository.ts for the proposal server's tests. Its state lives in an
// object the TEST owns (created with `vi.hoisted`), so it survives `vi.resetModules()`: two fresh
// copies of the server module read and write ONE table, which is what "a second replica" means.

import { randomUUID } from "node:crypto";
import type { DesignProposal, NewDesignProposal } from "@/lib/db/schema";
import type { ProposalChange } from "@/lib/proposals/contract";
import type { ProposalPatch, ScanJobRow, StagedTarget } from "@/lib/proposals/repository";

/** One staged row as the fake holds it: where it is staged, by whom, and the change. */
export interface FakeStagedRow {
	/** The row's id; given on first read when a test seeds a row without one. */
	id?: string;
	projectId: string;
	environmentId: string;
	userId: string;
	componentType: string;
	name: string | null;
	op: ProposalChange["op"];
	payload: Record<string, unknown>;
}

/** The rows the fake reads and writes, plus a record of the calls a test asserts on. */
export interface FakeProposalDb {
	jobs: ScanJobRow[];
	proposals: DesignProposal[];
	loads: { ids: string[]; visible: unknown }[];
	locks: string[];
	/** Scans someone other than the caller started, with their repository; none unless a test says so. */
	startedByOthers?: { id: string; repoUrl: string }[];
	/**
	 * Where each project says it runs, by project id (GIT-A2), and who made it when (the landing
	 * check); a project with no `user_id` was made by nobody the tests call as.
	 */
	projects?: Record<string, { cloud_identity_id: string | null; region: string; user_id?: string; created_at?: Date }>;
	/** The project's environments, the default one flagged; absent when a test stages nothing. */
	environments?: { id: string; projectId: string; isDefault: boolean }[];
	/** The staged changes (`project_changes`); absent when a test stages nothing. */
	staged?: FakeStagedRow[];
	/** Member names by user id, for `memberNames`. */
	names?: Record<string, string>;
	/**
	 * A race to replay: the next project-proposals read answers none (it ran before the other attach
	 * committed), and the next attach meets the one-open-proposal index.
	 */
	race?: boolean;
}

/** Empties `db` in place, so a hoisted reference keeps pointing at the same object. */
export function resetProposalDb(db: FakeProposalDb): void {
	db.jobs = [];
	db.proposals = [];
	db.loads = [];
	db.locks = [];
	db.projects = {};
	db.environments = [];
	db.staged = [];
	db.race = false;
}

/** True when a staged row is the one `target` names. */
function isTarget(row: FakeStagedRow, target: StagedTarget): boolean {
	return (
		row.projectId === target.projectId &&
		row.environmentId === target.environmentId &&
		row.componentType === target.component.componentType &&
		(target.component.name === null || row.name === target.component.name)
	);
}

/** A stored row built from an insert, with the defaults the table gives. */
function rowFrom(insert: NewDesignProposal): DesignProposal {
	return {
		id: insert.id ?? randomUUID(),
		org_id: insert.org_id,
		project_id: insert.project_id ?? null,
		origin: insert.origin,
		status: insert.status,
		scan_job_ids: insert.scan_job_ids ?? [],
		sources: insert.sources ?? [],
		inferred_stacks: insert.inferred_stacks ?? [],
		evidence: insert.evidence ?? [],
		changeset: insert.changeset ?? null,
		failure: insert.failure ?? null,
		revision: insert.revision ?? 0,
		model: insert.model ?? null,
		input_tokens: insert.input_tokens ?? null,
		output_tokens: insert.output_tokens ?? null,
		cached_input_tokens: insert.cached_input_tokens ?? null,
		created_by: insert.created_by,
		created_at: new Date(),
		updated_at: new Date(),
	};
}

/** The repository module's functions over `db`. */
export function createFakeRepository(db: FakeProposalDb) {
	return {
		lockProposalKey: async (_tx: unknown, key: string) => {
			db.locks.push(key);
		},
		loadScanJobs: async (_tx: unknown, ids: readonly string[], visible: unknown) => {
			db.loads.push({ ids: [...ids], visible });
			return db.jobs.filter((j) => ids.includes(j.id));
		},
		loadScansStartedByOthers: async (_tx: unknown, ids: readonly string[]) =>
			(db.startedByOthers ?? []).filter((j) => ids.includes(j.id)),
		findScanProposal: async (_tx: unknown, who: { orgId: string; userId: string }, ids: readonly string[]) =>
			db.proposals.find(
				(p) =>
					p.org_id === who.orgId &&
					p.created_by === who.userId &&
					p.project_id === null &&
					p.status !== "closed" &&
					JSON.stringify(p.scan_job_ids) === JSON.stringify(ids),
			) ?? null,
		findProposal: async (_tx: unknown, id: string) => db.proposals.find((p) => p.id === id) ?? null,
		findOpenProjectProposal: async (_tx: unknown, projectId: string) =>
			db.proposals.find((p) => p.project_id === projectId && p.status !== "closed") ?? null,
		deleteUnattachedDescribed: async (_tx: unknown, orgId: string, userId: string) => {
			const before = db.proposals.length;
			db.proposals = db.proposals.filter(
				(p) => !(p.org_id === orgId && p.created_by === userId && p.origin === "agent" && p.project_id === null),
			);
			return before - db.proposals.length;
		},
		insertProposal: async (_tx: unknown, insert: NewDesignProposal) => {
			const row = rowFrom(insert);
			db.proposals.push(row);
			return row;
		},
		attachProposalToProject: async (_tx: unknown, id: string, projectId: string) => {
			if (db.race) {
				db.race = false;
				// As drizzle throws it: its own error, the driver's on `cause`.
				const driver = Object.assign(new Error("duplicate key value violates unique constraint"), { code: "23505" });
				throw new Error("Failed query: update design_proposals", { cause: driver });
			}
			const at = db.proposals.findIndex((p) => p.id === id && p.project_id === null);
			const current = db.proposals[at];
			if (!current) return null;
			const next = { ...current, project_id: projectId };
			db.proposals[at] = next;
			return next;
		},
		loadProjectPlacement: async (_tx: unknown, projectId: string) => db.projects?.[projectId] ?? null,
		loadProjectLanding: async (_tx: unknown, projectId: string) => {
			const project = db.projects?.[projectId];
			if (!project) return null;
			return {
				user_id: project.user_id ?? "",
				created_at: project.created_at ?? new Date(),
				cloud_identity_id: project.cloud_identity_id,
				region: project.region,
			};
		},
		findProjectProposals: async (_tx: unknown, projectId: string) =>
			db.race ? [] : db.proposals.filter((p) => p.project_id === projectId),
		stagingEnvironment: async (_tx: unknown, projectId: string, environmentId: string | null) =>
			(db.environments ?? []).find(
				(e) => e.projectId === projectId && (environmentId === null ? e.isDefault : e.id === environmentId),
			)?.id ?? null,
		unstageComponent: async (_tx: unknown, target: StagedTarget) => {
			db.staged = (db.staged ?? []).filter((row) => !isTarget(row, target));
		},
		stageProposedChange: async (_tx: unknown, target: StagedTarget & { userId: string; change: ProposalChange }) => {
			db.staged = (db.staged ?? []).filter((row) => !isTarget(row, target));
			db.staged.push({
				projectId: target.projectId,
				environmentId: target.environmentId,
				userId: target.userId,
				componentType: target.change.component_type,
				name: target.component.name,
				op: target.change.op,
				payload: target.change.payload,
			});
		},
		loadStagedRows: async (_tx: unknown, projectId: string, environmentId: string | null) =>
			(db.staged ?? [])
				.filter((row) => row.projectId === projectId && (environmentId === null || row.environmentId === environmentId))
				.map((row) => {
					row.id ??= randomUUID();
					return { id: row.id, environment_id: row.environmentId, component_type: row.componentType, payload: row.payload };
				}),
		deleteStagedRows: async (_tx: unknown, projectId: string, ids: readonly string[]) => {
			db.staged = (db.staged ?? []).filter((row) => row.projectId !== projectId || row.id === undefined || !ids.includes(row.id));
		},
		memberNames: async (_orgId: string, userIds: readonly string[]) =>
			new Map(userIds.flatMap((id) => (db.names?.[id] ? [[id, db.names[id]] as const] : []))),
		updateProposal: async (_tx: unknown, id: string, patch: ProposalPatch) => {
			const at = db.proposals.findIndex((p) => p.id === id);
			const current = db.proposals[at];
			if (!current) throw new Error(`no proposal ${id}`);
			const next = rowFrom({ ...current, ...patch });
			db.proposals[at] = next;
			return next;
		},
	};
}
