"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// THE CONVERSATION TAB (approvals final design 2026-12-26 §3 "Story", §9 item 7): what happened to one
// request, in order, from `approvals.events` — asked (with the agent's note), what it replaced, the plan,
// its verification and cost, the decision, and the job that used it. The story IS the record of a
// decided request.
//
// The agent's note is the first event's detail, in the same dashed "unverified" box as everywhere
// (ApprovalNote): agent text is data, and the label says who wrote it. The decider's reason is quoted
// as data too. Counts, controls and cost come from the plan job, so the sentences that state them read
// "from the plan job's own output", never from the request.

import { formatDate, formatDuration } from "@repo/format";
import { Skeleton } from "@repo/ui/skeleton";
import { useQuery } from "@tanstack/react-query";
import { Check, CircleAlert, Clock, FileCheck2, Hourglass, ListChecks, Play, RefreshCw, ShieldCheck, X } from "lucide-react";
import Link from "next/link";
import { useLocale, useTranslations } from "next-intl";
import type { ReactNode } from "react";
import { useFormatLocale } from "@/components/i18n/primitive-words";
import { Timeline, type TimelineEvent } from "@/components/timeline/timeline";
import { dateLocaleFor } from "@/i18n/locales";
import type { ApprovalEvent } from "@/lib/approvals/events";
import { approvalReviewPath } from "@/lib/approvals/paths";
import type { ApprovalDetail } from "@/lib/queries/approvals";
import { orpc } from "@/lib/rpc/client";
import { retryUnlessRefused } from "@/lib/rpc/refusal";
import { RequesterMark } from "./approval-marks";
import { ApprovalNote } from "./approval-note";
import { costPhrase } from "./approval-sections";
import { approvalSubject, requesterName } from "./approval-vocabulary";
import { useApprovalWords } from "./approval-words";
import { personInSentence } from "./approval-person";
import { useDisplayZone } from "@/components/time/relative-time";

/** A link inside a sentence. */
const linkClass = "font-medium text-text-primary underline underline-offset-2";

/** An id as the story shows it: its first eight characters. */
const short = (id: string) => id.slice(0, 8);

/**
 * The Conversation tab of approval `approval`. `fresh` marks the decision as just arrived (decided by
 * someone else while the page was open); `onTab` opens another tab from a sentence's link.
 */
export function ApprovalTimeline({
	approval,
	orgSlug,
	viewerId,
	fresh = false,
	onTab,
}: {
	approval: ApprovalDetail;
	orgSlug: string;
	viewerId: string | null;
	fresh?: boolean;
	onTab: (tab: "changes" | "checks") => void;
}) {
	const t = useTranslations("approvals.timeline");
	const words = useApprovalWords();
	const formatLocale = useFormatLocale();
	const dateLocale = dateLocaleFor(useLocale());
	const zone = useDisplayZone();
	const story = useQuery({
		...orpc.approvals.events.queryOptions({ input: { id: approval.id } }),
		retry: retryUnlessRefused,
	});
	if (story.isPending) {
		return (
			<div className="space-y-5" aria-busy="true">
				<Skeleton className="h-16 w-full" />
				<Skeleton className="h-10 w-3/4" />
				<Skeleton className="h-10 w-2/3" />
			</div>
		);
	}
	if (!story.data) {
		return <p className="text-ui-md text-text-secondary">{t("failed")}</p>;
	}

	const via = requesterName(approval, words);
	/** A person by name, "you" for the viewer. */
	const person = (userId: string | null, name: string | null) => personInSentence({ userId, name }, viewerId, { you: t("you"), fallback: t("aTeammate") });
	const b = (chunks: ReactNode) => <b>{chunks}</b>;
	const tabLink = (tab: "changes" | "checks", label: string) => (
		<button type="button" className={linkClass} onClick={() => onTab(tab)}>
			{label}
		</button>
	);
	const jobLink = (id: string, label: string) => (
		<Link className={linkClass} href={`/${orgSlug}/~/jobs/${id}`}>
			{label}
		</Link>
	);
	const requestLink = (id: string) => (
		<Link className={linkClass} href={approvalReviewPath(orgSlug, id)}>
			{short(id)}
		</Link>
	);
	const duration = (ms: number | null) => (ms === null ? null : formatDuration(ms, formatLocale));

	/** One story event as the timeline draws it. */
	const draw = (e: ApprovalEvent, i: number): TimelineEvent => {
		const key = `${e.kind}-${i}`;
		switch (e.kind) {
			case "asked":
				return {
					key,
					at: e.at,
					mark: <RequesterMark approval={approval} size={16} />,
					title: t.rich(`asked.${approval.operation}`, {
						b,
						via,
						subject: approvalSubject(approval),
						who: person(approval.requester_user_id, approval.requester_name),
					}),
					detail: e.note ? <ApprovalNote note={e.note} via={via} /> : <p className="text-ui-sm text-text-tertiary">{t("noNote")}</p>,
				};
			case "replaces":
				return { key, mark: <RefreshCw aria-hidden />, title: t.rich("replaces", { link: () => requestLink(e.approvalId) }) };
			case "plan": {
				const took = duration(e.durationMs);
				const counts = e.counts;
				return {
					key,
					at: e.at,
					mark: <ListChecks aria-hidden />,
					title: (
						<>
							{t.rich(took ? "planFinishedIn" : "planFinished", { job: () => jobLink(e.jobId, short(e.jobId)), took: took ?? "" })}
							{counts ? (
								<>
									{" "}
									{e.destroy
										? t.rich("planRemoves", { b, count: counts.delete + counts.replace })
										: t("planCounts", { create: counts.create, update: counts.update, replace: counts.replace, remove: counts.delete })}
								</>
							) : null}
						</>
					),
					detail: (
						<p className="text-ui-sm text-text-tertiary">
							{t("fromPlanJob")} {tabLink("changes", t("seeChanges"))}
						</p>
					),
				};
			}
			case "verified": {
				const cost = e.monthly !== null ? costPhrase(e.monthly, e.diff, e.currency) : null;
				const mono = (c: ReactNode) => <span className="font-mono">{c}</span>;
				const verdict =
					e.verdict === "pass"
						? t.rich("verifiedPass", { b, count: e.controls })
						: e.verdict === "warn"
							? t.rich("verifiedWarn", { b, count: e.warnings })
							: e.verdict === "fail"
								? t.rich("verifiedFail", { b, count: e.failures })
								: t("verifiedNotEvaluable");
				return {
					key,
					at: e.at,
					mark: <ShieldCheck aria-hidden />,
					title: (
						<>
							{verdict}
							{cost ? (
								<>
									{" "}
									{cost.delta === null
										? t.rich("costTo", { cost: cost.cost, mono })
										: t.rich("costToDelta", { cost: cost.cost, delta: cost.delta, mono })}
								</>
							) : null}
						</>
					),
					detail: e.verdict !== "pass" ? <p className="text-ui-sm text-text-tertiary">{tabLink("checks", t("seeChecks"))}</p> : undefined,
				};
			}
			case "superseded":
				return {
					key,
					at: e.at,
					mark: <RefreshCw aria-hidden />,
					title: e.byId ? t.rich("supersededBy", { link: () => requestLink(e.byId ?? "") }) : t("supersededVoided"),
				};
			case "decided":
				return {
					key,
					at: e.at,
					ink: true,
					fresh,
					mark: e.decision === "approved" ? <Check aria-hidden /> : <X aria-hidden />,
					title:
						e.approverUserId !== null && e.approverUserId === viewerId
							? t.rich(e.decision === "approved" ? "approvedByYou" : "deniedByYou", { b })
							: t.rich(e.decision === "approved" ? (fresh ? "approvedWhileOpen" : "approved") : fresh ? "deniedWhileOpen" : "denied", {
									b,
									who: e.approverName ?? t("aTeammateStart"),
								}),
					detail: e.reason ? (
						<figure className="rounded-md border p-3">
							<figcaption className="text-ui-xs text-text-secondary">
								{t("reasonShownTo", { requester: approval.requester_name ?? t("theRequester"), via })}
							</figcaption>
							<blockquote className="mt-1 whitespace-pre-wrap break-words text-ui-md text-text-primary">{e.reason}</blockquote>
						</figure>
					) : undefined,
				};
			case "unused":
				return {
					key,
					mark: <Clock aria-hidden />,
					title: t("unused", { via, until: formatDate(e.until, "datetime", zone, dateLocale) }),
				};
			case "expired":
				return { key, at: e.at, mark: <Hourglass aria-hidden />, title: t("expired") };
			case "job_started":
				return { key, at: e.at, mark: <Play aria-hidden />, title: t.rich("jobStarted", { job: () => jobLink(e.jobId, t("jobLabel", { id: short(e.jobId) })) }) };
			case "job_finished": {
				const took = duration(e.durationMs) ?? "";
				if (e.status === "failed") {
					return {
						key,
						at: e.at,
						ink: true,
						mark: <CircleAlert aria-hidden />,
						title: t.rich("jobFailed", { b, took }),
						detail: (
							<p className="text-ui-sm text-text-secondary">
								{e.error ? `${e.error}. ` : ""}
								{t("failedAfter")}
							</p>
						),
					};
				}
				if (e.status === "cancelled") return { key, at: e.at, mark: <X aria-hidden />, title: t("jobCancelled") };
				return { key, at: e.at, mark: <FileCheck2 aria-hidden />, title: t.rich(e.receipt ? "jobSucceededReceipt" : "jobSucceeded", { b, took }) };
			}
		}
	};

	return <Timeline label={t("label")} events={story.data.events.map(draw)} />;
}
