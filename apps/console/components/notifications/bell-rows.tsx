"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The bell's rows, on one layout (the 2026-12-31 redraw, Δ2–Δ4 and Δ8): ONE status mark on the left
// in StatusBadge's tiers, a title, a second line whose place truncates and whose time never does,
// and on the right a dot that means unread on every row and nothing else. A row that is read (or a
// success, which never asks anything) drops to the secondary ink.

import Link from "next/link";
import type { ReactNode } from "react";
import { useTranslations } from "next-intl";
import { StatusBadge, type StatusTier } from "@repo/ui/status-badge";
import { cn } from "@repo/ui/utils";
import { jobWantsAttention, type JobNotification } from "@/hooks/use-job-notifications";
import type { SupportNotification } from "@/hooks/use-support-notifications";
import type { ApprovalNotification } from "@/hooks/use-approval-notifications";
import type { AlertFeedItem } from "@/lib/queries/alerts-feed";
import { accessChangeInboxPath, approvalsPath } from "@/lib/approvals/paths";
import { formatCaseNumber } from "@/components/support/cases/case-query";
import { globalHref } from "@/lib/routing";
import { JOB_TYPES } from "@/lib/jobs/format";
import { isEnumMember } from "@/lib/coerce";
import { useRelativeTime } from "@/components/time/relative-time";
import { alertTier, caseTier, decidedTier, jobTier } from "./bell-model";

/** Project and environment written the way Alerts, Activity and Approvals write them (Δ4). */
function scopeOf(project: string | null, environment: string | null): string {
	return [project, environment].filter(Boolean).join(" / ");
}

/** The props every row shape shares. */
interface RowFrameProps {
	href: string;
	tier: StatusTier;
	title: ReactNode;
	sub: ReactNode;
	when?: string;
	unread: boolean;
	read: boolean;
	onOpen?: () => void;
	/** The row's kind, for tests and the audit (`data-row`). */
	kind: string;
}

/** One row: mark · title over (place · time) · unread dot. */
function RowFrame({ href, tier, title, sub, when, unread, read, onOpen, kind }: RowFrameProps) {
	const t = useTranslations("shell.notifications");
	return (
		<Link
			href={href}
			onClick={onOpen}
			data-row={kind}
			data-unread={unread ? "true" : undefined}
			className="flex items-center gap-3 border-b border-border/50 px-4 py-2.5 transition-colors hover:bg-muted/50 focus-visible:bg-muted/50 focus-visible:outline-none"
		>
			<span aria-hidden className="grid w-3.5 shrink-0 place-items-center">
				<StatusBadge status={tier} tier={tier} showLabel={false} />
			</span>
			<span className="min-w-0 flex-1">
				<span
					className={cn(
						"block truncate text-ui-sm",
						read ? "font-normal text-text-secondary" : "font-medium text-foreground",
					)}
				>
					{title}
				</span>
				<span className="mt-0.5 flex gap-2 text-ui-xs text-text-tertiary">
					<span className="min-w-0 flex-1 truncate">{sub}</span>
					{when ? (
						<span data-bell-time className="shrink-0 whitespace-nowrap">
							{when}
						</span>
					) : null}
				</span>
			</span>
			{/* Always laid out, so every row's text ends at the same edge; shown only when unread. */}
			<span
				aria-hidden
				className={cn("h-2 w-2 shrink-0 rounded-full bg-foreground", !unread && "invisible")}
			/>
			{unread ? <span className="sr-only">{t("unreadMark")}</span> : null}
		</Link>
	);
}

/** An open alert: severity in words, then where (Δ8). It is not "unread"; it closes on Alerts. */
export function AlertRow({ n, org }: { n: AlertFeedItem; org: string }) {
	const rel = useRelativeTime();
	const t = useTranslations("shell.notifications");
	const severity =
		n.severity === "critical" ? t("alertCritical") : n.severity === "warning" ? t("alertWarning") : t("alertInfo");
	const scope = scopeOf(n.projectName, n.environmentName);
	return (
		<RowFrame
			kind="alert"
			href={globalHref(org, `alerts?alert=${n.id}`)}
			tier={alertTier(n.severity)}
			title={n.title}
			sub={scope ? `${severity} · ${scope}` : severity}
			when={rel(n.lastAt)}
			unread={false}
			read={false}
		/>
	);
}

/** A request waiting on you, named by what it asks: "Deploy payments-api / production" (Δ2). */
export function WaitingRow({
	n,
	org,
	onRead,
}: {
	n: ApprovalNotification;
	org: string;
	onRead: (readKey: string) => void;
}) {
	const rel = useRelativeTime();
	const t = useTranslations("shell.notifications.approval");
	const href = n.kind === "access" ? accessChangeInboxPath(org, n.id) : approvalsPath(org, n.id);
	const title =
		n.kind === "access"
			? (n.summary ?? "")
			: t("waitingWhat", {
					operation: n.operation ? t(`operationTitle.${n.operation}`) : "",
					target: scopeOf(n.project_name, n.environment_name),
				});
	const name = n.person_name ?? n.credential_name ?? t("someone");
	return (
		<RowFrame
			kind="waiting"
			href={href}
			tier="pending"
			title={title}
			sub={t("waitingSub", { name, when: rel(n.at) })}
			unread={!n.read}
			read={n.read}
			onOpen={() => onRead(n.key)}
		/>
	);
}

/** A decision someone made on your request; opens the inbox on Decided with it selected. */
export function DecidedRow({
	n,
	org,
	onRead,
}: {
	n: ApprovalNotification;
	org: string;
	onRead: (readKey: string) => void;
}) {
	const rel = useRelativeTime();
	const t = useTranslations("shell.notifications.approval");
	const href =
		n.kind === "access" ? accessChangeInboxPath(org, n.id, "decided") : approvalsPath(org, n.id, "decided");
	const what =
		n.kind === "access"
			? (n.summary ?? "")
			: t("what", {
					operation: n.operation ? t(`operation.${n.operation}`) : "",
					target: scopeOf(n.project_name, n.environment_name),
				});
	const name = n.person_name ?? n.credential_name ?? t("someone");
	return (
		<RowFrame
			kind="decided"
			href={href}
			tier={decidedTier(n.decision)}
			title={n.decision === "denied" ? t("deniedTitle", { what }) : t("approvedTitle", { what })}
			sub={t("decidedSub", { name })}
			when={rel(n.at)}
			unread={!n.read}
			read={n.read}
			onOpen={() => onRead(n.key)}
		/>
	);
}

/** The finished outcomes the bell has a sentence for (it lists only finished jobs). */
const JOB_OUTCOMES = ["SUCCESS", "FAILED", "CANCELLED"] as const;

/**
 * One of your finished jobs. Only a failed or cancelled job not yet read carries the dot; a success
 * is listed as the record of its toast and never asks anything, so it is drawn read.
 */
export function JobRow({
	n,
	org,
	onRead,
}: {
	n: JobNotification;
	org: string;
	onRead: (readKey: string) => void;
}) {
	const rel = useRelativeTime();
	const t = useTranslations("shell.notifications");
	const job = JOB_TYPES[n.jobType]?.label ?? n.jobType;
	const title = isEnumMember(n.status, JOB_OUTCOMES) ? t(`jobOutcome.${n.status}`, { job }) : job;
	const attention = jobWantsAttention(n);
	return (
		<RowFrame
			kind="job"
			href={globalHref(org, `jobs/${n.jobId}`)}
			tier={jobTier(n.status)}
			title={title}
			sub={scopeOf(n.projectName, n.environmentName)}
			when={rel(n.createdAt)}
			unread={attention}
			read={!attention}
			onOpen={() => onRead(n.readKey)}
		/>
	);
}

/** One of your support cases with activity: its reference and subject, then where it stands. */
export function CaseRow({
	n,
	org,
	onRead,
}: {
	n: SupportNotification;
	org: string;
	onRead: (readKey: string) => void;
}) {
	const rel = useRelativeTime();
	const ts = useTranslations("support.labels");
	return (
		<RowFrame
			kind="case"
			href={globalHref(org, `support/cases/${n.caseId}`)}
			tier={caseTier(n.status)}
			title={
				<>
					<span className="font-mono text-ui-2xs text-text-tertiary">{formatCaseNumber(n.caseNumber)}</span>{" "}
					{n.subject}
				</>
			}
			sub={ts(`status.${n.status}`)}
			when={rel(n.lastMessageAt)}
			unread={!n.read}
			read={n.read}
			onOpen={() => onRead(n.readKey)}
		/>
	);
}
