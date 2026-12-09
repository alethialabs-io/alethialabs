// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The `iac_engine.warning` audit row (IAC-P2f, docs/design/iac-engine-selection.md §4.2).
//
// Founder ruling Q2 (management#54, 2026-12-08): an out-of-support or flagged engine is ALLOWED on a
// hosted runner, with a visible warning and an audit entry. The resolver on the runner decides the
// warnings (Go `tofu.engineWarnings`) and writes them on `execution_metadata.iac_engine.warnings`; this
// module turns a job that carries at least one warning-level finding into exactly one audit_log row
// when the job reaches a terminal status. A notice (`engine_raised`) is shown on the run page and not
// audited.
//
// The row follows the kubeconfig-mint precedent (§10 O7): an existing action, and the event name in
// `changes.event`, so no enum value and no migration. The action is `STATUS_CHANGED`, NOT the
// `UPDATED` §4.2 names, and that is a correction of the spec: `CREATED` and `UPDATED` are the
// project's DESIGN-WRITE actions. The design revision is "the id of the latest CREATED/UPDATED row"
// (lib/ai/mcp/design-store.ts, lib/rpc/procedures/canvas.ts `readDesignRevision`), so an `UPDATED`
// row written when a plan ends would move the revision past that plan, and the review surface would
// then report the plan as made from an older design than the one stored, which it is not.
// `STATUS_CHANGED` is the action a kubeconfig mint's delivery row uses: a job reaching its end.
//
// ONCE PER JOB. The status route runs its terminal side effects only when `update_job_status` applied,
// but a same-status re-post (the runner's CANCELLED teardown post, a retried SUCCESS) applies too. So
// the write first looks for the job's row and inserts only when there is none.

import { and, eq, sql } from "drizzle-orm";
import type { Tx } from "@/lib/db";
import { auditLog } from "@/lib/db/schema";
import type { ExecutionMetadata, IacEngineWarningAuditChanges } from "@/types/jsonb.types";
import { auditedWarningCodes, parseIacEngine } from "./metadata";

/** The `changes.event` of the engine-warning audit row. */
export const IAC_ENGINE_WARNING_EVENT = "iac_engine.warning";

/** The `audit_log.component_type` the row carries; `component_id` is the job. */
export const IAC_ENGINE_AUDIT_COMPONENT = "job";

/** A job that has reached SUCCESS, FAILED or CANCELLED, as the audit reads it. */
export interface TerminalJob {
	id: string;
	project_id: string | null;
	environment_id: string | null;
	/** The job's requesting user: the row's actor. */
	user_id: string;
	execution_metadata: ExecutionMetadata | null;
}

/**
 * The `changes` payload for a terminal job's engine warnings, or null when the job carries no
 * audited warning. Pure, so a test reads exactly what lands.
 */
export function engineWarningAuditChanges(job: TerminalJob): IacEngineWarningAuditChanges | null {
	const engine = parseIacEngine(job.execution_metadata);
	if (!engine) return null;
	const codes = auditedWarningCodes(engine);
	// A warning comes only from the resolver, which always names its step. An engine with no step is
	// the runner's own infra path or a pre-P2 job, and neither carries a warning.
	if (codes.length === 0 || engine.step === null) return null;
	return {
		event: IAC_ENGINE_WARNING_EVENT,
		job_id: job.id,
		environment_id: job.environment_id,
		requested: engine.requested,
		resolved: engine.resolved,
		step: engine.step,
		codes,
	};
}

/**
 * Write the iac_engine.warning audit row for a terminal job, once. A no-op without warnings, and for a
 * job with no project (audit_log rows belong to a project).
 */
export async function auditEngineWarnings(tx: Tx, job: TerminalJob): Promise<void> {
	if (!job.project_id) return;
	const changes = engineWarningAuditChanges(job);
	if (!changes) return;
	const [existing] = await tx
		.select({ id: auditLog.id })
		.from(auditLog)
		.where(
			and(
				eq(auditLog.project_id, job.project_id),
				eq(auditLog.component_id, job.id),
				sql`${auditLog.changes}->>'event' = ${IAC_ENGINE_WARNING_EVENT}`,
			),
		)
		.limit(1);
	if (existing) return;
	await tx.insert(auditLog).values({
		project_id: job.project_id,
		user_id: job.user_id,
		action: "STATUS_CHANGED",
		component_type: IAC_ENGINE_AUDIT_COMPONENT,
		component_id: job.id,
		changes,
	});
}
