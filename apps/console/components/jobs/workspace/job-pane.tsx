"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// THE JOB PANE (Jobs final design §3–§4): one job beside the list, or as a page (`/~/jobs/<id>`,
// the list collapsed to a rail). A header with the job, its state and AT MOST ONE primary action,
// then four tabs — Changes, Log, Approval, Details — of which a tab with nothing to show for this
// job is hidden, never left empty (pane-model.ts).
//
// FIRST PAINT CARRIES THE JOB AND THE HEAD OF ITS LOG on the page route (`page.tsx` prefetches
// `jobs.detail` and `jobs.logsHead`); beside the list the pane reads them on selection. The status
// stays current through the org's change stream — a `jobs` hint invalidates `jobs.detail`
// (`TOPIC_KEYS`, lib/query/topics.ts), no poll here — and the log through its own event stream
// (`useJobLogStream`), which is not opened at all for a job whose log is already complete.
//
// EVERY CONTROL ANSWERS FOR ITSELF. The job read carries what this reader may do (`job.can`), so a
// control the reader may not use is disabled with the reason, never enabled and then refused
// (components/errors/manage-gate.ts).
//
// A DIALOG IS IN THE URL (`confirm=cancel|replan`), so a link can open it and Back closes it.

import { planEnvironmentAction } from "@/app/server/actions/canvas-writes";
import { applyPlan, cancelJob, rerunJob } from "@/app/server/actions/jobs";
import { JobLog } from "@/app/(private)/[org]/~/jobs/[id]/job-log";
import { DeployWarnings } from "@/app/(private)/[org]/~/jobs/[id]/job-outcome";
import { ConfirmAction } from "@/components/confirm/confirm-action";
import { MANAGE_DENIED_REASON } from "@/components/errors/manage-gate";
import { RegionRefusal } from "@/components/errors/region-refusal";
import { JOB_TYPES, useSecondsClock } from "@/components/jobs/columns";
import { EngineVersion } from "@/components/jobs/engine-version";
import { JobFailureSummary } from "@/components/jobs/job-failure-summary";
import { failureHeadline } from "@/lib/jobs/failure-headline";
import { type JobsT, jobTypeLabel } from "@/components/jobs/jobs-facets";
// `FactList`/`Fact` are the console's ONE label-and-value list (their promotion to `@repo/ui` is
// #3628's decision, not this file's).
import { Fact, FactList } from "@/components/settings/usage/usage-primitives";
import { useJobLogStream } from "@/hooks/use-job-log-stream";
import { useActionMutation } from "@/lib/actions/use-action-mutation";
import { approvalsPath } from "@/lib/approvals/paths";
import { expandLogLines } from "@/lib/jobs/log-lines";
import { buildLogSections, type LogPhase, type LogSection, tickKindOf } from "@/lib/jobs/log-phases";
import { RERUN_DESTROY, type RerunRoute, rerunRouteOf } from "@/lib/jobs/operation";
import { qk } from "@/lib/query/keys";
import { clusterHref, evidenceReceiptHref, projectHref } from "@/lib/routing";
import { orpc } from "@/lib/rpc/client";
import type { JobChanges } from "@/lib/jobs/changes";
import type { JobDetail as JobDetailRow } from "@/lib/rpc/procedures/jobs";
import { readRefusalOf } from "@/lib/rpc/refusal";
import { useShortcut } from "@/lib/shortcuts/use-shortcut";
import { formatDate, formatDuration } from "@repo/format";
import { Button } from "@repo/ui/button";
import { notify } from "@repo/ui/notify";
import { Checkbox } from "@repo/ui/checkbox";
import { copyText } from "@repo/ui/copy-text";
import { DisabledReason } from "@repo/ui/disabled-reason";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "@repo/ui/dropdown-menu";
import { EmptyState } from "@repo/ui/empty";
import { Notice } from "@repo/ui/notice";
import { RegionError } from "@repo/ui/region-error";
import { useUiWords } from "@repo/ui/ui-words";
import { SectionHeading } from "@repo/ui/section-heading";
import { ProviderIcon } from "@repo/ui/provider-icon";
import { StatusBadge } from "@repo/ui/status-badge";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@repo/ui/tabs";
import { TooltipProvider } from "@repo/ui/tooltip";
import { useHydrated } from "@repo/ui/use-hydrated";
import { cn } from "@repo/ui/utils";
import { JOB_LOG_TAB_HEIGHT, WORKSPACE_SCROLL } from "./layout";
import { type QueryKey, useQuery } from "@tanstack/react-query";
import {
	ArrowLeft,
	Ban,
	Braces,
	FolderOpen,
	Hash,
	Link2,
	Maximize2,
	Minimize2,
	MoreHorizontal,
	RotateCcw,
	Server,
	ShieldCheck,
	XCircle,
} from "lucide-react";
import Link from "next/link";
import { notFound, useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { type ReactNode, useMemo, useState } from "react";
import { ShortcutHint } from "@/components/shell/shortcut-hint";
import { ApprovalTab } from "./approval-tab";
import { PaneMeta } from "./pane-meta";
import { ChangesTab } from "./changes-tab";
import { DeployDialog } from "./deploy-dialog";
import { DetailsTab } from "./details-tab";
import { JsonDialog } from "./json-dialog";
import { PaneSkeleton } from "./pane-skeleton";
import { applyProgressOf, runStageOf, currentTab, defaultTab, hasReceipt, isWaiting, paneJobOf, primaryAction, tabsFor } from "./pane-model";
import {
	SHORTCUT_JOBS_PAGE_VIEW,
	SHORTCUT_JOBS_TAB_1,
	SHORTCUT_JOBS_TAB_2,
	SHORTCUT_JOBS_TAB_3,
	SHORTCUT_JOBS_TAB_4,
} from "./shortcuts";

/** The tabs' number keys in order, so the hint can name the last one the pane shows. */
const TAB_SHORTCUTS = [SHORTCUT_JOBS_TAB_1, SHORTCUT_JOBS_TAB_2, SHORTCUT_JOBS_TAB_3, SHORTCUT_JOBS_TAB_4];
import { asWorkspaceTab, useWorkspaceParams, type WorkspaceConfirm, type WorkspaceTab } from "./use-workspace-params";
import { RelativeTime, useRelativeTime } from "@/components/time/relative-time";

/**
 * Every query key that shows a job this pane changes: the jobs reads, the shell's job list, and —
 * for a job of an environment — that environment's job history and status.
 */
function jobKeys(org: string, job: Pick<JobDetailRow, "project_id" | "environment_id"> | null): QueryKey[] {
	const keys: QueryKey[] = [orpc.jobs.key(), qk.jobs(org)];
	if (job?.project_id) {
		keys.push(qk.environmentJobs(job.project_id, job.environment_id), qk.environmentStatus(job.project_id, job.environment_id));
	}
	return keys;
}

/**
 * What the re-plan confirmation says it will do. A plan or a deploy names the environment it runs
 * against and says it uses the project's CURRENT configuration — not the one this job ran with,
 * which is the difference a reader of an old job cannot see from the job itself.
 */
function rerunDescription(
	t: JobsT,
	route: Exclude<RerunRoute, { kind: "refuse" }>,
	job: Pick<JobDetailRow, "project_name" | "environment_name">,
): string {
	if (route.kind === "copy") return t("detail.rerunCopy");
	const environment = job.environment_name
		? t("detail.rerunEnvironmentNamed", { name: job.environment_name })
		: t("detail.rerunEnvironmentDefault");
	const project = job.project_name ? t("detail.rerunOfProject", { name: job.project_name }) : "";
	return t("detail.rerunOperation", { operation: route.operation, environment, project });
}

/** The pane's props. */
export interface JobPaneProps {
	jobId: string;
	org: string;
	/** True on the page route (`/~/jobs/<id>`): the list is a rail, and a missing job is the 404. */
	focus: boolean;
	/** The tab the link asked for, or null for the job's default. */
	tab: WorkspaceTab | null;
	/** A tab was chosen; null when it is the job's default (the link then omits `tab`). */
	onTab: (tab: WorkspaceTab | null) => void;
	/** The dialog the link opened, or null. */
	confirm: WorkspaceConfirm | null;
	onConfirm: (confirm: WorkspaceConfirm | null) => void;
	/** E: open as a page, or go back to the list. */
	onToggleFocus: () => void;
	/** Beside the list on a narrow screen: back to the list. */
	onClose: () => void;
	/** A new job was queued from this one (a re-plan or a deploy): select it. */
	onQueued: (jobId: string) => void;
	/** Names a user id. */
	authorLabel: (userId: string) => string;
	/**
	 * Present only while the organization's members could not be read: `authorLabel` then answers
	 * with ids, so the pane says why and offers this retry (RUBRIC B4).
	 */
	onRetryAuthors?: () => void;
}

/** The pane. See the file header. */
export function JobPane(props: JobPaneProps) {
	const { jobId, focus } = props;
	const t = useTranslations("jobs.pane");
	const tDetail = useTranslations("jobs.detail");
	const detail = useQuery(orpc.jobs.detail.queryOptions({ input: { id: jobId } }));
	const job = detail.data ?? null;

	if (detail.isPending) return <PaneSkeleton />;
	if (detail.isError) {
		// A refusal is not a failure, and neither is "nothing here" (RUBRIC B4).
		const refusal = readRefusalOf(detail.error);
		if (refusal) return <RegionRefusal className="min-h-[50dvh]" refusal={refusal} subject={tDetail("refusalSubject")} />;
		return (
			<RegionError
				className="min-h-[50dvh]"
				title={tDetail("failedTitle")}
				description={tDetail("failedDescription")}
				onRetry={() => void detail.refetch()}
			/>
		);
	}
	if (!job) {
		// As a page, a settled read that found nothing the reader can see is the route's 404
		// (`not-found.tsx`, #7875). Beside the list it is the pane's own empty state: the list is
		// still there and still right.
		if (focus) notFound();
		return (
			<EmptyState
				className="min-h-[50dvh]"
				level={2}
				title={t("missingTitle")}
				description={t("missingDescription")}
				action={
					<Button variant="outline" size="sm" onClick={props.onClose}>
						{t("missingAction")}
					</Button>
				}
			/>
		);
	}
	return <LoadedPane {...props} job={job} />;
}

/** The pane over a job that was read. */
function LoadedPane({
	job,
	org,
	focus,
	tab: askedTab,
	onTab,
	confirm,
	onConfirm,
	onToggleFocus,
	onClose,
	onQueued,
	authorLabel,
	onRetryAuthors,
}: JobPaneProps & { job: JobDetailRow }) {
	const router = useRouter();
	const tJobs = useTranslations("jobs");
	const t = useTranslations("jobs.pane");
	const tDetail = useTranslations("jobs.detail");
	const now = useSecondsClock();
	const head = useQuery(orpc.jobs.logsHead.queryOptions({ input: { id: job.id } }));
	const isActive = job.status === "QUEUED" || job.status === "CLAIMED" || job.status === "PROCESSING";
	const isTerminal = job.status === "SUCCESS" || job.status === "FAILED" || job.status === "CANCELLED";
	const log = useJobLogStream(job.id, head.data, !head.isPending, { finished: isTerminal });
	// The verdict's "Go to line N", handed to the log; `seq` makes a second click on one line count.
	const [goTo, setGoTo] = useState<{ line: number; seq: number } | null>(null);
	const logFacts = useMemo(() => verdictFacts(log.logs), [log.logs]);
	const logStructure = useMemo(() => buildLogSections(expandLogLines(log.logs)), [log.logs]);
	// Related jobs, re-run lineage and the typical run time (Jobs S9, S11).
	const related = useQuery(orpc.jobs.related.queryOptions({ input: { id: job.id } }));
	// A failed related read is said where it would have shown (Details), with a retry; a refusal is not
	// a failure. Everything else on the pane stays.
	const retryRelated = related.isError && readRefusalOf(related.error) === null ? () => void related.refetch() : undefined;
	const uiWords = useUiWords();
	const [json, setJson] = useState<"inputs" | "metadata" | null>(null);
	// The production acknowledgement a mid-apply cancel asks for (§4).
	const [acknowledged, setAcknowledged] = useState(false);
	const cancelKind = runStageOf(job.status, logFacts.live?.label ?? null);

	// Before the clock is read (server render, hydration) a pending request reads as waiting, the
	// same rule `approvalStanding` follows.
	const at = now ?? 0;
	const pane = paneJobOf(job);
	const tabs = tabsFor(pane);
	const tab = currentTab(pane, askedTab, at);
	const primary = primaryAction(pane, at, related.data?.rerun_as ?? null);

	const invalidates = () => jobKeys(org, job);
	const rerun = useActionMutation(rerunJob, {
		invalidates,
		// The new job opens in the pane, so the screen is the message.
		outcome: { on: "screen" },
		onSuccess: (created) => {
			onConfirm(null);
			onQueued(created.id);
		},
	});
	// The pane shows the cancel landing (the status turns to Cancelled), so no toast.
	const cancel = useActionMutation(cancelJob, { invalidates, outcome: { on: "screen" }, onSuccess: () => onConfirm(null) });
	const apply = useActionMutation(applyPlan, {
		invalidates,
		// The deploy job opens in the pane, so the screen is the message.
		outcome: { on: "screen" },
		onSuccess: (created) => {
			onConfirm(null);
			onQueued(created.jobId);
		},
	});
	// A drift check's "put it back" queues a plan of its environment: the plan shows what a deploy
	// would restore. Same landing as a re-plan: the new job is selected.
	const planEnv = useActionMutation(planEnvironmentAction, {
		invalidates,
		// The new plan opens in the pane, so the screen is the message.
		outcome: { on: "screen" },
		onSuccess: (created) => {
			onConfirm(null);
			onQueued(created.jobId);
		},
	});
	const actionLoading = rerun.isPending || cancel.isPending || apply.isPending || planEnv.isPending;
	// Another job, in this pane's own mode: beside the list (filters kept) or as a page.
	const params = useWorkspaceParams();
	const jobHref = (id: string) => (focus ? `/${org}/~/jobs/${id}` : params.hrefWith({ job: id }));
	const driftPlan =
		job.job_type === "DETECT_DRIFT" && job.project_id !== null && job.environment_id !== null && job.can.plan
			? { projectId: job.project_id, environmentId: job.environment_id }
			: null;

	// How this job may be run again — the rule `rerunJob` applies on the server (lib/jobs/operation.ts).
	const rerunRoute = rerunRouteOf({ job_type: job.job_type, project_id: job.project_id, environment_id: job.environment_id });
	const rerunnable = rerunRoute.kind !== "refuse" ? rerunRoute : null;

	/** Shows a tab, writing it to the link unless it is the job's default. */
	const chooseTab = (next: WorkspaceTab) => onTab(next === defaultTab(pane, at) ? null : next);
	/** The tab key `n` (1-based): the n-th tab this job shows, when it has one. */
	const tabKey = (n: number) => () => {
		const next = tabs[n - 1];
		if (next) chooseTab(next);
	};
	useShortcut(SHORTCUT_JOBS_PAGE_VIEW, () => onToggleFocus());
	useShortcut(SHORTCUT_JOBS_TAB_1, tabKey(1));
	useShortcut(SHORTCUT_JOBS_TAB_2, tabKey(2));
	useShortcut(SHORTCUT_JOBS_TAB_3, tabKey(3));
	useShortcut(SHORTCUT_JOBS_TAB_4, tabKey(4));
	/** The tab control's change: its value is untyped, so it is read back into a tab name. */
	const onTabChange = (value: unknown) => {
		const next = asWorkspaceTab(value);
		if (next) chooseTab(next);
	};

	// The Changes tab's count (fidelity audit JOB-14): the tab's own read, so the two cannot disagree.
	const changes = useQuery({ ...orpc.jobs.changes.queryOptions({ input: { id: job.id } }), enabled: tabs.includes("changes") });
	const changeCount = changeCountOf(changes.data ?? null);
	const info = JOB_TYPES[job.job_type];
	const Icon = info?.icon;
	const production = job.environment_stage === "production";
	const link = `/${org}/~/jobs/${job.id}`;

	/** Copies `text` and says so in a toast: a menu closes, so the screen cannot show it. */
	const copy = async (text: string, done: string) => {
		if (await copyText(text)) notify.done(done, { subject: `jobs:copy:${job.id}` });
		else notify.problem(t("copyFailed"), { subject: `jobs:copy:${job.id}` });
	};

	const primaryControl = (() => {
		switch (primary) {
			case "cancel":
				return (
					<DisabledReason reason={job.can.cancel ? null : MANAGE_DENIED_REASON}>
						<Button
							variant="outline"
							size="sm"
							className="h-8 text-destructive hover:text-destructive"
							onClick={() => onConfirm("cancel")}
							disabled={actionLoading}
							pending={cancel.isPending}
						>
							<Ban className="mr-1.5 size-3.5" />
							{cancel.isPending ? tDetail("cancelling") : tDetail("cancel")}
						</Button>
					</DisabledReason>
				);
			case "review":
				return job.approval ? (
					<Button size="sm" className="h-8" nativeButton={false} render={<Link href={approvalsPath(org, job.approval.id)} />}>
						{t("reviewRequest")}
					</Button>
				) : null;
			case "deploy":
				return job.can.deploy ? (
					<Button size="sm" className="h-8" disabled={actionLoading} pending={apply.isPending} onClick={() => onConfirm("deploy")}>
						{apply.isPending ? tDetail("deploying") : t("deployEllipsis")}
					</Button>
				) : (
					<DisabledReason reason={MANAGE_DENIED_REASON}>
						<Button size="sm" className="h-8">
							{t("deploy")}
						</Button>
					</DisabledReason>
				);
			case "replan":
				return (
					<DisabledReason reason={job.can.rerun ? null : MANAGE_DENIED_REASON}>
						<Button
							variant="outline"
							size="sm"
							className="h-8"
							onClick={() => onConfirm("replan")}
							disabled={actionLoading}
							pending={rerun.isPending}
						>
							<RotateCcw className="mr-1.5 size-3.5" />
							{rerun.isPending ? t("replanning") : t("replan")}
						</Button>
					</DisabledReason>
				);
			default:
				return null;
		}
	})();

	// The menu's Re-plan: offered there only when it is not already the header's action, and only
	// for a finished job the server would re-plan.
	const menuReplan = rerunnable !== null && isTerminal && primary !== "replan";

	return (
		<Tabs value={tab} onValueChange={onTabChange} className="flex min-h-0 flex-col gap-0 lg:h-full" data-slot="job-pane">
			<header className="shrink-0 border-b border-border/40 px-[18px] pt-3.5">
				<div className="flex items-start gap-3">
					<Button
						variant="ghost"
						size="icon"
						className="-ml-2 size-8 shrink-0 md:hidden"
						onClick={onClose}
						aria-label={t("allJobs")}
					>
						<ArrowLeft className="size-4" />
					</Button>
					{/* The mockup's `.pn-h` first line (fidelity audit JOB-13): the type, the cloud's mark, the
					    project in full ink and the environment in mono, and the production pill. */}
					<div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1 pt-1">
						{Icon && <Icon className="size-4 shrink-0 text-text-secondary" aria-hidden />}
						<span className="text-ui-lg font-medium text-text-primary">
							{jobTypeLabel(tJobs, job.job_type)}
							{job.destroy_plan && <span className="font-normal text-text-tertiary"> {t("destroySuffix")}</span>}
						</span>
						{job.provider && <ProviderIcon provider={job.provider} size={14} decorative className="shrink-0" />}
						{job.project_slug && (
							<span className="min-w-0 truncate text-ui-md">
								<Link href={projectHref(org, job.project_slug)} className="text-text-primary underline-offset-4 hover:underline">
									{job.project_name ?? job.project_slug}
								</Link>
								{job.environment_name && (
									<>
										<span className="text-text-tertiary">{" / "}</span>
										<Link
											href={`/${org}/${job.project_slug}/environments`}
											className="font-mono text-ui-sm text-text-secondary underline-offset-4 hover:underline"
										>
											{job.environment_name}
										</Link>
									</>
								)}
							</span>
						)}
						{production && (
							<span
								className="shrink-0 rounded-[2px] border border-border-strong px-1 font-mono text-ui-3xs uppercase leading-[14px] tracking-wider text-text-secondary"
								title={t("prodTitle")}
							>
								{tJobs("list.prod")}
							</span>
						)}
					</div>
					<TooltipProvider delayDuration={300}>
						<div className="flex shrink-0 items-center gap-1">
							{primaryControl}
							<Button
								variant="ghost"
								size="icon"
								className="size-8"
								onClick={onToggleFocus}
								aria-label={focus ? t("showList") : t("openAsPage")}
								aria-keyshortcuts="E"
								title={`${focus ? t("showList") : t("openAsPage")} · E`}
							>
								{focus ? <Minimize2 className="size-3.5" /> : <Maximize2 className="size-3.5" />}
							</Button>
							<DropdownMenu>
								<DropdownMenuTrigger
									render={
										<Button variant="ghost" size="icon" className="size-8" aria-label={t("moreActions")}>
											<MoreHorizontal className="size-4" />
										</Button>
									}
								/>
								<DropdownMenuContent align="end" className="min-w-52">
									<DropdownMenuItem onSelect={onToggleFocus}>
										{focus ? <Minimize2 className="size-3.5" /> : <Maximize2 className="size-3.5" />}
										{focus ? t("showList") : t("openAsPage")}
									</DropdownMenuItem>
									<DropdownMenuItem onSelect={() => void copy(new URL(link, window.location.origin).toString(), t("linkCopied"))}>
										<Link2 className="size-3.5" />
										{t("copyLink")}
									</DropdownMenuItem>
									<DropdownMenuItem onSelect={() => void copy(job.id, t("idCopied"))}>
										<Hash className="size-3.5" />
										{t("copyId")}
									</DropdownMenuItem>
									<DropdownMenuItem onSelect={() => setJson("inputs")}>
										<Braces className="size-3.5" />
										{t("viewInputs")}
									</DropdownMenuItem>
									{(menuReplan || job.job_type === "DESTROY" || hasReceipt(pane) || job.project_slug || job.cluster_id) && <DropdownMenuSeparator />}
									{menuReplan && (
										<DropdownMenuItem
											disabledReason={job.can.rerun ? null : MANAGE_DENIED_REASON}
											onSelect={() => onConfirm("replan")}
										>
											<RotateCcw className="size-3.5" />
											{t("replanEllipsis")}
										</DropdownMenuItem>
									)}
									{job.job_type === "DESTROY" && (
										<DropdownMenuItem disabledReason={RERUN_DESTROY}>
											<RotateCcw className="size-3.5" />
											{t("rerun")}
										</DropdownMenuItem>
									)}
									{hasReceipt(pane) && job.environment_id && (
										<DropdownMenuItem onSelect={() => router.push(evidenceReceiptHref(org, job.environment_id ?? ""))}>
											<ShieldCheck className="size-3.5" />
											{t("openEvidence")}
										</DropdownMenuItem>
									)}
									{/* What a deploy produced is reached from here, not from a box under its changes (the approved
									    mockup has none; fidelity audit JOB-17). */}
									{job.job_type === "DEPLOY" && job.status === "SUCCESS" && job.cluster_id && (
										<DropdownMenuItem onSelect={() => router.push(clusterHref(org, job.cluster_id ?? ""))}>
											<Server className="size-3.5" />
											{t("openCluster")}
										</DropdownMenuItem>
									)}
									{job.project_slug && (
										<DropdownMenuItem onSelect={() => router.push(projectHref(org, job.project_slug ?? ""))}>
											<FolderOpen className="size-3.5" />
											{t("openProject")}
										</DropdownMenuItem>
									)}
								</DropdownMenuContent>
							</DropdownMenu>
						</div>
					</TooltipProvider>
				</div>

				{/* The state, who it is for and when — the breadcrumb carries none of these, and the runner and
				    the id are the Details tab's (fidelity audit JOB-2). */}
				<PaneMeta job={job} waiting={isWaiting(pane, at)} now={now} authorLabel={authorLabel} />
				{onRetryAuthors && (
					<Notice tone="problem" className="mt-2" action={{ label: uiWords.tryAgain, onSelect: onRetryAuthors }}>
						{t("authorsFailed")}
					</Notice>
				)}

				<div className="mt-2 flex items-end justify-between gap-3">
						<TabsList variant="line" aria-label={t("tabsLabel")} className="h-9 -mb-px">
							{tabs.map((key) => (
								<TabsTrigger
									key={key}
									value={key}
									aria-keyshortcuts={String(tabs.indexOf(key) + 1)}
									className="flex-none px-2.5 text-ui-md"
								>
									{t(`tabs.${key}`)}
									{key === "changes" && changeCount !== null && (
										<span className="font-mono text-ui-2xs text-text-tertiary" data-slot="tab-count">
											{changeCount}
										</span>
									)}
									{key === "approval" && isWaiting(pane, at) && (
										<span className="size-1.5 rounded-full bg-foreground" role="img" aria-label={t("waiting")} />
									)}
								</TabsTrigger>
							))}
						</TabsList>
						{/* The tabs' number keys, said as keys: a bare "1–4" read as a line range. Hidden from the
						    accessibility tree, as every shell key hint is; each trigger states its own key. */}
						<span className="hidden items-center gap-1 pb-2.5 text-ui-2xs text-text-tertiary lg:inline-flex" aria-hidden>
							{t("tabKeys")}
							<ShortcutHint id={SHORTCUT_JOBS_TAB_1} />
							–
							<ShortcutHint id={TAB_SHORTCUTS[tabs.length - 1] ?? SHORTCUT_JOBS_TAB_1} />
						</span>
				</div>
			</header>

			{/* `data-jobs-reading` marks a reading region: J and K do not move the list from inside it. */}
				<TabsContent value="changes" className={cn("min-h-0 px-5 py-4", WORKSPACE_SCROLL)} data-jobs-reading="">
					<ChangesTab
						jobId={job.id}
						jobHref={jobHref}
						selfHostedRunner={job.runner?.operator === "self"}
						onReplan={driftPlan ? () => onConfirm("replan") : undefined}
					/>
				</TabsContent>
				<TabsContent value="log" className={cn("flex min-h-0 flex-col", JOB_LOG_TAB_HEIGHT)} data-jobs-reading="">
					<Verdict
						job={job}
						org={org}
						logs={log.logs}
						facts={logFacts}
						typicalSeconds={related.data?.typical_seconds ?? null}
						active={isActive}
						onGoToLine={(line) => setGoTo((was) => ({ line, seq: (was?.seq ?? 0) + 1 }))}
						onReplan={rerunnable !== null && isTerminal && job.can.rerun ? () => onConfirm("replan") : null}
					/>
					<JobLog
						goTo={goTo}
						logs={log.logs}
						status={job.status}
						active={isActive}
						createdAt={job.created_at}
						org={org}
						jobId={job.id}
						stream={log.state}
						onReconnect={log.reconnect}
						heldByIncident={job.held_by_incident}
					/>
				</TabsContent>
				<TabsContent value="approval" className={cn("min-h-0 px-5 py-4", WORKSPACE_SCROLL)} data-jobs-reading="">
					{job.approval && (
						<ApprovalTab
							jobId={job.id}
							approval={job.approval}
							org={org}
							run={job.job_type === "PLAN" ? null : { id: job.id, status: job.status }}
						/>
					)}
				</TabsContent>
				<TabsContent value="details" className={cn("min-h-0 px-5 py-4", WORKSPACE_SCROLL)} data-jobs-reading="">
					<DetailsTab
						job={job}
						org={org}
						sections={logStructure.sections}
						related={related.data ?? null}
						onRetryRelated={retryRelated}
						authorLabel={authorLabel}
						onJson={setJson}
					/>
				</TabsContent>

			{/* Mounted whatever the status: a job that finishes while the dialog is open keeps its
			    question on screen, and `cancelJob` refuses a status it cannot cancel on the server.
			    `confirmLabel` is NOT "Cancel": the dialog's own way out is already called that. */}
			<ConfirmAction
				open={confirm === "cancel"}
				onOpenChange={(open) => {
					onConfirm(open ? "cancel" : null);
					if (!open) setAcknowledged(false);
				}}
				title={tDetail(cancelKind === "applying" ? "cancelApplyTitle" : "cancelTitle")}
				description={tDetail(cancelKind === "queued" ? "cancelQueued" : cancelKind === "reading" ? "cancelReading" : "cancelApplying")}
				confirmLabel={tDetail(cancelKind === "applying" ? "cancelApplyConfirm" : "cancelConfirm")}
				pendingLabel={tDetail("cancelling")}
				cancelLabel={tDetail(cancelKind === "queued" ? "keepQueued" : "keepRunning")}
				severity={{ level: "confirm" }}
				gate={cancelKind === "applying" ? <CancelApplyFacts job={job} acknowledged={acknowledged} onAcknowledge={setAcknowledged} /> : undefined}
				gateLabel={tDetail("cancelFactsLabel")}
				blocked={cancelKind === "applying" && job.environment_stage === "production" && !acknowledged}
				mutation={cancel}
				variables={{ jobId: job.id }}
			/>
			{/* Mounted only while asked for: it reads the plan's changes and the org's runners. */}
			{primary === "deploy" && job.can.deploy && confirm === "deploy" && (
				<DeployDialog
					open
					onOpenChange={(open) => onConfirm(open ? "deploy" : null)}
					planId={job.id}
					digest={job.execution_metadata?.verify_receipt?.receipt.plan_sha256 ?? null}
					pending={apply.isPending}
					onDeploy={(runnerId) => apply.submit({ planJobId: job.id, runnerId })}
				/>
			)}
			{driftPlan && (
				<ConfirmAction
					open={confirm === "replan"}
					onOpenChange={(open) => onConfirm(open ? "replan" : null)}
					title={t("replanTitle")}
					description={t("replanDriftDescription", { environment: job.environment_name ?? t("thisEnvironment") })}
					confirmLabel={t("replan")}
					pendingLabel={t("replanning")}
					severity={{ level: "confirm" }}
					gate={<ReplanFacts job={job} designSince={related.data?.design_since ?? null} />}
					gateLabel={t("replanFactsLabel")}
					mutation={planEnv}
					variables={driftPlan}
				/>
			)}
			{rerunnable && (
				<ConfirmAction
					open={confirm === "replan"}
					onOpenChange={(open) => onConfirm(open ? "replan" : null)}
					title={t("replanTitle")}
					description={rerunDescription(tJobs, rerunnable, job)}
					confirmLabel={t("replan")}
					pendingLabel={t("replanning")}
					severity={{ level: "confirm" }}
					gate={<ReplanFacts job={job} designSince={related.data?.design_since ?? null} />}
					gateLabel={t("replanFactsLabel")}
					mutation={rerun}
					variables={{ jobId: job.id }}
				/>
			)}
			<JsonDialog
				open={json === "inputs"}
				onOpenChange={(open) => setJson(open ? "inputs" : null)}
				title={t("json.inputsTitle")}
				description={t("json.inputsDescription")}
				value={job.config_snapshot}
				fileName={`job-${job.id.slice(0, 8)}-inputs.json`}
			/>
			<JsonDialog
				open={json === "metadata"}
				onOpenChange={(open) => setJson(open ? "metadata" : null)}
				title={t("json.metadataTitle")}
				description={t("json.metadataDescription")}
				value={job.execution_metadata}
				fileName={`job-${job.id.slice(0, 8)}-metadata.json`}
			/>
		</Tabs>
	);
}

/**
 * The verdict over the log (§3.2): a failure names its cause and the first thing a person can act
 * on (`JobFailureSummary`), a cancel says so, and a deploy names what it went on without.
 */
function Verdict({
	job,
	org,
	logs,
	facts,
	typicalSeconds,
	active,
	onGoToLine,
	onReplan,
}: {
	job: JobDetailRow;
	org: string;
	logs: Parameters<typeof JobFailureSummary>[0]["logs"];
	facts: VerdictFacts;
	/** How long runs like this one usually take (S9), or null. */
	typicalSeconds: number | null;
	active: boolean;
	onGoToLine: (line: number) => void;
	/** Opens the Re-plan confirm; null when this job cannot be re-planned by this person. */
	onReplan: (() => void) | null;
}) {
	const t = useTranslations("jobs.detail");
	const failed = job.status === "FAILED";
	if (active && facts.live !== null) return <LiveVerdict live={facts.live} startedAt={job.started_at} typicalSeconds={typicalSeconds} />;
	if (failed) return <FailedVerdict job={job} org={org} logs={logs} facts={facts} onGoToLine={onGoToLine} onReplan={onReplan} />;
	if (!failed && job.status !== "CANCELLED") {
		return (
			<div className="shrink-0 px-5 empty:hidden [&>*]:mb-3">
				<DeployWarnings job={{ job_type: job.job_type, execution_metadata: job.execution_metadata }} />
			</div>
		);
	}
	return (
		<div
			className={cn(
				"mx-5 mt-4 mb-3 shrink-0 rounded-md border px-3 py-2",
				failed ? "border-destructive/30 bg-destructive/5" : "border-border bg-muted/30",
			)}
			data-slot="job-verdict"
		>
			<p className="flex items-center gap-2 text-ui-md font-medium text-text-primary">
				{failed ? <XCircle className="size-4 shrink-0 text-destructive" /> : <Ban className="size-4 shrink-0 text-text-tertiary" />}
				{failed ? t("jobFailed") : t("jobCancelled")}
			</p>
			<JobFailureSummary
				logs={logs}
				errorMessage={job.error_message}
				executionMetadata={job.execution_metadata}
				cloudIdentityId={job.cloud_identity_id}
				configSnapshot={job.config_snapshot}
				moveTarget={job.project_slug ? { org, projectSlug: job.project_slug, environmentId: job.environment_id } : null}
			/>
			{failed && facts.firstError !== null && (
				<Button variant="outline" size="xs" className="mt-2" onClick={() => onGoToLine(facts.firstError ?? 1)}>
					{t("goToLine", { line: facts.firstError })}
				</Button>
			)}
			{failed && <DeployWarnings job={{ job_type: job.job_type, execution_metadata: job.execution_metadata }} />}
		</div>
	);
}

/**
 * A failed job's verdict, as the approved jobs mockup draws it (`.verdict2.crit`, re-audit 2): a dark
 * bar on the left, the failure in plain words as the headline, one line on how long it ran, where it
 * stopped and what that left behind, the causes and the region moves when there are any, then the
 * fixes — Re-plan and Go to line N. The raw error stays in the log, on the highlighted line.
 */
function FailedVerdict({
	job,
	org,
	logs,
	facts,
	onGoToLine,
	onReplan,
}: {
	job: JobDetailRow;
	org: string;
	logs: Parameters<typeof JobFailureSummary>[0]["logs"];
	facts: VerdictFacts;
	onGoToLine: (line: number) => void;
	onReplan: (() => void) | null;
}) {
	const t = useTranslations("jobs.detail");
	const tPhase = useTranslations("jobs.log.phases");
	const tPane = useTranslations("jobs.pane");
	const headline = failureHeadline(logs, job.error_message, job.execution_metadata) ?? t("jobFailed");
	const startedAt = job.started_at ?? job.created_at;
	const endedAt = job.completed_at ?? null;
	const duration = endedAt === null ? null : formatDuration(new Date(endedAt).getTime() - new Date(startedAt).getTime());
	const phase = facts.errorPhase === null ? null : tPhase(facts.errorPhase).toLocaleLowerCase();
	const line = facts.firstError;
	const where =
		duration === null
			? null
			: phase !== null && line !== null
				? t("failedSub.phaseLine", { duration, phase, line })
				: line !== null
					? t("failedSub.line", { duration, line })
					: t("failedSub.plain", { duration });
	// A deploy or destroy that reached the apply leaves what it made behind; anything stopped before it
	// changed nothing (the runner applies nothing after a failed plan or check).
	const changedSomething = (job.job_type === "DEPLOY" || job.job_type === "DESTROY") && facts.errorPhase === "apply";
	return (
		<div
			className="flex shrink-0 items-start gap-3 border-b px-[18px] py-3 shadow-[inset_3px_0_0_var(--signal-critical)]"
			data-slot="job-verdict"
			data-state="failed"
		>
			<StatusBadge status="FAILED" showLabel={false} className="mt-1.5" />
			<div className="min-w-0 flex-1">
				<p className="text-ui-lg font-medium leading-snug text-text-primary" data-slot="verdict-headline">
					{headline}
				</p>
				<p className="mt-0.5 text-ui-sm text-text-secondary">
					{where}
					{where && " "}
					{changedSomething ? t("failedSub.kept") : t("failedSub.none")}
				</p>
				<JobFailureSummary
					logs={logs}
					errorMessage={job.error_message}
					executionMetadata={job.execution_metadata}
					cloudIdentityId={job.cloud_identity_id}
					configSnapshot={job.config_snapshot}
					moveTarget={job.project_slug ? { org, projectSlug: job.project_slug, environmentId: job.environment_id } : null}
					inset={false}
					logBelow={false}
					omitHeadline
				/>
				{(onReplan !== null || line !== null) && (
					<div className="mt-2.5 flex flex-wrap gap-1.5">
						{onReplan !== null && (
							<Button variant="ghost" size="xs" onClick={onReplan}>
								<RotateCcw className="size-3.5" />
								{tPane("replan")}
							</Button>
						)}
						{line !== null && (
							<Button variant="ghost" size="xs" onClick={() => onGoToLine(line)}>
								{t("goToLine", { line })}
							</Button>
						)}
					</div>
				)}
				<DeployWarnings job={{ job_type: job.job_type, execution_metadata: job.execution_metadata }} />
			</div>
		</div>
	);
}

/** What the verdict reads off the log: the first error line, and the phase a running job is in. */
interface VerdictFacts {
	/** The number of the first error line; null when there is none. */
	firstError: number | null;
	/** The phase the first error line is in; null without one or without markers. */
	errorPhase: LogPhase | null;
	/** The phase a running job is in and when it began (Jobs S6); null without markers. */
	live: { section: LogSection; label: LogPhase } | null;
}

/** The facts the verdict reads off a job's log rows. */
function verdictFacts(logs: Parameters<typeof expandLogLines>[0]): VerdictFacts {
	const lines = expandLogLines(logs);
	const { sections, outcome } = buildLogSections(lines);
	const errorAt = lines.findIndex((line) => tickKindOf(line) === "error");
	const last = sections.at(-1);
	const errorSection = errorAt < 0 ? undefined : sections.find((s) => errorAt >= s.start && errorAt < s.end);
	return {
		firstError: errorAt < 0 ? null : errorAt + 1,
		errorPhase: errorSection?.phase ?? null,
		live: outcome === null && last?.phase ? { section: last, label: last.phase } : null,
	};
}

/**
 * A running job's verdict: the phase it is in and how long that has taken, ticking. "Of about N"
 * and the progress bar need the typical duration (Jobs S9), which lands with the Details tab.
 */
function LiveVerdict({
	live,
	startedAt,
	typicalSeconds,
}: {
	live: NonNullable<VerdictFacts["live"]>;
	/** When the job started running, for the whole run's elapsed time. */
	startedAt: string | Date | null;
	typicalSeconds: number | null;
}) {
	const t = useTranslations("jobs.log.phases");
	const tLog = useTranslations("jobs.log");
	const now = useSecondsClock();
	const started = live.section.startedAt ? Date.parse(live.section.startedAt) : null;
	const runStart = startedAt === null ? null : new Date(startedAt).getTime();
	const elapsed = runStart !== null && now !== null ? now - runStart : null;
	const typical = typicalSeconds === null ? null : typicalSeconds * 1000;
	return (
		<div className="mx-5 mt-4 mb-3 shrink-0 rounded-md border px-3 py-2" data-slot="job-verdict" data-state="live">
			<p className="flex items-center gap-2 text-ui-md font-medium text-text-primary">
				{t(live.label)}
				{started !== null && now !== null && (
					<span className="font-normal tabular-nums text-text-tertiary">· {formatDuration(now - started)}</span>
				)}
			</p>
			{elapsed !== null && typical !== null && (
				<>
					<p className="mt-1 text-ui-sm tabular-nums text-text-secondary">
						{tLog(elapsed > typical ? "typicalOver" : "typicalOf", {
							elapsed: formatDuration(elapsed),
							typical: formatDuration(typical),
						})}
					</p>
					{/* Drawn from the sentence above, which carries it for a screen reader. */}
					<div className="mt-2 h-1 overflow-hidden rounded-full bg-muted" aria-hidden data-slot="verdict-progress">
						<div className="h-full bg-text-secondary" style={{ width: `${Math.min(100, (elapsed / typical) * 100)}%` }} />
					</div>
				</>
			)}
		</div>
	);
}

/** What a mid-apply cancel leaves behind, and — in production — the acknowledgement it asks for. */
function CancelApplyFacts({
	job,
	acknowledged,
	onAcknowledge,
}: {
	job: JobDetailRow;
	acknowledged: boolean;
	onAcknowledge: (value: boolean) => void;
}) {
	const t = useTranslations("jobs.detail");
	const progress = applyProgressOf(job.execution_metadata);
	return (
		<div className="space-y-2 text-ui-sm">
			<dl className="space-y-1 rounded-md border border-border px-3 py-2">
				<div className="flex gap-3">
					<dt className="w-32 shrink-0 text-text-tertiary">{t("cancelFactApplied")}</dt>
					<dd className="text-text-primary">
						{progress ? t("cancelFactAppliedValue", { applied: progress.applied, total: progress.total }) : t("cancelFactUnknown")}
					</dd>
				</div>
				{progress?.applying && (
					<div className="flex gap-3">
						<dt className="w-32 shrink-0 text-text-tertiary">{t("cancelFactInProgress")}</dt>
						<dd className="break-all font-mono text-text-primary">{progress.applying}</dd>
					</div>
				)}
				<div className="flex gap-3">
					<dt className="w-32 shrink-0 text-text-tertiary">{t("cancelFactRolledBack")}</dt>
					<dd className="text-text-primary">{t("cancelFactNothing")}</dd>
				</div>
				<div className="flex gap-3">
					<dt className="w-32 shrink-0 text-text-tertiary">{t("cancelFactAfter")}</dt>
					<dd className="text-text-primary">{t("cancelFactReplan")}</dd>
				</div>
			</dl>
			{job.environment_stage === "production" && (
				<label className="flex items-start gap-2">
					<Checkbox checked={acknowledged} onCheckedChange={(v) => onAcknowledge(v === true)} className="mt-0.5" />
					<span className="text-text-primary">{t("cancelAcknowledge", { environment: job.environment_name ?? "production" })}</span>
				</label>
			)}
		</div>
	);
}

/** What a re-plan will use (§4): the design as it is now, whether it moved, where it runs. */
function ReplanFacts({ job, designSince }: { job: JobDetailRow; designSince: { writes: number; last_at: string | null } | null }) {
	const rel = useRelativeTime();
	const t = useTranslations("jobs.pane");
	// "an hour ago" reads the clock: the dialog can be open on the server render (`?confirm=replan`), so
	// the relative time waits for hydration rather than disagreeing with the browser's clock.
	const hydrated = useHydrated();
	return (
		<dl className="space-y-1 rounded-md border border-border px-3 py-2 text-ui-sm" data-slot="replan-facts">
			{designSince && (
				<div className="flex gap-3">
					<dt className="w-28 shrink-0 text-text-tertiary">{t("replanDesign")}</dt>
					<dd className="text-text-primary">
						{designSince.writes === 0
							? t("replanDesignSame")
							: hydrated
								? t("replanDesignChanged", {
										count: designSince.writes,
										when: designSince.last_at ? rel(designSince.last_at) : "",
									})
								: null}
					</dd>
				</div>
			)}
			<div className="flex gap-3">
				<dt className="w-28 shrink-0 text-text-tertiary">{t("replanRunner")}</dt>
				<dd className="text-text-primary">{t("replanRunnerAny")}</dd>
			</div>
			{job.environment_stage === "production" && (
				<div className="flex gap-3">
					<dt className="w-28 shrink-0 text-text-tertiary">{t("replanAfter")}</dt>
					<dd className="text-text-primary">{t("replanAfterProduction")}</dd>
				</div>
			)}
		</dl>
	);
}

/** How many resources the Changes tab lists, for its tab label; null when it lists none or has not read. */
function changeCountOf(changes: JobChanges | null): number | null {
	if (changes === null) return null;
	const n = changes.kind === "drift" ? changes.drifted.length : changes.resources.length;
	return n > 0 ? n : null;
}
