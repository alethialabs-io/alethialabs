"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// THE APPROVAL TAB (Jobs design §3.3). A plan's request to deploy or destroy — or, on the deploy it
// started, the request it used — told as: one sentence of who asked through what; the requester's
// note, marked as unverified; the four steps Request → Decision → Run → After; the digest the run is
// bound to; and, while it waits, who can decide it and whether the reader is one of them.
//
// Deciding happens only in Approvals, beside the plan and its checks. This tab never repeats the
// approve or deny controls: it links to them ("Review request" for someone who can decide, "Open in
// Approvals" for someone who cannot). Who may decide is the decision sheet's own answer
// (`jobs.approvalReview` reads `readApprovalSheet`), so the two pages cannot disagree.

import { formatMinutes, formatRecentDate } from "@repo/format";
import { Button } from "@repo/ui/button";
import { CopyButton } from "@repo/ui/copy-button";
import { SectionHeading } from "@repo/ui/section-heading";
import { RegionError } from "@repo/ui/region-error";
import { useHydrated } from "@repo/ui/use-hydrated";
import { cn } from "@repo/ui/utils";
import { useQuery } from "@tanstack/react-query";
import { ExternalLink } from "lucide-react";
import Link from "next/link";
import { useLocale, useTranslations } from "next-intl";
import type { ReactNode } from "react";
import { type ApprovalStanding, approvalStanding, JobApprovalNotice } from "@/app/(private)/[org]/~/jobs/[id]/job-approval";
import { isViewer, personInSentence } from "@/components/approvals/approval-person";
import { remainingAt } from "@/components/approvals/approval-remaining";
import { Fact } from "@/components/approvals/approval-sections";
import { requestedThrough, requesterName } from "@/components/approvals/approval-vocabulary";
import { useApprovalWords } from "@/components/approvals/approval-words";
import { jobHref, useSecondsClock } from "@/components/jobs/columns";
import { useFormatLocale } from "@/components/i18n/primitive-words";
import { PersonName } from "@/components/people/you-mark";
import { useViewer } from "@/components/providers/viewer-provider";
import { ApprovalTabSkeleton } from "@/components/jobs/workspace/pane-skeleton";
import { dateLocaleFor } from "@/i18n/locales";
import { approvalsPath } from "@/lib/approvals/paths";
import type { Deciders } from "@/lib/approvals/deciders";
import type { ApprovalDetail } from "@/lib/queries/approvals";
import { orpc } from "@/lib/rpc/client";
import { readRefusalOf } from "@/lib/rpc/refusal";
import type { JobApproval } from "@/lib/rpc/procedures/jobs";

/** The digest's leading characters, drawn large: what the agent shows where it asked. */
const DIGEST_GLANCE = 8;

/** A step of the four-step row. */
interface Step {
	key: "request" | "decision" | "run" | "after";
	/** The step's dot, or none for a step not reached. */
	tone: "done" | "waiting" | "failed" | "off" | null;
	title: ReactNode;
	detail: ReactNode;
	current: boolean;
}

/** The run the request started, as the Run and After steps read it. */
interface RunFacts {
	id: string;
	status: string;
}

/** The Approval tab for job `job`, whose request is `approval`. */
export function ApprovalTab({
	jobId,
	approval,
	org,
	run,
}: {
	jobId: string;
	approval: JobApproval;
	org: string;
	/** The run this request started, when the pane is showing it (a deploy or destroy); else null. */
	run: RunFacts | null;
}) {
	const review = useQuery(orpc.jobs.approvalReview.queryOptions({ input: { id: jobId } }));
	const { viewer } = useViewer();
	// The request's run, when the pane shows its plan: its status drives the Run and After steps.
	const consumed = run === null ? approval.consumed_job_id : null;
	const runStatus = useQuery({
		...orpc.jobs.status.queryOptions({ input: { id: consumed ?? "" } }),
		enabled: consumed !== null,
	});
	const tTab = useTranslations("jobs.approvalTab");
	if (review.isPending) return <ApprovalTabSkeleton />;
	// A review that FAILED is not a review the reader may not see: the standing (read with the job, so
	// it is current) stays, and the steps, the digest and who can decide say they did not load, with a
	// retry, in the place they would have been (RUBRIC B4). A refusal, or a request the reader can no
	// longer see, is the standing alone — nothing failed.
	if (review.isError && readRefusalOf(review.error) === null) {
		return (
			<div className="space-y-4">
				<JobApprovalNotice approval={approval} org={org} />
				<RegionError
					title={tTab("reviewFailedTitle")}
					description={tTab("reviewFailedDescription")}
					onRetry={() => void review.refetch()}
				/>
			</div>
		);
	}
	if (!review.data) return <JobApprovalNotice approval={approval} org={org} />;
	const runFacts = run ?? (consumed && runStatus.data ? { id: consumed, status: runStatus.data.status } : null);
	return (
		<ApprovalReview
			approval={approval}
			detail={review.data.sheet.approval}
			canDecide={review.data.sheet.canDecide}
			block={review.data.sheet.approveBlock?.message ?? null}
			selfRequested={review.data.sheet.approveBlock?.reason === "self_approval"}
			viewerId={viewer?.id ?? null}
			deciders={review.data.sheet.deciders}
			windowMinutes={review.data.window_minutes}
			org={org}
			run={runFacts}
		/>
	);
}

/** The review itself; split from the query so a test can draw every standing. */
export function ApprovalReview({
	approval,
	detail,
	canDecide,
	block,
	selfRequested,
	viewerId,
	deciders,
	windowMinutes,
	org,
	run,
}: {
	approval: JobApproval;
	detail: ApprovalDetail;
	canDecide: boolean;
	/** Why the reader cannot approve it (the decision sheet's `approveBlock`), or null. */
	block: string | null;
	/** The block is the second-person rule: the reader asked for this, so someone else decides it. */
	selfRequested: boolean;
	/** The signed-in reader's user id, to say "you" for them (components/approvals/approval-person.ts). */
	viewerId: string | null;
	deciders: Deciders | null;
	windowMinutes: number;
	org: string;
	run: RunFacts | null;
}) {
	const t = useTranslations("jobs.approvalTab");
	const words = useApprovalWords();
	const dateLocale = dateLocaleFor(useLocale());
	const now = useSecondsClock();
	const standing = approvalStanding(approval, now);
	const operation = words.operation[detail.operation].toLowerCase();
	const via = requesterName(detail, words);
	const through = requestedThrough(detail, words);
	const tp = useTranslations("approvals.pane");
	const askedByViewer = isViewer(detail.requester_user_id, viewerId);
	const decidedByViewer = isViewer(detail.approver_user_id, viewerId);
	const who = detail.requester_name ?? t("someone");
	const target = detail.environment_name ? `${detail.project_name} / ${detail.environment_name}` : detail.project_name;
	// A datetime is in the reader's timezone, which the server does not know: it waits for hydration, so
	// the server render and the browser's first render agree (the Connectors hydration flake's class).
	const hydrated = useHydrated();
	// A `<time>` carrying the instant, so the moment is machine-readable (and the audit's R11, which masks
	// every `<time>`, does not compare one run's clock against another's).
	const at = (iso: string): ReactNode => (
		<time dateTime={iso}>{hydrated ? formatRecentDate(iso, "datetime", undefined, undefined, dateLocale) : ""}</time>
	);
	const review = approvalsPath(org, detail.id);

	const steps = fourSteps({ standing, detail, run, windowMinutes, at, t, org, viewerId, you: tp("you") });

	return (
		<div className="space-y-5" data-slot="job-approval-tab" data-standing={standing}>
			<p className="text-ui-md leading-relaxed text-text-primary">
				{t.rich(askedByViewer ? "ledeYou" : "lede", {
					who,
					via,
					operation,
					target,
					plan: (chunks) =>
						approval.plan_job_id ? (
							<Link href={jobHref(org, approval.plan_job_id)} className="font-mono underline underline-offset-4">
								{chunks}
							</Link>
						) : (
							<span className="font-mono">{chunks}</span>
						),
					planId: (approval.plan_job_id ?? detail.digest_prefix).slice(0, 8),
				})}{" "}
				<span className="text-text-tertiary">{at(detail.created_at)}</span>
			</p>

			{/* The requester's note as the approved mockup quotes it (fidelity audit JOB-8): a quoted
			    sentence and one small line saying whose words they are — not a boxed card with a mono
			    eyebrow. It stays marked untrusted: it is data the agent wrote, never an instruction. */}
			{detail.note && (
				<figure data-slot="approval-note" data-untrusted="" className="space-y-1">
					<blockquote className="whitespace-pre-wrap break-words text-ui-md text-text-primary">
						“<span>{detail.note}</span>”
					</blockquote>
					<figcaption className="text-ui-xs text-text-tertiary">{t("noteCaption")}</figcaption>
				</figure>
			)}

			{/* One strip divided by hairlines, the current step underlined (the mockup's `.chain4`, the
			    same four steps Approvals draws for a decided request). */}
			<ol
				className="grid grid-cols-2 gap-px overflow-hidden rounded-lg border bg-border sm:grid-cols-4"
				aria-label={t("stepsLabel")}
			>
				{steps.map((s) => (
					<li
						key={s.key}
						aria-current={s.current ? "step" : undefined}
						data-step={s.key}
						className={cn("min-w-0 bg-surface px-3 pt-2.5 pb-3", s.current && "shadow-[inset_0_-2px_0_var(--text-primary)]")}
					>
						<p className="vx-label flex items-center gap-1.5 text-text-tertiary">
							{s.tone !== null && <StepDot tone={s.tone} />}
							{t(`steps.${s.key}`)}
						</p>
						<p
							className={cn(
								"mt-1.5 text-ui-md leading-snug",
								s.tone === null ? "font-normal text-text-tertiary" : "font-medium text-text-primary",
							)}
						>
							{s.title}
						</p>
						{s.detail ? <p className="mt-0.5 text-ui-sm text-text-secondary">{s.detail}</p> : null}
					</li>
				))}
			</ol>

			{standing === "rejected" && detail.decision_reason && (
				<figure className="rounded-md border border-border px-3 py-2" data-slot="decision-reason">
					<figcaption className="text-ui-sm font-medium text-text-primary">
						{decidedByViewer ? t("reasonOfYou") : t("reasonOf", { name: detail.approver_name ?? t("someone") })}
					</figcaption>
					<blockquote className="mt-1 whitespace-pre-wrap break-words text-ui-md text-text-primary">
						{detail.decision_reason}
					</blockquote>
					<p className="mt-1 text-ui-sm text-text-tertiary">{t("reasonTold", { via })}</p>
				</figure>
			)}

			<section className="space-y-2">
				<SectionHeading level={3} title={t("digest")} description={t("digestAside")} />
				<div className="flex items-start gap-3 rounded-md border border-border px-3 py-2">
					<div className="min-w-0 flex-1">
						<p className="font-mono text-ui-xl tracking-wider text-text-primary" data-slot="digest-glance">
							{approval.plan_sha256.slice(0, DIGEST_GLANCE / 2)} {approval.plan_sha256.slice(DIGEST_GLANCE / 2, DIGEST_GLANCE)}
						</p>
						<p className="mt-1 break-all font-mono text-ui-xs text-text-tertiary">{approval.plan_sha256}</p>
					</div>
					<CopyButton text={approval.plan_sha256} />
				</div>
				<p className="text-ui-sm text-text-secondary">{t("digestWhy", { operation, via })}</p>
			</section>

			{standing === "waiting" ? (
				<WaitingDecision
					deciders={deciders}
					canDecide={canDecide}
					block={block}
					selfRequested={selfRequested}
					project={detail.project_name}
					verb={operation}
					review={review}
				/>
			) : (
				<section className="space-y-3">
					<SectionHeading level={3} title={t("factsTitle")} />
					<dl className="divide-y">
						<Fact term={t("factRequest")}>
							<span className="flex items-center gap-1 font-mono">
								{detail.id}
								<CopyButton text={detail.id} />
							</span>
						</Fact>
						<Fact term={t("factThrough")}>
							{through.name}
							{through.kind && <span className="text-text-tertiary"> · {through.kind}</span>}
						</Fact>
						{detail.decided_at && detail.approver_name && (
							<Fact term={t("factDecidedBy")}>
								<span className="inline-flex flex-wrap items-center gap-x-1.5">
									<PersonName name={detail.approver_name} you={decidedByViewer} />
									<span className="text-text-tertiary">· {at(detail.decided_at)}</span>
								</span>
							</Fact>
						)}
						<Fact term={t("factWindow")}>{t("windowValue", { minutes: windowMinutes })}</Fact>
					</dl>
					<Button variant="ghost" size="sm" nativeButton={false} render={<Link href={review} />}>
						<ExternalLink className="mr-1.5 size-3.5" aria-hidden />
						{t("openFull")}
					</Button>
				</section>
			)}
		</div>
	);
}

/** The four steps, from the request's standing and its run. */
function fourSteps({
	standing,
	detail,
	run,
	windowMinutes,
	at,
	t,
	org,
	viewerId,
	you,
}: {
	standing: ApprovalStanding;
	detail: ApprovalDetail;
	run: RunFacts | null;
	windowMinutes: number;
	at: (iso: string) => ReactNode;
	t: ReturnType<typeof useTranslations<"jobs.approvalTab">>;
	org: string;
	viewerId: string | null;
	/** The word for the reader inside a sentence ("By you"). */
	you: string;
}): Step[] {
	const approver = personInSentence({ userId: detail.approver_user_id, name: detail.approver_name }, viewerId, { you, fallback: t("someone") });
	const request: Step = {
		key: "request",
		tone: "done",
		title: t("requestBy", {
			name: personInSentence({ userId: detail.requester_user_id, name: detail.requester_name }, viewerId, { you, fallback: t("someone") }),
		}),
		detail: at(detail.created_at),
		current: false,
	};
	const decision: Step =
		standing === "waiting"
			? { key: "decision", tone: "waiting", title: t("decisionWaiting"), detail: <TimeLeft expiresAt={detail.expires_at} fallback={at(detail.expires_at)} />, current: true }
			: standing === "rejected"
				? { key: "decision", tone: "failed", title: t("decisionDenied", { name: approver }), detail: detail.decided_at ? at(detail.decided_at) : "", current: false }
				: standing === "expired"
					? { key: "decision", tone: "off", title: t("decisionExpired"), detail: t("decisionExpiredDetail", { minutes: windowMinutes }), current: false }
					: standing === "superseded"
						? { key: "decision", tone: "off", title: t("decisionSuperseded"), detail: t("decisionSupersededDetail"), current: false }
						: { key: "decision", tone: "done", title: t("decisionApproved", { name: approver }), detail: detail.decided_at ? at(detail.decided_at) : "", current: false };
	const live = run !== null && (run.status === "QUEUED" || run.status === "CLAIMED" || run.status === "PROCESSING");
	const runStep: Step = run
		? {
				key: "run",
				tone: live ? "waiting" : run.status === "SUCCESS" ? "done" : "failed",
				title: (
					<Link href={jobHref(org, run.id)} className="font-mono underline underline-offset-4">
						{run.id.slice(0, 8)}
					</Link>
				),
				detail: t(`runStatus.${runStatusKey(run.status)}`),
				current: live,
			}
		: standing === "waiting" || standing === "approved"
			? { key: "run", tone: null, title: t("runNotStarted"), detail: t("runStartsWhen"), current: standing === "approved" }
			: { key: "run", tone: null, title: t("runDidNot"), detail: t("runDidNotDetail"), current: false };
	const after: Step =
		run?.status === "SUCCESS"
			? {
					key: "after",
					tone: "done",
					title: t(detail.operation === "destroy" ? "afterDestroyed" : "afterApplied"),
					detail: t(detail.operation === "destroy" ? "afterDestroyedDetail" : "afterAppliedDetail"),
					current: false,
				}
			: live
				? { key: "after", tone: null, title: t("afterPending"), detail: t("afterWhenEnds"), current: false }
				: { key: "after", tone: null, title: "—", detail: "", current: false };
	return [request, decision, runStep, after];
}

/** The status words a run step uses. */
function runStatusKey(status: string): "queued" | "running" | "succeeded" | "failed" | "cancelled" {
	if (status === "QUEUED") return "queued";
	if (status === "CLAIMED" || status === "PROCESSING") return "running";
	if (status === "SUCCESS") return "succeeded";
	if (status === "CANCELLED") return "cancelled";
	return "failed";
}

/** A step's dot. Decorative: the step's title says the same in words. */
function StepDot({ tone }: { tone: Exclude<Step["tone"], null> }) {
	return (
		<span
			aria-hidden
			data-tone={tone}
			className={cn(
				"inline-block size-1.5 rounded-full",
				tone === "done" && "bg-text-primary",
				tone === "waiting" && "bg-text-secondary",
				tone === "failed" && "bg-destructive",
				tone === "off" && "bg-text-disabled",
			)}
		/>
	);
}

/**
 * One decider's name: the name with the YOU mark when it is the reader's, or plain "You" for a reader
 * with no name on record. `struck` draws it struck out (the requester the rule refuses).
 */
function DeciderName({ name, you, struck = false }: { name: string; you: boolean; struck?: boolean }) {
	const tPerson = useTranslations("common.person");
	const shown = you && name === "" ? tPerson("you") : name;
	const text = struck ? <s>{shown}</s> : shown;
	return you && name === "" ? <span data-you>{text}</span> : <PersonName name={text} you={you} />;
}

/** While the request waits: who can decide it, and whether the reader can. */
function WaitingDecision({
	deciders,
	canDecide,
	block,
	selfRequested,
	project,
	verb,
	review,
}: {
	deciders: Deciders | null;
	canDecide: boolean;
	block: string | null;
	selfRequested: boolean;
	project: string;
	verb: string;
	review: string;
}) {
	const t = useTranslations("jobs.approvalTab");
	const tself = useTranslations("approvals.decision.block.self_approval");
	const can = canDecide && block === null;
	const why = can ? null : (block ?? t("cannotNoAccess", { verb, project }));
	// The decision sheet names who can decide while the request waits (lib/approvals/deciders.ts, S5):
	// the reader first when they can, then the others; names for a reader who may see members,
	// otherwise a count. The requester the different-approver rule refuses is drawn apart, struck out.
	const names = deciders?.names ?? [];
	const total = names.length + (deciders?.more ?? 0);
	const refused = deciders?.refused ?? null;
	// The heading is drawn only over a list or a count: a "Who can decide" with no one under it read as
	// "nobody can" (re-audit 2, JOB-9).
	const listed = deciders !== null && (total > 0 || refused !== null || !can);
	// "Dana or Jonas can": the others, never the reader, in the sentence beside the controls.
	const others = names.filter((_, i) => deciders?.viewerAt !== i);
	return (
		<section className="space-y-3">
			{listed && (
				<SectionHeading
					level={3}
					title={t("decidersTitle")}
					description={t("decidersAside", { verb, project })}
				/>
			)}
			{deciders &&
				(total === 0 && refused === null ? (
					!can && <p className="text-ui-sm text-text-secondary">{t("decidersNone")}</p>
				) : names.length === 0 && refused === null ? (
					<p className="text-ui-sm text-text-secondary">{t("decidersCount", { count: total })}</p>
				) : (
					<ul className="flex flex-wrap gap-2" aria-label={t("decidersTitle")}>
						{names.map((name, i) => (
							<li key={`${i}:${name}`} className="inline-flex items-center rounded-full border border-border px-2 py-0.5 text-ui-sm text-text-primary">
								<DeciderName name={name} you={deciders.viewerAt === i} />
							</li>
						))}
						{deciders.more > 0 && (
							<li className="inline-flex items-center px-1 text-ui-sm text-text-tertiary">{t("decidersMore", { count: deciders.more })}</li>
						)}
						{refused && (
							// The requester under the different-approver rule: they hold the access, and the
							// organization requires someone else (Jobs final design §4: struck out).
							<li
								className="inline-flex items-center gap-1.5 rounded-full border border-border px-2 py-0.5 text-ui-sm text-text-tertiary"
								title={t("deciderRefusedWhy")}
								data-decider="refused"
							>
								<DeciderName name={refused.name} you={refused.you} struck />
								<span>{t("deciderRefused")}</span>
							</li>
						)}
					</ul>
				))}
			{deciders?.partial && <p className="text-ui-sm text-text-tertiary">{t("decidersCut")}</p>}
			<div className="flex items-center gap-3 rounded-md border border-border px-3 py-2">
				<p className="min-w-0 flex-1 text-ui-sm leading-relaxed">
					{/* The second-person rule is said as what it is, in one sentence, in place of the controls:
					    the requester is not refused, someone else decides. The organization's rule text adds nothing. */}
					<span className="font-medium text-text-primary">{can ? t("youCan") : selfRequested ? tself("title") : t("youCannot")}</span>{" "}
					<span className="text-text-secondary">
						{can ? t("youCanDetail") : selfRequested ? null : why}
						{!can && others.length > 0 && `${selfRequested ? "" : " "}${t("othersCan", { names: others.join(", ") })}`}
					</span>
				</p>
				<Button size="sm" variant={can ? "default" : "outline"} nativeButton={false} render={<Link href={review} />}>
					{can ? t("review") : t("openInApprovals")}
				</Button>
			</div>
		</section>
	);
}

/**
 * What is left of a waiting request's window, in the words the approvals decision bar uses ("52 min
 * left"). Before hydration there is no clock, so it shows the absolute expiry instead: never a number
 * the server and the browser would disagree about.
 */
function TimeLeft({ expiresAt, fallback }: { expiresAt: string; fallback: ReactNode }) {
	const t = useTranslations("approvals.decision");
	const formatLocale = useFormatLocale();
	const now = useSecondsClock();
	// `fallback` is the expiry as `at` draws it: already a `<time>` carrying the instant.
	if (now === null) return fallback;
	const left = remainingAt(expiresAt, now);
	return (
		<span className={cn("font-mono", left.soon ? "text-text-primary" : "text-text-secondary")} data-soon={left.soon || undefined}>
			{t("timeLeft", { time: formatMinutes(Math.max(1, Math.ceil(left.ms / 60_000)), formatLocale) })}
		</span>
	);
}
