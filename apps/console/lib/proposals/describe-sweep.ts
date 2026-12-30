// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The described-proposal sweep. Hosted on the supervised reconcile loop (lib/reconcile/loop.ts) as
// `described-proposal-sweep`, every hour.
//
// A described proposal (Describe it, origin `agent`) is made by Fill in before the project exists, and
// holds the bounded answer to a person's free text — including their own words where the model quoted
// them. Until Create attaches it to a project, nothing else needs it, so it is kept briefly:
//
//   · a new Fill in by the same person replaces their previous unattached one (lib/proposals/server.ts
//     `storeDescribedProposal`), so each person holds at most one;
//   · this sweep deletes every unattached one older than the window less one sweep interval, so,
//     while the loop runs, none is ever older than {@link DESCRIBED_PROPOSAL_RETENTION_HOURS} hours;
//   · account erasure deletes the unattached ones (lib/privacy/erasure-plan.ts).
//
// The same window covers a SCAN's unattached proposal (origin `scan`): the create screen makes it from
// the person's repository scans before the project exists, and Create attaches it within the hour.
// One that Create never attached — the screen was left, or a lost attach race made a second row —
// has nothing to read it, and goes on the same schedule.
//
// An ATTACHED one is the project's record and is never touched here.
//
// Service role, global, no actor: it acts on every org's rows by design and touches nothing but
// unattached rows of origin `agent` or `scan` past the window. Bounded per pass; idempotent across instances.

import { sql } from "drizzle-orm";
import type { Db } from "@/lib/db";
import { RETENTION_DEFAULT_DAYS } from "@/lib/retention/registry";

/** How long an unattached described proposal is kept, at most: the register's published window. */
export const DESCRIBED_PROPOSAL_RETENTION_HOURS = RETENTION_DEFAULT_DAYS.describedProposals * 24;

/** How often the reconcile loop runs this sweep, in minutes. */
export const DESCRIBED_PROPOSAL_SWEEP_MINUTES = 60;

/**
 * How old a described proposal may be and still be attached by Create. An hour before the sweep can
 * reach it (the window less one sweep interval), so an attach never races the sweep.
 */
export const DESCRIBED_ATTACH_WINDOW_HOURS = DESCRIBED_PROPOSAL_RETENTION_HOURS - 2;

/**
 * How old a described proposal may be when the create screen checks it, BEFORE the project is made:
 * an hour inside the attach window, so a check that passes is followed by an attach that passes
 * unless the create itself takes over an hour.
 */
export const DESCRIBED_CHECK_WINDOW_HOURS = DESCRIBED_ATTACH_WINDOW_HOURS - 1;

/** Max rows one pass deletes, so a backlog drains over passes instead of holding a long lock. */
const SWEEP_BATCH_LIMIT = 5000;

/** What one sweep pass did. A type alias so it is assignable to the heartbeat's result shape. */
export type DescribedProposalSweepResult = { deleted: number };

/**
 * Deletes a bounded batch of unattached described or scan proposals made more than the window less one sweep
 * interval ago, so none outlives the window between two passes. Returns how many went.
 */
export async function sweepUnattachedDescribedProposals(db: Db): Promise<DescribedProposalSweepResult> {
	const minutes = DESCRIBED_PROPOSAL_RETENTION_HOURS * 60 - DESCRIBED_PROPOSAL_SWEEP_MINUTES;
	const rows = await db.execute<{ id: string }>(sql`
		delete from design_proposals
		where id in (
			select id from design_proposals
			where origin in ('agent', 'scan')
				and project_id is null
				and created_at < now() - make_interval(mins => ${minutes})
			limit ${SWEEP_BATCH_LIMIT}
			for update skip locked
		)
		returning id`);
	return { deleted: rows.length };
}
