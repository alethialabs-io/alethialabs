// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// WHO MAY WRITE A PROJECT'S COMPONENT TABLES (git wave spec 4.3, decision M18).
//
// A project is managed in one of two modes, `projects.management_mode`:
//
//   ui   the database is the design's truth; the canvas, the CLI and the agent write it. Today's
//        behaviour, and every project's default.
//   git  `design_path` on `design_branch` of the design repository is the truth. The ONLY writer of
//        the component tables is the sync that follows a push to that branch. Every other writer is
//        refused with `GitManagedWriteRefusedError`, whose next step is a pull request.
//
// What this does NOT refuse, on purpose:
//   - staged rows (`project_changes`). A canvas or agent edit in a git-managed project is staged
//     exactly as anywhere else, and the staged rows are what a change pull request is rendered from;
//   - a dry run, a plan, drift detection: they write no component row;
//   - a job's own results (status, outputs, scan results, health): the spec keeps status in the
//     database, and those writers are the runtime reporting what happened, not a design edit. The
//     census in tests/lib/management-mode/ names each one and why.
//
// THE ENFORCEMENT POINT is `assertComponentWritable` (or `guardComponentWrite`, which opens its
// own actor-scoped transaction for it). Every design write path calls one of them, or is reached
// only through a function that does; tests/lib/management-mode/write-path-census.test.ts reads the
// source with the TypeScript compiler and fails when a write to a component table is reachable
// without it.
//
// Call it AFTER the caller is authorized for the project: the refusal names the design repository,
// which only someone allowed to edit the project should learn.

import "server-only";

import { eq } from "drizzle-orm";
import { type Tx, withActorScope } from "@/lib/db";
import { gitInstallationRepos, projectManagementMode, projects } from "@/lib/db/schema";
import { type GitManagedDesign, GitManagedWriteRefusedError } from "./refusal";

/** A project's management mode, as `projects.management_mode` stores it. */
type ManagementModeName = (typeof projectManagementMode.enumValues)[number];

/** A project's management mode and, for a git-managed one, where its design lives. */
export type ManagementMode = { mode: "ui" } | ({ mode: "git" } & GitManagedDesign);

/**
 * Who is writing the component tables. Named at each call site, so a path a git-managed project
 * admits says what it is rather than skipping the check.
 *
 * - `edit`: every design change a person, a pipeline or the agent makes — the canvas, the CLI, the
 *   MCP tools, a promotion. Refused in a git-managed project.
 * - `sync`: the DESIGN_FILE sync after a push to the design branch, the one writer that COMMITS a
 *   git-managed project's components.
 * - `candidate`: a pull request's candidate design, written inside a transaction that is always
 *   rolled back so its PLAN snapshot can be read (lib/git/pr-loop/candidate-writes.ts). It exists for
 *   git-managed projects, and nothing it writes is committed, so it is admitted in both modes.
 */
export type ComponentWriter = "edit" | "sync" | "candidate";

/**
 * Resolves a project's management mode through `tx` (so under the caller's RLS scope). Null when the
 * project is not visible to that scope — the caller's own authorization answers that case, not this.
 */
export async function resolveManagementMode(tx: Tx, projectId: string): Promise<ManagementMode | null> {
	const [row] = await tx
		.select({
			mode: projects.management_mode,
			branch: projects.design_branch,
			path: projects.design_path,
			lastSyncedSha: projects.last_synced_sha,
			repo: gitInstallationRepos.full_name,
		})
		.from(projects)
		.leftJoin(gitInstallationRepos, eq(gitInstallationRepos.id, projects.design_repo_id))
		.where(eq(projects.id, projectId))
		.limit(1);
	if (!row) return null;
	return toManagementMode(row);
}

/** The columns `resolveManagementMode` reads, as one row. */
interface ManagementModeRow {
	mode: ManagementModeName;
	branch: string | null;
	path: string | null;
	lastSyncedSha: string | null;
	repo: string | null;
}

/**
 * Turns the stored row into a mode. A `git` row always names its branch and path (the
 * `projects_git_mode_names_its_file` CHECK); were one ever missing, the project is still git-managed
 * and is still refused — the placeholder only shapes the sentence.
 */
export function toManagementMode(row: ManagementModeRow): ManagementMode {
	if (row.mode !== "git") return { mode: "ui" };
	return {
		mode: "git",
		repo: row.repo,
		branch: row.branch ?? "design",
		path: row.path ?? "alethia.yaml",
		lastSyncedSha: row.lastSyncedSha,
	};
}

/**
 * Whether `writer` may write the component tables of a project in `mode`: any writer under `ui`;
 * under `git`, the sync and a rolled-back candidate, never an edit. The single decision every write
 * path asks.
 */
export function componentWriteAllowed(mode: ManagementMode | null, writer: ComponentWriter): boolean {
	if (!mode || mode.mode === "ui") return true;
	return writer !== "edit";
}

/**
 * THE ENFORCEMENT POINT, inside the caller's transaction: throws `GitManagedWriteRefusedError` when
 * `writer` may not write `projectId`'s component tables. Inside the write's own transaction the read
 * and the write see one snapshot of the project row.
 */
export async function assertComponentWritable(
	tx: Tx,
	projectId: string,
	writer: ComponentWriter,
): Promise<void> {
	const mode = await resolveManagementMode(tx, projectId);
	if (mode && mode.mode === "git" && !componentWriteAllowed(mode, writer)) {
		throw new GitManagedWriteRefusedError(mode);
	}
}

/**
 * `assertComponentWritable` in its own transaction under `actor`'s scope, for a write path that
 * reaches the component tables through a function whose transaction it does not hold.
 */
export async function guardComponentWrite(
	actor: { userId: string; orgId: string },
	projectId: string,
	writer: ComponentWriter,
): Promise<void> {
	await withActorScope(actor, (tx) => assertComponentWritable(tx, projectId, writer));
}
