// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// What the job-status route does with a terminal job's OpenTofu engine (IAC-P2f,
// docs/design/iac-engine-selection.md §3.2 and §4.2): raise the environment's engine ratchet, and
// write the job's one `iac_engine.warning` audit row. Both in one transaction, so a ratchet move and
// its job's audit row land together.
//
// BEST-EFFORT, like every other side effect of a status report: an error is logged and swallowed, and
// a job with nothing to record opens no transaction at all.

import type { Db } from "@/lib/db";
import type { ProvisionJobType } from "@/lib/db/schema/enums";
import type { Logger } from "@/lib/observability/log";
import { auditEngineWarnings, engineWarningAuditChanges, type TerminalJob } from "./audit";
import { engineThatWroteState, recordEngineApplied, STATE_WRITING_JOB_TYPES } from "./ratchet";

/** A terminal job as the status route has it. */
export interface TerminalEngineJob extends TerminalJob {
	job_type: ProvisionJobType;
}

/** The log the status route passes in: only its two levels are used. */
type EngineLog = Pick<Logger, "info" | "error">;

/** Whether the job has anything for the ratchet or the audit to record. Pure. */
export function hasEngineToRecord(job: TerminalEngineJob): boolean {
	const ratchet =
		STATE_WRITING_JOB_TYPES.includes(job.job_type) &&
		job.environment_id !== null &&
		engineThatWroteState(job.execution_metadata) !== null;
	const audit = job.project_id !== null && engineWarningAuditChanges(job) !== null;
	return ratchet || audit;
}

/** Record a terminal job's engine: the ratchet and the warning audit row. Never throws. */
export async function recordTerminalJobEngine(db: Db, job: TerminalEngineJob, log: EngineLog): Promise<void> {
	if (!hasEngineToRecord(job)) return;
	try {
		await db.transaction(async (tx) => {
			const ratchet = await recordEngineApplied(tx, job);
			if (ratchet.raised) {
				log.info("raised the environment's engine ratchet", { from: ratchet.from, to: ratchet.to });
			}
			await auditEngineWarnings(tx, job);
		});
	} catch (err) {
		log.error("failed to record the job's OpenTofu engine", { err });
	}
}
