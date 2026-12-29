"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// THE PANE HEADER'S SECOND LINE (Jobs final design §3, the mockup's `.pn-h` p2): the job's state, who
// it is for and through what, and when — and nothing the Details tab carries (the runner, the id).
//
// A plan whose request is still waiting is ABOUT that request, so the line is the request's: "WAITING
// FOR APPROVAL 44 min left · Jonas Weber through Claude Code · 9 min ago", read from the same decision
// sheet the Approval tab draws (`jobs.approvalReview`, prefetched with the page). Before #fidelity the
// header said the plan job's own SUCCESS and the plan's starter while the tab below it named another
// person as the requester (fidelity audit JOB-2). Every other job reads its own row.
//
// A healthy finished job carries no status word, as its list row does not (JOB-1): the duration is the
// state. Running, queued, failed and cancelled keep theirs.

import { formatMinutes } from "@repo/format";
import { StatusBadge } from "@repo/ui/status-badge";
import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { RequesterMark } from "@/components/approvals/approval-marks";
import { personInSentence } from "@/components/approvals/approval-person";
import { remainingAt } from "@/components/approvals/approval-remaining";
import { requesterName } from "@/components/approvals/approval-vocabulary";
import { useApprovalWords } from "@/components/approvals/approval-words";
import { useFormatLocale } from "@/components/i18n/primitive-words";
import { JobDuration } from "@/components/jobs/columns";
import { jobStatusLabel } from "@/components/jobs/jobs-facets";
import { useViewer } from "@/components/providers/viewer-provider";
import { RelativeTime } from "@/components/time/relative-time";
import { agentAppFor } from "@/lib/agents/catalog";
import { parseRequestedVia } from "@/lib/git/pr-loop/opened-via";
import { orpc } from "@/lib/rpc/client";
import type { JobDetail } from "@/lib/rpc/procedures/jobs";
import { PersonInitials, StartedByText } from "./job-list";

/** The pane header's second line for `job`. `waiting` is true while its request waits for a decision. */
export function PaneMeta({
	job,
	waiting,
	now,
	authorLabel,
}: {
	job: JobDetail;
	waiting: boolean;
	/** The seconds clock; null before hydration. */
	now: number | null;
	authorLabel: (userId: string) => string;
}) {
	const t = useTranslations("jobs.pane");
	const tJobs = useTranslations("jobs");
	const review = useQuery({ ...orpc.jobs.approvalReview.queryOptions({ input: { id: job.id } }), enabled: waiting });
	const words = useApprovalWords();
	const formatLocale = useFormatLocale();
	const { viewer } = useViewer();
	const request = waiting ? (review.data?.sheet.approval ?? null) : null;

	if (waiting && job.approval) {
		const left = now === null ? null : remainingAt(job.approval.expires_at, now);
		return (
			<p className="mt-2.5 flex min-w-0 items-center gap-x-2 whitespace-nowrap text-ui-sm text-text-secondary" data-slot="pane-meta" data-standing="waiting">
				<StatusBadge status="pending_approval" tier="caution" label={t("waitingForApproval")} />
				{left && !left.expired ? (
					<span className="font-mono text-ui-xs text-text-primary">{t("timeLeft", { time: formatMinutes(Math.max(1, Math.ceil(left.ms / 60_000)), formatLocale) })}</span>
				) : null}
				{request ? (
					<>
						<span aria-hidden>·</span>
						{/* One row, as the mockup holds it: the requester segment gives way with an ellipsis rather
						    than wrapping the header onto three lines (re-audit 2). */}
						<span className="min-w-0 truncate">
							{request.requester_name ? <PersonInitials name={request.requester_name} /> : null}
							<span>
								{t.rich("forThrough", {
									who: personInSentence({ userId: request.requester_user_id, name: request.requester_name }, viewer?.id ?? null, {
										you: t("you"),
										fallback: t("someone"),
									}),
									via: requesterName(request, words),
									mark: () => <RequesterMark approval={request} className="inline align-[-2px]" />,
								})}
							</span>
						</span>
					</>
				) : null}
				<span aria-hidden>·</span>
				<RelativeTime at={job.approval.requested_at} />
			</p>
		);
	}

	const via = parseRequestedVia(job.requested_via);
	const agent = via !== null && via !== "cli" ? (agentAppFor(via.slice(4))?.name ?? via.slice(4)) : null;
	const viaName = via === "cli" ? t("details.viaCli") : agent;
	return (
		<p className="mt-2.5 flex min-w-0 items-center gap-x-2 whitespace-nowrap text-ui-sm text-text-secondary" data-slot="pane-meta">
			{job.status === "SUCCESS" ? (
				<span className="sr-only">{jobStatusLabel(tJobs, job.status)}</span>
			) : (
				<StatusBadge status={job.status} />
			)}
			<span className="font-mono text-ui-xs">
				<JobDuration job={job} detail />
			</span>
			<span aria-hidden>·</span>
			<span className="min-w-0 truncate">
				<StartedByText job={job} authorLabel={authorLabel} avatar />
				{viaName ? <span className="text-text-tertiary"> {t("throughVia", { via: viaName })}</span> : null}
			</span>
			{job.created_at && (
				<>
					<span aria-hidden>·</span>
					<RelativeTime at={job.created_at} />
				</>
			)}
		</p>
	);
}
