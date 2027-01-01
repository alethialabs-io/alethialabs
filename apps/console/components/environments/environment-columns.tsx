"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The Environments table's columns: identity (name, default tag, what needs attention, stage, when
// it last changed, its classification), lifecycle status with its drift, the gates into the
// environment, and auto-heal. The row's menu sits beside the name, in the first cell: a table cell
// does not wrap and the table clips what overflows it, so a menu in a last column could be pushed
// out of reach. Presentational — every write is the page's
// (`environments-view.tsx`), reached through the handlers.

import type { QueryKey } from "@tanstack/react-query";
import type { ColumnDef } from "@tanstack/react-table";
import { formatMonthlyRate } from "@repo/format";
import { Badge } from "@repo/ui/badge";
import { Button } from "@repo/ui/button";
import { DisabledReason } from "@repo/ui/disabled-reason";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "@repo/ui/dropdown-menu";
import { StatusBadge } from "@repo/ui/status-badge";
import { Check, MoreHorizontal, TriangleAlert } from "lucide-react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import type { ProtectionSummary } from "@/app/server/actions/protection";
import type { EnvReconcileState } from "@/app/server/actions/reconcile";
import { ClassificationControl } from "@/components/classification/classification-control";
import { releasedLine, useHandoverDownload } from "@/components/deletion/released-environment";
import type { AssignedValue } from "@/lib/queries/classification";
import { envHref } from "@/lib/routing";
import type { EnvRow } from "@/lib/rpc/procedures/environments";
import { AutoHealSwitch } from "./auto-heal-switch";
import { RelativeStamp } from "./env-ui";
import { type EnvironmentsT, envStageLabel, envStatusLabel } from "./environments-facets";
import { envLifecycleBadge } from "./environment-status";

/** Where an environment runs, in a few words: its own cluster, or a namespace on whose cluster. */
function runsOnLabel(t: EnvironmentsT, env: Pick<EnvRow, "placement_mode" | "placement_host">): string {
	if (env.placement_mode === "dedicated") return t("columns.runsOwnCluster");
	const host = env.placement_host;
	if (env.placement_mode === "vcluster") {
		return host ? t("columns.runsVclusterOn", { environment: host }) : t("columns.runsVcluster");
	}
	return host ? t("columns.runsNamespaceOn", { environment: host }) : t("columns.runsNamespace");
}

/** One table row: the environment and everything the page read about it. */
export interface EnvironmentRow {
	id: string;
	env: EnvRow;
	reconcile: EnvReconcileState | undefined;
	protection: ProtectionSummary | undefined;
	/** Its classification chips; undefined until the batched read has answered. */
	classAssignments: AssignedValue[] | undefined;
	/** The project the environment belongs to — what its auto-heal write names. */
	projectId: string;
	/** The key of the read the page is showing, which an optimistic auto-heal change patches. */
	overviewKey: QueryKey;
}

/** The gates a classification value tagged on this environment forces onto promotions into it. */
function inheritedGates(t: EnvironmentsT, assignments: AssignedValue[] | undefined): string[] {
	const out: string[] = [];
	for (const a of assignments ?? []) {
		const e = a.enforcement;
		if (!e) continue;
		if (e.require_approval) {
			const gate = e.min_approvals > 1 ? t("gates.approvalTimes", { count: e.min_approvals }) : t("gates.approval");
			out.push(`${gate} · ${a.value_label}`);
		}
		if (e.require_verify_pass) out.push(`${t("gates.verify")} · ${a.value_label}`);
	}
	return out;
}

/** The protection rules that are ENFORCED, as short labels. */
function enforcedGates(t: EnvironmentsT, p: ProtectionSummary | undefined): string[] {
	if (!p) return [];
	const out: string[] = [];
	if (p.require_predecessor) out.push(t("gates.predecessor"));
	if (p.require_verify_pass) out.push(t("gates.verify"));
	if (p.require_approval) out.push(p.min_count ? t("gates.approvalTimes", { count: p.min_count }) : t("gates.approval"));
	if (p.soak_minutes != null) out.push(t("gates.soak", { minutes: p.soak_minutes }));
	if (p.cost_delta_threshold != null) out.push(t("gates.cost", { amount: formatMonthlyRate(p.cost_delta_threshold, "exact") }));
	return out;
}

/** A gate, as a chip. */
const GATE_CHIP =
	"inline-flex items-center rounded-sm border border-border-strong bg-surface-muted px-1.5 py-0.5 font-mono text-ui-2xs text-text-primary";

/** What the columns need from the page. */
export interface EnvironmentColumnsOptions {
	org: string;
	project: string;
	/** Why the viewer cannot change environments, or null when they can (`manageReason`). */
	manageDenied: string | null;
	onEditRules: (env: EnvRow) => void;
	onEditAdmission: (env: EnvRow) => void;
	onDuplicate: (env: EnvRow) => void;
	/** Open the destroy confirmation for `env` (the same one its settings card opens). */
	onDestroy: (env: EnvRow) => void;
	onDelete: (env: EnvRow) => void;
}

/** What a row's menu needs: the environment, its project, where its board is, and the page's handlers. */
interface RowMenuProps extends Pick<EnvironmentColumnsOptions, "org" | "project" | "manageDenied" | "onEditAdmission" | "onDuplicate" | "onDestroy" | "onDelete"> {
	env: EnvRow;
	projectId: string;
}

/**
 * The row's menu, named for its environment. It sits beside the environment's name, in the first
 * cell, so it is on screen at every width: as a last column it was pushed past the table's clipped
 * edge and could not be pressed.
 */
function RowMenu({ env, projectId, org, project, manageDenied, onEditAdmission, onDuplicate, onDestroy, onDelete }: RowMenuProps) {
	// Held here, not in the item: the menu closes on the click, and the item with it.
	const t = useTranslations("environments.columns");
	const handover = useHandoverDownload();
	const released = env.status === "RELEASED";
	return (
		<DropdownMenu>
			<DropdownMenuTrigger
				render={
					<Button
						variant="ghost"
						size="icon"
						className="size-7"
						aria-label={t("actionsFor", { name: env.name })}
					>
						<MoreHorizontal size={16} aria-hidden />
					</Button>
				}
			/>
			<DropdownMenuContent align="start" className="w-64">
				<DropdownMenuItem render={<Link href={envHref(org, project, env.id)} />}>
					{t("openInArchitecture")}
				</DropdownMenuItem>
				{/* A released environment's read-only state stays downloadable until it is deleted
				    (#6927); the action itself asks for the Release permission. */}
				{released && (
					<DropdownMenuItem disabled={handover.pending} onClick={() => handover.download(projectId, env.id)}>
						{t("downloadHandover")}
					</DropdownMenuItem>
				)}
				<DropdownMenuSeparator />
				{env.byo_admission_has_charts && (
					<DropdownMenuItem disabledReason={manageDenied} onClick={() => onEditAdmission(env)}>
						{t("changeAdmission")}
					</DropdownMenuItem>
				)}
				<DropdownMenuItem disabledReason={manageDenied} onClick={() => onDuplicate(env)}>
					{t("duplicate")}
				</DropdownMenuItem>
				{/* Destroy tears down what the environment runs in the cloud; it is offered for every
				    environment, the default one included — it was reachable only from the Architecture
				    page's settings card (beta run 2026-12-21). A released environment is no longer
				    Alethia's to tear down (#6927), so it says so. */}
				<DropdownMenuItem
					className="text-destructive focus:text-destructive"
					disabledReason={
						manageDenied ??
						(released ? t("destroyReleased") : null)
					}
					onClick={() => onDestroy(env)}
				>
					{t("destroy")}
				</DropdownMenuItem>
				{/* The default environment is the project's anchor and has no delete: the item is
				    absent for it, as it always was, not offered and refused. */}
				{!env.is_default && (
					<DropdownMenuItem
						className="text-destructive focus:text-destructive"
						disabledReason={manageDenied}
						onClick={() => onDelete(env)}
					>
						{t("delete")}
					</DropdownMenuItem>
				)}
			</DropdownMenuContent>
		</DropdownMenu>
	);
}

/** A cell of the Environments table, in the interface language. */
function EnvironmentNameCell({ row, ...options }: { row: EnvironmentRow } & EnvironmentColumnsOptions) {
	const t = useTranslations("environments");
	const { org, project, manageDenied, onEditAdmission, onDuplicate, onDestroy, onDelete } = options;
	const { env, reconcile, classAssignments } = row;
	const clusterMissing = reconcile?.clusterMissing ?? null;
	const drifted = reconcile?.driftInSync === false;
	return (
		// A table cell does not wrap; this one holds badges, so it is given a width to wrap in —
		// eight unwrapped columns pushed the row's menu past the table's clipped edge.
		<div className="flex min-w-0 max-w-sm flex-col gap-1.5 whitespace-normal">
			<div className="flex flex-wrap items-center gap-2">
				<Link
					href={envHref(org, project, env.id)}
					className="font-mono text-ui-md font-medium text-text-primary hover:underline"
				>
					{env.name}
				</Link>
				<RowMenu
					env={env}
					projectId={row.projectId}
					org={org}
					project={project}
					manageDenied={manageDenied}
					onEditAdmission={onEditAdmission}
					onDuplicate={onDuplicate}
					onDestroy={onDestroy}
					onDelete={onDelete}
				/>
				{env.is_default && (
					<span className="shrink-0 rounded-full border px-1.5 py-px font-mono text-ui-3xs uppercase tracking-wide text-text-tertiary">
						{t("columns.default")}
					</span>
				)}
				{reconcile?.deployPending && (
					<Badge variant="secondary" className="text-ui-2xs">
						{t("columns.undeployed")}
					</Badge>
				)}
				{clusterMissing && (
					<Badge variant="destructive" className="gap-1.5 text-ui-2xs">
						<TriangleAlert className="size-3" aria-hidden />
						{t("columns.clusterMissing")}
					</Badge>
				)}
				{drifted && !clusterMissing && (
					<Badge variant="secondary" className="gap-1.5 text-ui-2xs">
						<TriangleAlert className="size-3" aria-hidden />
						{t("columns.drifted")}
					</Badge>
				)}
			</div>
			<span className="text-ui-xs text-text-tertiary">
				{t.rich("columns.stageUpdated", {
					stage: envStageLabel(t, env.stage),
					runsOn: runsOnLabel(t, env),
					when: () => <RelativeStamp at={env.updated_at} />,
				})}
			</span>
			{/* Shown only where a BYO chart makes the setting mean something (#6541); changing it is
			    in the row's menu. */}
			{env.byo_admission_has_charts && (
				<span className="text-ui-xs text-text-tertiary" data-slot="byo-admission">
					{env.byo_admission_enforce ? t("columns.admissionRefuse") : t("columns.admissionReport")}
					{env.byo_admission_pending && t("columns.redeployToApply")}
				</span>
			)}
			<ClassificationControl
				kind="project_environment"
				id={env.id}
				canEdit={manageDenied === null}
				initialAssignments={classAssignments}
				label={env.name}
				compact
			/>
		</div>
	);
}

/** A cell of the Environments table, in the interface language. */
function EnvironmentStatusCell({ row }: { row: EnvironmentRow } & EnvironmentColumnsOptions) {
	const t = useTranslations("environments");
	const { env, reconcile } = row;
	const lifecycle = envLifecycleBadge(env.status);
	return (
		<div className="flex flex-col gap-1">
			<StatusBadge status={env.status} tier={lifecycle.tier} label={envStatusLabel(t, env.status)} />
			<span className="text-ui-xs text-text-tertiary">
				{env.status === "RELEASED" ? (
					// Nothing compares a released environment with the cloud any more (#6927).
					releasedLine(env.released_at)
				) : reconcile?.clusterMissing ? (
					t("columns.clusterDeleted")
				) : reconcile?.driftInSync === false ? (
					t("columns.diverged")
				) : reconcile?.driftInSync !== true ? (
					// Never scanned is not "in sync": nothing has compared the cloud with the state.
					t("columns.notScanned")
				) : (
					<span className="inline-flex items-center gap-1.5">
						<Check className="size-3" aria-hidden />
						{t("columns.inSync")}
					</span>
				)}
			</span>
		</div>
	);
}

/** A cell of the Environments table, in the interface language. */
function EnvironmentGatesCell({ row, ...options }: { row: EnvironmentRow } & EnvironmentColumnsOptions) {
	const t = useTranslations("environments");
	const { manageDenied, onEditRules } = options;
	const { env } = row;
	const own = enforcedGates(t, row.protection);
	const inherited = inheritedGates(t, row.classAssignments);
	return (
		<div className="flex max-w-[15rem] flex-col items-start gap-1.5 whitespace-normal">
			{own.length === 0 && inherited.length === 0 ? (
				<span className="text-text-tertiary">{t("columns.noGates")}</span>
			) : (
				<div className="flex flex-wrap gap-1">
					{own.map((gate) => (
						<span key={gate} className={GATE_CHIP}>
							{gate}
						</span>
					))}
					{inherited.map((gate) => (
						<span
							key={`inherited-${gate}`}
							className={`${GATE_CHIP} border-dashed`}
							title={t("columns.inheritedGate")}
						>
							{gate}
						</span>
					))}
				</div>
			)}
			<DisabledReason reason={manageDenied}>
				<Button
					variant="link"
					size="xs"
					className="h-auto p-0 text-ui-sm text-text-secondary"
					aria-label={t("columns.editRulesFor", { name: env.name })}
					onClick={() => onEditRules(env)}
				>
					{t("columns.editRules")}
				</Button>
			</DisabledReason>
		</div>
	);
}

/** A cell of the Environments table, in the interface language. */
function EnvironmentAutoHealCell({ row, ...options }: { row: EnvironmentRow } & EnvironmentColumnsOptions) {
	const t = useTranslations("environments");
	const { manageDenied } = options;
	const { env, reconcile, projectId, overviewKey } = row;
	// Alethia no longer manages a released environment, so nothing heals it (#6927).
	if (env.status === "RELEASED") return <span className="text-text-tertiary">{t("columns.autoHealReleased")}</span>;
	return (
		<AutoHealSwitch
			projectId={projectId}
			environmentId={env.id}
			environmentName={env.name}
			enabled={reconcile?.autoHeal ?? false}
			overviewKey={overviewKey}
			deniedReason={manageDenied}
		/>
	);
}

/** A column's header, in the interface language. */
function ColumnHeader({ label }: { label: "environment" | "status" | "gates" | "autoHeal" }) {
	const t = useTranslations("environments.columns");
	return t(label);
}

/**
 * The columns. A control the viewer may not use is rendered disabled WITH its reason
 * (`manageDenied`), never hidden: the auto-heal switch through `DisabledReason` (`AutoHealSwitch`),
 * the row's menu items through their own `disabledReason`.
 */
export function buildEnvironmentColumns(options: EnvironmentColumnsOptions): ColumnDef<EnvironmentRow>[] {
	return [
		{
			id: "environment",
			header: () => <ColumnHeader label="environment" />,
			accessorFn: (row) => row.env.name,
			cell: ({ row }) => <EnvironmentNameCell row={row.original} {...options} />,
		},
		{
			id: "status",
			header: () => <ColumnHeader label="status" />,
			accessorFn: (row) => envLifecycleBadge(row.env.status).label,
			cell: ({ row }) => <EnvironmentStatusCell row={row.original} {...options} />,
		},
		{
			id: "gates",
			header: () => <ColumnHeader label="gates" />,
			enableSorting: false,
			cell: ({ row }) => <EnvironmentGatesCell row={row.original} {...options} />,
		},
		{
			id: "autoHeal",
			header: () => <ColumnHeader label="autoHeal" />,
			enableSorting: false,
			cell: ({ row }) => <EnvironmentAutoHealCell row={row.original} {...options} />,
		},
	];
}
