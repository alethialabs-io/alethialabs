"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The clusters table's columns. A row LEADS WITH THE ENVIRONMENT: a project with three
// environments has three clusters, and titled by the project they were three rows with one name.

import type { ColumnDef } from "@tanstack/react-table";
import { ProviderIcon } from "@repo/ui/provider-icon";
import { StatusBadge } from "@repo/ui/status-badge";
import { Server } from "lucide-react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { cloudLabel, lastRunHref } from "@/components/clusters/cloud-label";
import { type Posture, clusterPosture } from "@/components/clusters/cluster-posture";
import { healthDetail, postureWordText } from "@/components/clusters/clusters-facets";
import { RelativeStamp } from "@/components/environments/env-ui";
import { clusterHref, projectHref } from "@/lib/routing";
import type { ClusterListItem } from "@/lib/rpc/procedures/clusters";

/** One table row: the cluster, its posture derived once, and the CLUSTER's id as the row's identity
 *  (`ClusterListItem.id` is its project's, which several rows share). */
export interface ClusterRow {
	id: string;
	cluster: ClusterListItem;
	posture: Posture;
}

/** The table rows for a page of clusters. */
export function clusterRows(clusters: readonly ClusterListItem[]): ClusterRow[] {
	return clusters.map((cluster) => ({
		id: cluster.project_cluster.id,
		cluster,
		posture: clusterPosture(cluster),
	}));
}

/**
 * The row's real control: a link named for its environment and project to the cluster's own page, so
 * the record is reachable by Tab, opens in a new tab like any link, and is named for assistive tech —
 * not only by a click on the row.
 */
function OpenClusterLink({ row, orgSlug }: { row: ClusterRow; orgSlug: string }) {
	const t = useTranslations("environments.clusters");
	const { cluster } = row;
	return (
		<Link
			href={clusterHref(orgSlug, row.id)}
			className="w-fit max-w-full truncate text-left font-mono text-ui-md font-medium text-text-primary hover:underline"
			aria-label={t("openIn", { environment: cluster.environment_stage, project: cluster.project_name })}
			// The row is clickable too; this click is the link's alone.
			onClick={(event) => event.stopPropagation()}
		>
			{cluster.environment_stage}
		</Link>
	);
}

/** A link inside a clickable row: the click is the link's, not the row's. */
const LINK = "underline underline-offset-2 hover:text-text-primary";

/** The number of columns the table has for a route — the skeleton draws the same count. */
/** A column's header, in the interface language. */
function ColumnHeader({ label }: { label: "environment" | "project" | "status" | "cloud" | "components" | "observed" }) {
	const t = useTranslations("environments.clusters.columns");
	return t(label);
}

/** The Status cell: the cluster's posture, and a failed last run linked to its job. */
function StatusCell({ row, orgSlug }: { row: ClusterRow; orgSlug: string }) {
	const t = useTranslations("environments");
	const { cluster, posture } = row;
	const lastRunFailed = posture.rollupTier === "failed" && posture.rollup !== posture.name;
	const rollup = postureWordText(t, posture.rollupWord);
	return (
		<div className="flex flex-col gap-0.5">
			<StatusBadge status={posture.tier} tier={posture.tier} label={postureWordText(t, posture.nameWord)} />
			{lastRunFailed &&
				(cluster.last_job_id ? (
					<Link
						href={lastRunHref(orgSlug, cluster.last_job_id)}
						className={`text-ui-xs text-text-secondary ${LINK}`}
						onClick={(event) => event.stopPropagation()}
					>
						{rollup}
					</Link>
				) : (
					<span className="text-ui-xs text-text-secondary">{rollup}</span>
				))}
		</div>
	);
}

/** The Cloud cell: the provider, the region and the Kubernetes version it runs. */
function CloudCell({ row }: { row: ClusterRow }) {
	const t = useTranslations("environments.clusters");
	const { cluster } = row;
	const provider = cluster.cloud_identities?.provider;
	return (
		<span className="flex items-center gap-2">
			{provider ? (
				<ProviderIcon provider={provider} size={16} decorative />
			) : (
				<Server className="size-4 text-text-tertiary" aria-hidden />
			)}
			<span className="flex flex-col">
				<span>
					{cloudLabel(cluster) ?? t("unknownCloud")}
					<span className="text-text-tertiary"> · {cluster.region}</span>
				</span>
				{/* The version the cloud reports the cluster runs (#10669); a version not read yet names the
				    designed one only as designed. */}
				{cluster.project_cluster.version.state === "read" ? (
					<span className="font-mono text-ui-2xs text-text-tertiary">
						{t("kubernetesRunning", { version: cluster.project_cluster.version.running })}
					</span>
				) : cluster.project_cluster.version.designed ? (
					<span className="font-mono text-ui-2xs text-text-tertiary">
						{t("kubernetesDesigned", { version: cluster.project_cluster.version.designed })}
					</span>
				) : null}
			</span>
		</span>
	);
}

/** The Components cell: how many of the cluster's components are healthy. */
function ComponentsCell({ row }: { row: ClusterRow }) {
	const t = useTranslations("environments");
	return <span className="font-mono text-ui-sm tabular-nums">{healthDetail(t, row.posture.health)}</span>;
}

/** The Last observed cell. */
function ObservedCell({ row }: { row: ClusterRow }) {
	const t = useTranslations("environments.clusters");
	const at = row.cluster.project_cluster.observation.observedAt;
	return at ? <RelativeStamp at={at} /> : <span className="text-text-tertiary">{t("never")}</span>;
}

export function clusterColumnCount(showProject: boolean): number {
	return showProject ? 6 : 5;
}

/**
 * The columns. `showProject` is false on a project's own Clusters page, whose rows are all one
 * project's. The environment cell links to the row's record, the cluster's own page.
 */
export function buildClusterColumns({
	showProject,
	orgSlug,
}: {
	showProject: boolean;
	orgSlug: string;
}): ColumnDef<ClusterRow>[] {
	const columns: ColumnDef<ClusterRow>[] = [
		{
			id: "environment",
			header: () => <ColumnHeader label="environment" />,
			accessorFn: (row) => row.cluster.environment_stage,
			cell: ({ row }) => {
				const { cluster } = row.original;
				return (
					<div className="flex min-w-0 flex-col">
						<OpenClusterLink row={row.original} orgSlug={orgSlug} />
						{cluster.project_cluster.cluster_name && (
							<span className="truncate font-mono text-ui-2xs text-text-tertiary">
								{cluster.project_cluster.cluster_name}
							</span>
						)}
					</div>
				);
			},
		},
	];

	if (showProject) {
		columns.push({
			id: "project",
			header: () => <ColumnHeader label="project" />,
			accessorFn: (row) => row.cluster.project_name,
			cell: ({ row }) => {
				const { cluster } = row.original;
				if (!cluster.project_slug) return <span>{cluster.project_name}</span>;
				return (
					<Link
						href={projectHref(orgSlug, cluster.project_slug)}
						className={LINK}
						onClick={(event) => event.stopPropagation()}
					>
						{cluster.project_name}
					</Link>
				);
			},
		});
	}

	columns.push(
		{
			id: "status",
			header: () => <ColumnHeader label="status" />,
			accessorFn: (row) => row.posture.name,
			cell: ({ row }) => <StatusCell row={row.original} orgSlug={orgSlug} />,
		},
		{
			id: "cloud",
			header: () => <ColumnHeader label="cloud" />,
			accessorFn: (row) => `${cloudLabel(row.cluster) ?? ""} ${row.cluster.region}`,
			cell: ({ row }) => <CloudCell row={row.original} />,
		},
		{
			id: "components",
			header: () => <ColumnHeader label="components" />,
			enableSorting: false,
			cell: ({ row }) => <ComponentsCell row={row.original} />,
		},
		{
			id: "observed",
			header: () => <ColumnHeader label="observed" />,
			enableSorting: false,
			cell: ({ row }) => <ObservedCell row={row.original} />,
		},
	);
	return columns;
}
