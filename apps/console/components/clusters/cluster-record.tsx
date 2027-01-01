"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// One cluster's record, as its own page (`/{org}/~/clusters/<id>`, clusters design 2026-12-29: "a
// cluster's record is its own page"; side sheets are out). It replaces the drawer a row of the
// clusters table used to open, and keeps what the drawer said, laid out as the design draws it:
//
//   · the toolbar states the status ONCE — one badge, the cloud · region · Kubernetes line, and the
//     sentence saying when the control plane was last observed and by what — with the three ways on
//     (the project, its environment on the board, the last run);
//   · the main column: the ways out of a cluster found deleted, the components each with their own
//     status, cluster access and ArgoCD;
//   · a Details column that says what the cluster IS: its name, node pool, nodes, disk, cloud account,
//     region, Kubernetes, drift, monthly estimate, last deploy and classification. Kubernetes is the
//     version the cloud reports it RUNS (#10669, components/clusters/cluster-version.tsx); the
//     designed version appears only labelled as designed.
//
// NO COMMAND TEXT. The kubeconfig command and the cloud-CLI alternative stay in the read (the CLI and
// the MCP use them) and are not printed here: access is the endpoint, the read-only download and a
// docs link for a terminal or an agent. The ArgoCD admin-password command is gone too — it handed a
// shared admin secret's recipe to anyone who can read the cluster; the docs say how to sign in.

import { ClassificationControl } from "@/components/classification/classification-control";
import { cloudLabel, lastRunHref } from "@/components/clusters/cloud-label";
import {
	type Observed,
	type Posture,
	clusterPosture,
	controlPlaneBadge,
	controlPlaneWord,
	humanize,
	inFlightWord,
	offersMissingActions,
	runInFlight,
} from "@/components/clusters/cluster-posture";
import { postureWordText } from "@/components/clusters/clusters-facets";
import { KubeconfigDownload } from "@/components/clusters/kubeconfig-download/kubeconfig-download";
import { MissingClusterActions } from "@/components/clusters/missing-cluster-actions";
import { ClusterSupportNotice, ClusterVersionFact, SentenceTime, runningVersion } from "@/components/clusters/cluster-version";
import { RelativeStamp } from "@/components/environments/env-ui";
import { type ControlPlaneNodesField, controlPlaneNodesSentence } from "@/lib/clusters/control-plane-nodes";
import { envHref, projectHref } from "@/lib/routing";
import type { ClusterListItem } from "@/lib/rpc/procedures/clusters";
import { orpc } from "@/lib/rpc/client";
import { readRefusalOf, retryUnlessRefused } from "@/lib/rpc/refusal";
import { RegionRefusal } from "@/components/errors/region-refusal";
import { formatMonthlyRate } from "@repo/format";
import { Button } from "@repo/ui/button";
import { COPY_FAILED_MESSAGE } from "@repo/ui/copy-button";
import { copyText } from "@repo/ui/copy-text";
import { PageToolbar, PageToolbarSkeleton } from "@repo/ui/page-toolbar";
import { RegionError } from "@repo/ui/region-error";
import { SectionHeading } from "@repo/ui/section-heading";
import { Skeleton } from "@repo/ui/skeleton";
import { StatusBadge, type StatusTier } from "@repo/ui/status-badge";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@repo/ui/table";
import { useQuery } from "@tanstack/react-query";
import { ArrowUpRight, Boxes, Check, Copy, Database, ExternalLink, Globe, HardDrive, X } from "lucide-react";
import Link from "next/link";
import { notFound } from "next/navigation";
import { type ReactNode, useState } from "react";
import { useTranslations } from "next-intl";

/** The managed-Kubernetes product name per cloud — labels the control-plane row. */
const K8S_KIND: Record<string, string> = {
	aws: "EKS",
	gcp: "GKE",
	azure: "AKS",
	alibaba: "ACK",
	hetzner: "k8s",
};

/** The docs a terminal or an agent follows for a kubeconfig, and for signing in to ArgoCD. */
const KUBECONFIG_DOCS = "/docs/guides/get-a-kubeconfig";
const ARGOCD_DOCS = "/docs/concepts/gitops-argocd#how-it-works";

/** The page's two columns: the record, and its Details beside it from xl (stacked below that). */
const LAYOUT = "grid grid-cols-1 items-start gap-8 xl:grid-cols-[minmax(0,1fr)_320px]";

/** A code value's box: the API endpoint, beside its copy button. */
const CODE =
	"min-w-0 flex-1 truncate rounded-sm border bg-surface-sunken px-2 py-1 font-mono text-ui-xs text-text-secondary";

/**
 * The cluster's one-line identity: cloud, region, and the Kubernetes version it RUNS — read back from
 * the cloud (#10669). A version not read yet is left out here rather than replaced by the designed
 * one; the Details column says it was not read.
 */
export function clusterMeta(cluster: ClusterListItem): string {
	const k8s = runningVersion(cluster.project_cluster.version);
	return [cloudLabel(cluster), cluster.region, k8s ? `Kubernetes ${k8s}` : null].filter(Boolean).join(" · ");
}

/**
 * Copy-to-clipboard button for an endpoint. It confirms only a copy that happened, and says so when
 * it did not (the value beside it stays selectable).
 */
function CopyButton({ value, label }: { value: string; label: string }) {
	const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
	return (
		<Button
			variant="ghost"
			size="icon"
			className="h-6 w-6 shrink-0 text-text-tertiary"
			aria-label={state === "failed" ? COPY_FAILED_MESSAGE : label}
			title={state === "failed" ? COPY_FAILED_MESSAGE : undefined}
			onClick={async () => {
				const next = (await copyText(value)) ? "copied" : "failed";
				setState(next);
				setTimeout(() => setState("idle"), next === "copied" ? 2000 : 4000);
			}}
		>
			{state === "copied" ? (
				<Check className="h-3 w-3 text-text-primary" />
			) : state === "failed" ? (
				<X className="h-3 w-3 text-destructive" />
			) : (
				<Copy className="h-3 w-3" />
			)}
		</Button>
	);
}

/**
 * When the cluster's status was last observed, and by what — so a status nothing has looked at for
 * months reads as months old (#6736). A run in flight says how long it has been in flight; a drift
 * scan that reports the control plane deleted names what it found gone. What a probe was told when
 * it could not reach the control plane is the cloud's own text, so it sits behind "Details" and the
 * sentence above it is the console's.
 */
function ObservationLine({ observed, envStatus }: { observed: Observed; envStatus: string }) {
	const { observation } = observed;
	const tAll = useTranslations("environments");
	const t = useTranslations("environments.clusters.detail");
	/**
	 * A rich-text slot that renders `at` as a relative time. Inside a sentence, so it is as wide as its
	 * text: RelativeStamp's fixed slot left a blank gap before the comma that follows it.
	 */
	const stamp = (at: string) =>
		function When() {
			return <SentenceTime at={at} />;
		};
	return (
		<div data-slot="cluster-observed" className="flex flex-col gap-1 text-ui-sm text-text-tertiary">
			{runInFlight(envStatus) && (
				<p>
					{t.rich("inFlightSince", {
						state: postureWordText(tAll, inFlightWord(envStatus)),
						when: stamp(observed.statusSince),
					})}
				</p>
			)}
			{observation.kind === "missing" &&
				(observation.source === "drift" ? (
					<p className="text-text-secondary">
						{t.rich("driftDeleted", { when: stamp(observation.observedAt) })}{" "}
						<span className="font-mono">{observation.deleted.join(", ")}</span>
					</p>
				) : (
					<p className="text-text-secondary">{t.rich("probeDeleted", { when: stamp(observation.observedAt) })}</p>
				))}
			{observation.kind === "unreachable" && (
				<div className="text-text-secondary">
					<p>{t.rich("unreachable", { when: stamp(observation.observedAt) })}</p>
					{observation.message && (
						<details className="mt-1">
							<summary className="cursor-pointer text-text-tertiary">{t("details")}</summary>
							<p className="mt-1 break-words font-mono text-ui-2xs">{observation.message}</p>
						</details>
					)}
				</div>
			)}
			{observation.kind === "reported" &&
				(observation.observedAt ? (
					<p>
						{t.rich(observation.source === "probe" ? "observedByProbe" : "observedByDeploy", {
							when: stamp(observation.observedAt),
						})}
					</p>
				) : (
					<p>{t("neverObserved")}</p>
				))}
		</div>
	);
}

/**
 * How many of the cluster's own control-plane nodes the latest probe found healthy — "2 of 3
 * control-plane nodes healthy" (#10725). Only a cluster that runs its own control plane (Hetzner)
 * has the line; a count below the total reads in the secondary ink, like an unreachable probe.
 */
function ControlPlaneNodesLine({ field }: { field: ControlPlaneNodesField }) {
	const t = useTranslations("environments.clusters.detail");
	const sentence = controlPlaneNodesSentence(field);
	if (!sentence) return null;
	return (
		<p
			data-slot="cluster-control-plane-nodes"
			className={sentence.tone === "all" ? "text-ui-sm text-text-tertiary" : "text-ui-sm text-text-secondary"}
		>
			{t("controlPlaneNodes", { healthy: sentence.healthy, count: sentence.count })}
		</p>
	);
}

/** Where a cluster's record leads: its project, its environment on the board, and its last run. */
function ClusterLinks({ cluster, orgSlug }: { cluster: ClusterListItem; orgSlug: string }) {
	const slug = cluster.project_slug;
	const t = useTranslations("environments.clusters.detail");
	return (
		<>
			{slug && (
				<Button variant="outline" size="sm" nativeButton={false} render={<Link href={projectHref(orgSlug, slug)} />}>
					{t("openProject")}
				</Button>
			)}
			{slug && cluster.environment_id && (
				<Button
					variant="outline"
					size="sm"
					nativeButton={false}
					render={<Link href={envHref(orgSlug, slug, cluster.environment_id)} />}
				>
					{t("openArchitecture")}
				</Button>
			)}
			{cluster.last_job_id && (
				<Button variant="outline" size="sm" nativeButton={false} render={<Link href={lastRunHref(orgSlug, cluster.last_job_id)} />}>
					{t("viewLastRun")}
				</Button>
			)}
		</>
	);
}

/** One component row of the Components table, with its OWN derived status. */
function ComponentRow({
	icon: Icon,
	name,
	engine,
	endpoint,
	status,
	label,
	tier,
}: {
	icon: typeof Database;
	name: string;
	engine?: string | null;
	endpoint?: string | null;
	status: string;
	/** Overrides the badge label (e.g. DNS "Enabled" instead of the raw status). */
	label?: string;
	/** Overrides the tier the status resolves to (the control plane's is derived, not looked up). */
	tier?: StatusTier;
}) {
	const t = useTranslations("environments.clusters.detail");
	return (
		<TableRow data-slot="cluster-component">
			<TableCell>
				<span className="flex items-center gap-2">
					<Icon className="h-3.5 w-3.5 shrink-0 text-text-tertiary" aria-hidden />
					<span className="text-ui-sm text-text-primary">{name}</span>
				</span>
			</TableCell>
			<TableCell className="font-mono text-ui-xs text-text-tertiary">{engine ?? "—"}</TableCell>
			<TableCell>
				{endpoint ? (
					<span className="flex min-w-0 items-center gap-1">
						<code className="truncate font-mono text-ui-xs text-text-secondary">{endpoint}</code>
						<CopyButton value={endpoint} label={t("copyEndpoint", { name })} />
					</span>
				) : (
					<span className="text-text-tertiary">—</span>
				)}
			</TableCell>
			<TableCell>
				<StatusBadge status={status} tier={tier} label={label ?? humanize(status)} />
			</TableCell>
		</TableRow>
	);
}

/** The Components section: the control plane, then each data service and the DNS zone. */
function Components({ cluster: data }: { cluster: ClusterListItem }) {
	const tAll = useTranslations("environments");
	const t = useTranslations("environments.clusters.detail");
	const tr = useTranslations("environments.clusters.record");
	const provider = data.cloud_identities?.provider ?? null;
	const cluster = data.project_cluster;
	const dns = data.project_dns;
	const controlPlane = controlPlaneBadge(cluster.status, cluster.observation);
	return (
		<section className="flex flex-col gap-3" data-slot="cluster-components">
			<SectionHeading title={t("components")} />
			<Table className="table-fixed">
				<TableHeader>
					<TableRow>
						<TableHead className="w-[34%]">{tr("columns.component")}</TableHead>
						<TableHead className="w-[20%]">{tr("columns.engine")}</TableHead>
						<TableHead>{tr("columns.endpoint")}</TableHead>
						<TableHead className="w-[132px]">{tr("columns.status")}</TableHead>
					</TableRow>
				</TableHeader>
				<TableBody>
					<ComponentRow
						icon={Boxes}
						name={t("controlPlane")}
						engine={provider ? (K8S_KIND[provider] ?? "k8s") : "k8s"}
						status={controlPlane.tier}
						tier={controlPlane.tier}
						label={postureWordText(tAll, controlPlaneWord(controlPlane.label))}
					/>
					{data.project_databases.map((db) => (
						<ComponentRow key={db.name} icon={Database} name={db.name} engine={db.engine} endpoint={db.endpoint} status={db.status} />
					))}
					{data.project_caches.map((cache) => (
						<ComponentRow
							key={cache.name}
							icon={HardDrive}
							name={cache.name}
							engine={cache.engine}
							endpoint={cache.endpoint}
							status={cache.status}
						/>
					))}
					{dns?.domain_name && (
						<ComponentRow
							icon={Globe}
							name={dns.domain_name}
							engine="dns"
							status={dns.enabled ? "active" : "disabled"}
							label={dns.enabled ? t("enabled") : t("disabled")}
						/>
					)}
				</TableBody>
			</Table>
		</section>
	);
}

/** A docs link in the record: an inline link button with the arrow that says it leaves the page. */
function DocsLink({ href, children }: { href: string; children: ReactNode }) {
	return (
		<Button variant="link" size="sm" nativeButton={false} render={<a href={href} target="_blank" rel="noopener noreferrer" />}>
			{children}
			<ArrowUpRight className="h-3.5 w-3.5" aria-hidden />
		</Button>
	);
}

/** Cluster access: the API endpoint, the read-only kubeconfig download, and the docs for a terminal. */
function Access({ cluster: data }: { cluster: ClusterListItem }) {
	const t = useTranslations("environments.clusters.detail");
	const tr = useTranslations("environments.clusters.record");
	const cluster = data.project_cluster;
	if (!cluster.cluster_endpoint) return null;
	return (
		<section className="flex flex-col gap-3" data-slot="cluster-access">
			<SectionHeading title={t("access")} description={tr("accessDescription")} />
			<div className="flex max-w-[640px] flex-col gap-3">
				<div className="flex flex-col gap-1">
					<span className="text-ui-sm text-text-secondary">{tr("apiEndpoint")}</span>
					<div className="flex items-center gap-2">
						<code title={cluster.cluster_endpoint} className={CODE}>
							{cluster.cluster_endpoint}
						</code>
						<CopyButton value={cluster.cluster_endpoint} label={t("copyClusterEndpoint")} />
					</div>
				</div>
				<div className="flex flex-wrap items-center gap-3">
					{/* Stage 2 (#5285): a short-lived read-only kubeconfig minted by the runner and
					    opened in this browser. Renders nothing without cluster:access_readonly. */}
					<KubeconfigDownload
						clusterId={cluster.id}
						projectName={data.project_name}
						resourceName={data.project_resource_name}
						environment={data.environment_stage}
						allowed={data.can_download_kubeconfig}
					/>
					<DocsLink href={KUBECONFIG_DOCS}>{tr("kubeconfigDocs")}</DocsLink>
				</div>
				{data.kubeconfig_download_note && <p className="text-ui-xs text-text-tertiary">{data.kubeconfig_download_note}</p>}
				{!cluster.kubeconfig.command && cluster.kubeconfig.note && (
					<p className="text-ui-xs text-text-tertiary">{cluster.kubeconfig.note}</p>
				)}
			</div>
		</section>
	);
}

/** ArgoCD: open it, and how to sign in. No admin-password command. */
function Argo({ cluster: data }: { cluster: ClusterListItem }) {
	const tr = useTranslations("environments.clusters.record");
	const url = data.project_cluster.argocd_url;
	if (!url) return null;
	return (
		<section className="flex flex-col gap-3" data-slot="cluster-argocd">
			<SectionHeading title="ArgoCD" />
			<div className="flex flex-wrap items-center gap-3">
				<Button variant="outline" size="sm" nativeButton={false} render={<a href={url} target="_blank" rel="noopener noreferrer" />}>
					<ExternalLink className="h-3.5 w-3.5" aria-hidden />
					{tr("openArgo")}
				</Button>
				<span className="font-mono text-ui-xs text-text-tertiary">{url.replace(/^https?:\/\//, "")}</span>
				<DocsLink href={ARGOCD_DOCS}>{tr("argoDocs")}</DocsLink>
			</div>
		</section>
	);
}

/** One fact of the Details list: its label, its value, and an optional line under the value. */
function Fact({ label, children, sub }: { label: string; children: ReactNode; sub?: ReactNode }) {
	return (
		<>
			<dt className="text-text-tertiary">{label}</dt>
			<dd className="min-w-0 break-words text-text-primary">
				{children}
				{sub ? <span className="block text-ui-xs text-text-tertiary">{sub}</span> : null}
			</dd>
		</>
	);
}

/** The Details column: what the cluster is. A fact nothing recorded says so, never a guess. */
function Details({ cluster: data }: { cluster: ClusterListItem }) {
	const tr = useTranslations("environments.clusters.record");
	const t = useTranslations("environments.clusters");
	const { facts } = data;
	const cluster = data.project_cluster;
	const none = <span className="text-text-tertiary">{tr("notRecorded")}</span>;
	const pool =
		facts.instance_types.length > 0
			? facts.instance_types.join(", ")
			: facts.node_size
				? tr("nodeSizeValue", { vcpu: facts.node_size.vcpu, memory: facts.node_size.memory_gb })
				: null;
	const { desired, min, max } = facts.nodes;
	const missing = cluster.observation.kind === "missing";
	return (
		<aside aria-label={tr("detailsTitle")} className="flex flex-col gap-3 rounded-lg border p-4" data-slot="cluster-details">
			<SectionHeading level={3} title={tr("detailsTitle")} />
			<dl className="grid grid-cols-1 gap-x-4 gap-y-2.5 text-ui-sm sm:grid-cols-[128px_minmax(0,1fr)]">
				<Fact label={tr("facts.cluster")}>{cluster.cluster_name ? <span className="font-mono">{cluster.cluster_name}</span> : none}</Fact>
				<Fact label={tr("facts.nodePool")}>{pool ? <span className="font-mono">{pool}</span> : none}</Fact>
				<Fact label={tr("facts.nodes")}>
					{desired !== null && min !== null && max !== null ? tr("nodesValue", { desired, min, max }) : none}
				</Fact>
				<Fact label={tr("facts.nodeDisk")}>
					{facts.node_disk_size_gb !== null ? tr("nodeDiskValue", { gb: facts.node_disk_size_gb }) : tr("nodeDiskDefault")}
				</Fact>
				<Fact
					label={tr("facts.cloudAccount")}
					sub={facts.account?.account_id ? <span className="font-mono">{facts.account.account_id}</span> : undefined}
				>
					{facts.account ? facts.account.name : (cloudLabel(data) ?? t("unknownCloud"))}
				</Fact>
				<Fact label={tr("facts.region")}>
					<span className="font-mono">{data.region}</span>
				</Fact>
				<Fact label={tr("facts.kubernetes")}>
					<ClusterVersionFact view={cluster.version} />
				</Fact>
				<Fact
					label={tr("facts.drift")}
					sub={
						facts.drift && !missing && facts.drift.drifted > 0
							? tr.rich("checkedAt", { when: () => <SentenceTime at={facts.drift?.checked_at ?? ""} /> })
							: undefined
					}
				>
					{missing ? (
						tr("driftMissing")
					) : facts.drift === null ? (
						<span className="text-text-tertiary">{tr("notChecked")}</span>
					) : facts.drift.drifted > 0 ? (
						tr("drifted", { count: facts.drift.drifted })
					) : (
						tr.rich("inSync", { when: () => <SentenceTime at={facts.drift?.checked_at ?? ""} /> })
					)}
				</Fact>
				<Fact label={tr("facts.monthlyEstimate")}>
					{facts.monthly_estimate !== null ? <span className="font-mono">{formatMonthlyRate(facts.monthly_estimate)}</span> : none}
				</Fact>
				<Fact label={tr("facts.lastDeploy")}>
					{facts.last_deployed_at ? <RelativeStamp at={facts.last_deployed_at} /> : <span className="text-text-tertiary">{tr("neverDeployed")}</span>}
				</Fact>
			</dl>
			<div className="flex items-center gap-2 border-t pt-3 text-ui-sm">
				<span className="w-[128px] shrink-0 text-text-tertiary">{tr("facts.classification")}</span>
				<ClassificationControl
					kind="project_cluster"
					id={cluster.id}
					canEdit
					initialAssignments={data.classification}
					label={tr("classificationLabel", { environment: data.environment_stage, project: data.project_name })}
					compact
				/>
			</div>
		</aside>
	);
}

/**
 * The record of one cluster, given the read. Presentational: the page ({@link ClusterRecord}) reads
 * the cluster, and tests render this with a fixture.
 */
export function ClusterRecordView({
	cluster,
	posture,
	orgSlug,
}: {
	cluster: ClusterListItem;
	/** The cluster's posture, derived once (`clusterPosture`). */
	posture: Posture;
	orgSlug: string;
}) {
	const tAll = useTranslations("environments");
	const t = useTranslations("environments.clusters.detail");
	const observed: Observed = { observation: cluster.project_cluster.observation, statusSince: cluster.status_since };
	return (
		<div className="flex flex-col gap-6" data-slot="cluster-record">
			<div className="flex flex-col gap-1">
				<PageToolbar
					description={
						<span className="flex flex-wrap items-center gap-3">
							<StatusBadge status={posture.tier} tier={posture.tier} label={postureWordText(tAll, posture.nameWord)} />
							<span>{clusterMeta(cluster)}</span>
						</span>
					}
					actions={<ClusterLinks cluster={cluster} orgSlug={orgSlug} />}
				/>
				<ObservationLine observed={observed} envStatus={cluster.status} />
				<ControlPlaneNodesLine field={cluster.project_cluster.control_plane_nodes} />
			</div>
			{/* Support for the running version ends within 60 days, or has ended (#10669). */}
			<ClusterSupportNotice view={cluster.project_cluster.version} />
			<div className={LAYOUT}>
				<div className="flex min-w-0 flex-col gap-8">
					{/* A cluster found deleted outside Alethia: nothing changes by itself — these are the ways
					    out, each a click (#6736). */}
					{offersMissingActions(cluster) && cluster.environment_id && (
						<section className="flex flex-col gap-2">
							<SectionHeading level={3} title={t("resolveMissing")} />
							<MissingClusterActions
								orgSlug={orgSlug}
								projectSlug={cluster.project_slug}
								projectId={cluster.id}
								environmentId={cluster.environment_id}
								environmentName={cluster.environment_stage}
							/>
						</section>
					)}
					<Components cluster={cluster} />
					<Access cluster={cluster} />
					<Argo cluster={cluster} />
				</div>
				<Details cluster={cluster} />
			</div>
		</div>
	);
}

/** The page's placeholder while the cluster is read: the toolbar, the two columns, in their own boxes. */
export function ClusterRecordSkeleton() {
	return (
		<div className="flex flex-col gap-6" aria-busy data-slot="cluster-record-skeleton">
			<div className="flex flex-col gap-1">
				<PageToolbarSkeleton actions={3} />
				<Skeleton className="h-4 w-[340px] max-w-full" />
			</div>
			<div className={LAYOUT}>
				<div className="flex min-w-0 flex-col gap-8">
					<div className="flex flex-col gap-3">
						<Skeleton className="h-5 w-[120px]" />
						<Skeleton className="h-[180px] w-full" />
					</div>
					<div className="flex flex-col gap-3">
						<Skeleton className="h-5 w-[120px]" />
						<Skeleton className="h-7 w-full max-w-[640px]" />
						<Skeleton className="h-8 w-[232px]" />
					</div>
				</div>
				<Skeleton className="h-[420px] w-full rounded-lg" />
			</div>
		</div>
	);
}

/**
 * `/{org}/~/clusters/<id>`: reads the cluster by id (`clusters.detail`, prefetched by the route) and
 * renders its record. A cluster the viewer cannot see, or that no longer exists, reads null and is the
 * route's 404 — the same answer for both, so an id reveals nothing. A failed read says so and retries.
 */
export function ClusterRecord({ clusterId, orgSlug }: { clusterId: string; orgSlug: string }) {
	const t = useTranslations("environments.clusters.record");
	const query = useQuery(orpc.clusters.detail.queryOptions({ input: { clusterId }, retry: retryUnlessRefused }));
	if (query.data === undefined) {
		const refusal = query.isError ? readRefusalOf(query.error) : null;
		// An expected refusal, not a failure: retrying will not change it, so there is no button.
		if (refusal) return <RegionRefusal refusal={refusal} subject={t("refusalSubject")} />;
		if (query.isError) {
			return (
				<RegionError
					title={t("failedTitle")}
					description={t("failedDescription")}
					onRetry={() => void query.refetch()}
				/>
			);
		}
		return <ClusterRecordSkeleton />;
	}
	if (query.data === null) notFound();
	return <ClusterRecordView cluster={query.data} posture={clusterPosture(query.data)} orgSlug={orgSlug} />;
}
