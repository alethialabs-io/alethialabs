// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import type { JobRunner } from "@/lib/rpc/procedures/jobs";

/** What the header calls the party that operates a runner — the org itself, or Alethia. */
const RUNNER_OPERATOR_LABEL: Record<JobRunner["operator"], string> = {
	self: "Your runner",
	managed: "Alethia-hosted",
};

/**
 * Who ran this job, as the job page's header names it (#9322): whether the org's own runner or an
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
	const operator = runner ? RUNNER_OPERATOR_LABEL[runner.operator] : "Runner";
	return (
		<span>
			· {operator}
			{runner?.name && (
				<>
					{" "}
					<span className="text-text-primary">{runner.name}</span>
				</>
			)}{" "}
			<span className="font-mono">{runnerId.slice(0, 8)}</span>
		</span>
	);
}
