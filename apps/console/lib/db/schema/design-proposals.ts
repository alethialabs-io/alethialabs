// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Design proposals (beta wave, spec git-app-pr-loop.md §4.1 and §4.8, seam GIT-S1): what a repository
// scan, a re-scan or the agent suggests for a project, stored so that reading it again never calls a
// model.
//
// THE STORED PROPOSAL IS CLOUD-INDIFFERENT (spec §4.1): the inferred stacks, the services detected
// and the evidence. `changeset` is that proposal MATERIALISED for one placement, and is replaced
// whenever the placement changes, without a model call. Its shape is the contract in
// lib/proposals/contract.ts (`ProposalChangeset`), stated there once as a zod schema; this table
// imports the type instead of declaring a second copy.
//
// THIS FILE DECIDES NOTHING. It is the shape the proposal server (GIT-A1), the create flow (GIT-A2)
// and the canvas overlay (GIT-A3) build on. Row security, and the trigger that ties an attached
// project to the proposal's org, live in programmables.sql.

import { sql } from "drizzle-orm";
import { check, index, integer, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import type { ProposalChangeset, ProposalEvidence } from "@/lib/proposals/contract";
import type { DesignProposalInference, DesignProposalSource } from "@/types/jsonb.types";
import { designProposalOrigin, designProposalStatus } from "./enums";
import { projects } from "./projects";

/**
 * One design proposal.
 *
 * `project_id` is null until the proposal is attached; the create flow always attaches it (spec
 * §4.2), so a project never has its stack inlined. `scan_job_ids` are the ANALYZE_REPO jobs it waits
 * on (no FK on an array element); `sources` names each repository and the commit it was read at.
 * `revision` rises every time `changeset` changes and is what a decision is checked against
 * (`DecideProposalChangeInput.revision`). The model and token columns record what inference cost.
 *
 * `org_id` carries NO foreign key, for the reason cli_service_tokens.organization_id states.
 */
export const designProposals = pgTable(
	"design_proposals",
	{
		id: uuid().primaryKey().defaultRandom(),
		org_id: uuid().notNull(),
		project_id: uuid().references(() => projects.id, { onDelete: "cascade" }),
		origin: designProposalOrigin().notNull(),
		status: designProposalStatus().notNull(),
		scan_job_ids: uuid().array().default(sql`'{}'::uuid[]`).notNull(),
		sources: jsonb().$type<DesignProposalSource[]>().default([]).notNull(),
		inferred_stacks: jsonb().$type<DesignProposalInference[]>().default([]).notNull(),
		evidence: jsonb().$type<ProposalEvidence[]>().default([]).notNull(),
		changeset: jsonb().$type<ProposalChangeset>(),
		/** A sentence for the person when `status` is `failed` (`ProposalView.failure`). */
		failure: text(),
		revision: integer().default(0).notNull(),
		model: text(),
		input_tokens: integer(),
		output_tokens: integer(),
		cached_input_tokens: integer(),
		/** The person the proposal was made for. No FK, like `jobs.user_id`. */
		created_by: uuid().notNull(),
		created_at: timestamp({ withTimezone: true }).defaultNow().notNull(),
		updated_at: timestamp({ withTimezone: true }).defaultNow().notNull(),
	},
	(t) => [
		index("idx_design_proposals_org").on(t.org_id, t.created_at),
		// "The proposal attached to a project and still open on it" (`ReadProjectProposal`) is ONE row:
		// a second open proposal on the same project is a constraint violation, so the read cannot
		// have to choose.
		uniqueIndex("uq_design_proposals_open_per_project")
			.on(t.project_id)
			.where(sql`project_id IS NOT NULL AND status <> 'closed'`),
		check("design_proposals_revision_nonnegative", sql`${t.revision} >= 0`),
		// A ready proposal has a changeset to show and a failed one has a reason; neither state can be
		// stored without what a reader of it is promised.
		check("design_proposals_ready_has_changeset", sql`${t.status} <> 'ready' OR ${t.changeset} IS NOT NULL`),
		check("design_proposals_failed_has_failure", sql`${t.status} <> 'failed' OR ${t.failure} IS NOT NULL`),
		check(
			"design_proposals_tokens_nonnegative",
			sql`coalesce(${t.input_tokens}, 0) >= 0 AND coalesce(${t.output_tokens}, 0) >= 0 AND coalesce(${t.cached_input_tokens}, 0) >= 0`,
		),
	],
);

export type DesignProposal = typeof designProposals.$inferSelect;
export type NewDesignProposal = typeof designProposals.$inferInsert;
