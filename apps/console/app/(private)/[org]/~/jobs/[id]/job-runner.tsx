// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

"use client";

import { useTranslations } from "next-intl";
import type { JobRunner } from "@/lib/rpc/procedures/jobs";

/**
 * Who ran this job, as the Details tab names it (#9322): whether the org's own runner or an
 * Alethia-operated one ran it, the runner's name when the reader may see it, and the short id as the
 * secondary detail it always was.
 *
 * The header used to read only `Runner bff421d5`, which answers neither question a reader has about
 * a run — whose machine was it, and which one. `runner` is null when the job's runner is one this
 * reader may not name (deleted, or not theirs); the row then falls back to the old wording, so it
 * never claims an operator it does not know. A managed runner on the hosted control plane has no
 * name here by design (`readJobDetail` withholds it), so it reads "Alethia-hosted" and the id.
 */
export function JobRunnerLabel({ runnerId, runner }: { runnerId: string; runner: JobRunner | null }) {
	// What the Details tab calls the party that operates a runner — the org itself, or Alethia.
	const t = useTranslations("jobs.detail.runnerOperator");
	const operator = runner ? t(runner.operator) : t("unknown");
	// "eu-runner-1 · Alethia-hosted 46fbd6dd": no leading separator, so a caller's own "·" is never
	// doubled into "· ·" (fidelity audit JOB-2).
	return (
		<span>
			{runner?.name ? (
				<>
					<span className="text-text-primary">{runner.name}</span> ·{" "}
				</>
			) : null}
			{operator} <span className="font-mono text-ui-sm text-text-tertiary">{runnerId.slice(0, 8)}</span>
		</span>
	);
}
