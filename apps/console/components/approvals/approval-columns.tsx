"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import type { ColumnDef } from "@tanstack/react-table";
import { RelativeTime } from "@/components/jobs/columns";
import type { ApprovalListItem } from "@/lib/queries/approvals";
import { ApprovalCountdown } from "./approval-countdown";
import { ApprovalStatusBadge, OperationTag, ProductionPill, RequesterMark } from "./approval-marks";
import { useTranslations } from "next-intl";
import { requestedThrough } from "./approval-vocabulary";
import { useApprovalWords } from "./approval-words";

/** The row's "what": the operation tag, project / environment (the project alone for a project delete), and the Production pill. */
export function RequestCell({ row }: { row: ApprovalListItem }) {
	return (
		<span className="flex min-w-0 flex-wrap items-center gap-2">
			<OperationTag operation={row.operation} />
			<span className="min-w-0 truncate text-text-primary">
				{row.project_name}
				{row.environment_name !== null ? (
					<>
						{" "}
						/ <span className="font-mono">{row.environment_name}</span>
					</>
				) : null}
			</span>
			{row.environment_stage === "production" ? <ProductionPill /> : null}
		</span>
	);
}

/** The person a request is for, and under them what asked on their behalf. */
function RequestedForCell({ row }: { row: ApprovalListItem }) {
	const t = useTranslations("approvals.list");
	const words = useApprovalWords();
	const through = requestedThrough(row, words);
	return (
		<span className="flex min-w-0 flex-col">
			<span className="truncate text-text-primary">{row.requester_name ?? t("unknownPerson")}</span>
			<span className="flex items-center gap-1 text-ui-sm text-text-secondary">
				<RequesterMark approval={row} />
				<span className="truncate">{through.name}</span>
			</span>
		</span>
	);
}

/**
 * The last column: a waiting request's countdown, or how a decided one ended — "Approved by Dana
 * Petrova", "Used by job 5c7d2e81", "Expired without a decision", "Replaced by a newer plan".
 */
function OutcomeCell({ row }: { row: ApprovalListItem }) {
	const t = useTranslations("approvals.outcome");
	const line = (lead: string, rest: string, mono = false) => (
		<span className="flex flex-col text-ui-sm">
			<span className="text-text-secondary">{lead}</span>
			<span className={mono ? "font-mono text-text-primary" : "text-text-primary"}>{rest}</span>
		</span>
	);
	switch (row.status) {
		case "pending":
			return <ApprovalCountdown expiresAt={row.expires_at} />;
		case "approved":
			return line(t("approvedBy"), row.approver_name ?? t("aTeammate"));
		case "rejected":
			return line(t("deniedBy"), row.approver_name ?? t("aTeammate"));
		case "consumed":
			return row.consumed_job_id
				? line(t("usedByJob"), row.consumed_job_id.slice(0, 8), true)
				: line(t("used"), t("byItsJob"));
		case "expired":
			return row.approver_name ? line(t("expired"), t("approvedNeverUsed")) : line(t("expired"), t("noDecision"));
		case "superseded":
			return line(t("replacedBy"), t("newerPlan"));
	}
}

/**
 * The approvals list's columns (spec §1.3). No Plan column: the list read carries no plan counts, and
 * reading every row's plan job to draw one would be a read per row — the counts are in the sheet.
 */
export function buildApprovalColumns(headers: {
	status: string;
	request: string;
	requestedFor: string;
	digest: string;
	requested: string;
	outcome: string;
}): ColumnDef<ApprovalListItem>[] {
	return [
		{
			id: "status",
			header: headers.status,
			cell: ({ row }) => <ApprovalStatusBadge status={row.original.status} />,
		},
		{
			id: "request",
			header: headers.request,
			cell: ({ row }) => <RequestCell row={row.original} />,
		},
		{
			id: "requester",
			header: headers.requestedFor,
			cell: ({ row }) => <RequestedForCell row={row.original} />,
		},
		{
			id: "digest",
			header: headers.digest,
			cell: ({ row }) => <span className="font-mono text-ui-sm text-text-primary">{row.original.digest_prefix}</span>,
		},
		{
			id: "created",
			header: headers.requested,
			cell: ({ row }) => <RelativeTime at={row.original.created_at} />,
		},
		{
			id: "outcome",
			header: () => <span className="sr-only">{headers.outcome}</span>,
			cell: ({ row }) => <OutcomeCell row={row.original} />,
		},
	];
}
