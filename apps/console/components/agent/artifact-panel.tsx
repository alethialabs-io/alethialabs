"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { useTranslations } from "next-intl";
import { X } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { getRegionPrices } from "@/app/server/actions/pricing";
import { getGitopsDeployStatus } from "@/app/server/actions/gitops-status";
import { rpcClient } from "@/lib/rpc/client";
import { getProject } from "@/app/server/actions/projects";
import { DeployPane } from "@/components/agent/deploy-pane";
import { BuildPane } from "@/components/agent/build-pane";
import { PANEL_EMPTY } from "@/components/agent/panel-empty";
import type {
	BuildJobState,
	BuildServiceInput,
} from "@/lib/agent/build-status";
import type {
	ProvisionJobStatus,
	ProvisionJobType,
} from "@/lib/db/schema/enums";
import type { GitopsDeployStatus } from "@/lib/gitops/deploy-status";
import { formatMonthlyRate } from "@repo/format";
import { Badge } from "@repo/ui/badge";
import { CountFigure } from "@repo/ui/count-pill";
import { EmptyState } from "@repo/ui/empty";
import { ScrollArea } from "@repo/ui/scroll-area";
import { StatusBadge, type StatusTier } from "@repo/ui/status-badge";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@repo/ui/tabs";
import type { CostEstimate } from "@/lib/cost/compute-cost-items";
import { estimateProjectCost } from "@/lib/cost/project-cost";
import { type CostSummary, parseCostBreakdown } from "@/lib/plan/parse-cost";
import { type PlanSummary, parsePlanJSON } from "@/lib/plan/parse-plan";
import { useArtifactStore } from "@/lib/stores/use-artifact-store";
import { useJobLogStream } from "@/hooks/use-job-log-stream";
import type { CompatReport } from "@/types/compat.types";
import type {
	SignedReceipt,
	VerifyReport,
	VerifyStatus,
} from "@/types/jsonb.types";
import { cn } from "@repo/ui/utils";

type ProjectDetail = Awaited<ReturnType<typeof getProject>>;

interface PlanState {
	status: ProvisionJobStatus;
	jobType: ProvisionJobType;
	error: string | null;
	planSummary: PlanSummary | null;
	costSummary: CostSummary | null;
	verifyReport: VerifyReport | null;
	/** PLAN/DEPLOY jobs: execution_metadata.compat_result (version-compatibility gate). */
	compatReport: CompatReport | null;
	receipt: SignedReceipt | null;
	/** BUILD jobs only: execution_metadata.build_result (service → pushed digest). */
	buildResult: Record<string, string> | null;
}

/**
 * The agent's generative-UI split pane — Config / Plan / Deploy / Cost / Logs for the
 * active project/job (from `useArtifactStore`). All tabs read existing server
 * actions + pure parsers; Logs streams over the shared `useJobLogStream` SSE.
 * Grayscale/squared; fills the resizable split column the Elench modal gives it,
 * and self-hides (returns null) when no artifact is open.
 */
export function ArtifactPanel() {
	const artifact = useArtifactStore((s) => s.artifact);
	const tab = useArtifactStore((s) => s.tab);
	const setTab = useArtifactStore((s) => s.setTab);
	const close = useArtifactStore((s) => s.close);
	const t = useTranslations("agent.panel");

	const projectId = artifact?.projectId;
	const jobId = artifact?.jobId;

	const [project, setProject] = useState<ProjectDetail | null>(null);
	const [cost, setCost] = useState<CostEstimate | null>(null);
	const [plan, setPlan] = useState<PlanState | null>(null);
	const [deploy, setDeploy] = useState<GitopsDeployStatus | null>(null);
	const { logs } = useJobLogStream(jobId ?? null);

	// Load the project + compute its cost.
	useEffect(() => {
		let cancelled = false;
		(async () => {
			if (!projectId) {
				if (!cancelled) {
					setProject(null);
					setCost(null);
				}
				return;
			}
			const detail = await getProject(projectId);
			if (cancelled) return;
			setProject(detail);
			const region = detail.project.region;
			// The price table is AWS's; the other clouds are priced from the catalog.
			const prices = region && detail.cloudProvider === "aws" ? await getRegionPrices(region) : null;
			if (cancelled) return;
			// The cluster is priced on its OWN cloud, the rest on the project's (#5361).
			setCost(estimateProjectCost(detail, prices));
		})();
		return () => {
			cancelled = true;
		};
	}, [projectId]);

	// Load the environment's GitOps deploy status (#574) — same useEffect+server-action
	// pattern as the other panes; refetched whenever the artifact's project changes.
	useEffect(() => {
		let cancelled = false;
		(async () => {
			if (!projectId) {
				if (!cancelled) setDeploy(null);
				return;
			}
			const status = await getGitopsDeployStatus(projectId).catch(() => null);
			if (!cancelled) setDeploy(status);
		})();
		return () => {
			cancelled = true;
		};
	}, [projectId]);

	// Load the job's plan result.
	useEffect(() => {
		let cancelled = false;
		(async () => {
			if (!jobId) {
				if (!cancelled) setPlan(null);
				return;
			}
			const r = await rpcClient.jobs.planResult({ id: jobId });
			if (cancelled) return;
			const meta = r.execution_metadata;
			setPlan({
				status: r.status,
				jobType: r.job_type,
				error: r.error_message,
				planSummary: meta?.plan_result ? parsePlanJSON(meta.plan_result) : null,
				costSummary: meta?.cost_breakdown
					? parseCostBreakdown(meta.cost_breakdown)
					: null,
				verifyReport: meta?.verify_result ?? null,
				compatReport: meta?.compat_result ?? null,
				receipt: meta?.verify_receipt ?? null,
				buildResult: meta?.build_result ?? null,
			});
		})();
		return () => {
			cancelled = true;
		};
	}, [jobId]);

	if (!artifact) return null;

	// Config/Cost need a project; Plan/Logs need a job. The tabs are shown only for
	// what the artifact actually carries.
	const hasProject = !!projectId;
	const hasJob = !!jobId;

	// Build (#592): shown when the project has a repo-sourced service (image-sourced ones don't build).
	// The BUILD job's live state feeds the phases; without a BUILD job open, the pane reads the
	// persisted resolved_image instead.
	const services: BuildServiceInput[] = project?.components.services ?? [];
	const hasBuild = services.some((s) => s.source.kind === "repo");
	const buildJob: BuildJobState | null =
		plan?.jobType === "BUILD"
			? { status: plan.status, buildResult: plan.buildResult ?? {} }
			: null;

	const title =
		project?.project.project_name ??
		(jobId ? t("job", { id: jobId.slice(0, 8) }) : t("artifact"));

	return (
		<aside className="flex h-full w-full flex-col bg-card">
			<header className="flex h-[52px] flex-none items-center justify-between gap-2 border-b border-border px-4">
				<span className="truncate text-sm font-medium">{title}</span>
				<button
					type="button"
					onClick={close}
					aria-label={t("close")}
					className="flex h-7 w-7 flex-none items-center justify-center text-muted-foreground transition-colors hover:text-foreground"
				>
					<X className="h-4 w-4" />
				</button>
			</header>

			<Tabs
				value={tab}
				onValueChange={(v) => {
					if (
						v === "config" ||
						v === "plan" ||
						v === "build" ||
						v === "deploy" ||
						v === "cost" ||
						v === "logs"
					)
						setTab(v);
				}}
				className="flex min-h-0 flex-1 flex-col gap-0"
			>
				<TabsList className="h-auto justify-start rounded-none border-b border-border bg-transparent px-2 py-1.5">
					{hasProject && (
						<TabsTrigger value="config" className="rounded-none text-xs">
							{t("tab.config")}
						</TabsTrigger>
					)}
					{hasJob && (
						<TabsTrigger value="plan" className="rounded-none text-xs">
							{t("tab.plan")}
						</TabsTrigger>
					)}
					{hasBuild && (
						<TabsTrigger value="build" className="rounded-none text-xs">
							{t("tab.build")}
						</TabsTrigger>
					)}
					{hasProject && (
						<TabsTrigger value="deploy" className="rounded-none text-xs">
							{t("tab.deploy")}
						</TabsTrigger>
					)}
					{hasProject && (
						<TabsTrigger value="cost" className="rounded-none text-xs">
							{t("tab.cost")}
						</TabsTrigger>
					)}
					{hasJob && (
						<TabsTrigger value="logs" className="rounded-none text-xs">
							{t("tab.logs")}
						</TabsTrigger>
					)}
				</TabsList>

				<div className="min-h-0 flex-1">
					<TabsContent value="config" className="m-0 h-full">
						<ScrollArea className="h-full">
							<div className="p-4">
								<ConfigPane project={project} />
							</div>
						</ScrollArea>
					</TabsContent>
					<TabsContent value="plan" className="m-0 h-full">
						<ScrollArea className="h-full">
							<div className="p-4">
								<PlanPane plan={plan} jobId={jobId} />
							</div>
						</ScrollArea>
					</TabsContent>
					<TabsContent value="build" className="m-0 h-full">
						<ScrollArea className="h-full">
							<div className="p-4">
								<BuildPane services={services} build={buildJob} />
							</div>
						</ScrollArea>
					</TabsContent>
					<TabsContent value="deploy" className="m-0 h-full">
						<ScrollArea className="h-full">
							<div className="p-4">
								{!projectId ? (
									<EmptyState title={t("openProjectGitops")} className={PANEL_EMPTY} />
								) : (
									<DeployPane status={deploy} />
								)}
							</div>
						</ScrollArea>
					</TabsContent>
					<TabsContent value="cost" className="m-0 h-full">
						<ScrollArea className="h-full">
							<div className="p-4">
								<CostPane cost={cost} />
							</div>
						</ScrollArea>
					</TabsContent>
					<TabsContent value="logs" className="m-0 h-full">
						<ScrollArea className="h-full">
							<div className="p-4">
								{!jobId ? (
									<EmptyState title={t("openJobLogs")} className={PANEL_EMPTY} />
								) : logs.length === 0 ? (
									<EmptyState title={t("waitingLogs")} className={PANEL_EMPTY} />
								) : (
									<div className="space-y-0.5 font-mono text-ui-xs leading-relaxed">
										{logs.map((l) => (
											<div
												key={l.id}
												className={cn(
													"whitespace-pre-wrap",
													l.stream_type === "STDERR"
														? "text-foreground"
														: "text-muted-foreground",
												)}
											>
												{l.log_chunk}
											</div>
										))}
									</div>
								)}
							</div>
						</ScrollArea>
					</TabsContent>
				</div>
			</Tabs>
		</aside>
	);
}

function Section({ title, children }: { title: string; children: ReactNode }) {
	return (
		<div>
			<div className="vx-eyebrow pb-1 text-ui-3xs">{title}</div>
			<div className="border border-border px-3">{children}</div>
		</div>
	);
}

function Row({ k, v }: { k: string; v: ReactNode }) {
	return (
		<div className="flex items-center justify-between gap-3 border-b border-border py-2 font-mono text-ui-xs last:border-0">
			<span className="text-muted-foreground">{k}</span>
			<span className="truncate text-right text-foreground">{v || "—"}</span>
		</div>
	);
}

function ListSection({
	title,
	items,
}: {
	title: string;
	items: Array<{ name: string; detail?: string }>;
}) {
	if (items.length === 0) return null;
	return (
		<Section title={title}>
			{items.map((i) => (
				<Row key={i.name} k={i.name} v={i.detail ?? ""} />
			))}
		</Section>
	);
}

function ConfigPane({ project }: { project: ProjectDetail | null }) {
	const t = useTranslations("agent.panel");
	if (!project) return <EmptyState title={t("loading")} className={PANEL_EMPTY} />;
	const { components, cloudProvider } = project;
	const c = components.cluster;
	const n = components.network;
	const dns = components.dns;
	return (
		<div className="space-y-4">
			<div className="border border-border bg-muted/40 p-3">
				<div className="text-sm font-medium">{project.project.project_name}</div>
				<div className="vx-eyebrow mt-1 text-ui-3xs">
					{cloudProvider} · {project.project.region ?? "—"} ·{" "}
					{project.project.environment_stage}
				</div>
			</div>

			{c && (
				<Section title={t("cluster")}>
					<Row k={t("row.version")} v={c.cluster_version} />
					<Row
						k={t("row.nodes")}
						v={t("row.nodesValue", {
							min: c.node_min_size ?? "—",
							max: c.node_max_size ?? "—",
							desired: c.node_desired_size ?? "—",
						})}
					/>
					<Row k={t("row.instances")} v={(c.instance_types ?? []).join(", ")} />
				</Section>
			)}

			{n && (
				<Section title={t("network")}>
					<Row k={t("row.provision")} v={n.provision_network ? t("row.new") : t("row.existing")} />
					<Row k={t("row.cidr")} v={n.cidr_block} />
					<Row k={t("row.nat")} v={n.single_nat_gateway ? t("row.single") : t("row.perAz")} />
				</Section>
			)}

			{dns?.enabled && (
				<Section title={t("dns")}>
					<Row k={t("row.domain")} v={dns.domain_name} />
					<Row k={t("row.cert")} v={dns.managed_certificate ? t("row.managed") : t("row.none")} />
					<Row k={t("row.waf")} v={dns.waf_enabled ? t("row.on") : t("row.off")} />
				</Section>
			)}

			<ListSection
				title={t("databases")}
				items={(components.databases ?? []).map((d) => ({
					name: d.name,
					detail: d.engine ?? undefined,
				}))}
			/>
			<ListSection
				title={t("caches")}
				items={(components.caches ?? []).map((ch) => ({
					name: ch.name,
					detail: [ch.engine, ch.node_type].filter(Boolean).join(" · "),
				}))}
			/>
			<ListSection
				title={t("queues")}
				items={(components.queues ?? []).map((q) => ({ name: q.name }))}
			/>
			<ListSection
				title={t("topics")}
				items={(components.topics ?? []).map((topic) => ({ name: topic.name }))}
			/>
			<ListSection
				title={t("nosql")}
				items={(components.nosql_tables ?? []).map((table) => ({ name: table.name }))}
			/>
			<ListSection
				title={t("secrets")}
				items={(components.secrets ?? []).map((s) => ({ name: s.name }))}
			/>
		</div>
	);
}

function CostPane({ cost }: { cost: CostEstimate | null }) {
	const t = useTranslations("agent.panel");
	if (!cost) return <EmptyState title={t("openProjectCost")} className={PANEL_EMPTY} />;
	return (
		<div>
			<div className="space-y-1.5">
				{cost.items.map((item) => (
					<div
						key={item.label}
						className="flex items-center justify-between text-xs"
					>
						<div className="flex min-w-0 items-center gap-1.5">
							<span className="truncate text-muted-foreground">{item.label}</span>
							{item.detail && (
								<Badge
									variant="outline"
									className="shrink-0 rounded-none px-1 py-0 text-ui-3xs"
								>
									{item.detail}
								</Badge>
							)}
						</div>
						<span className="ml-2 shrink-0 font-mono text-foreground">
							{item.cost === null ? t("notEstimated") : formatMonthlyRate(item.cost, "exact")}
						</span>
					</div>
				))}
			</div>
			<div className="mt-3 flex items-center justify-between border-t border-border pt-3">
				<span className="text-sm font-medium">{t(cost.complete ? "total" : "totalPartial")}</span>
				<span className="font-mono text-sm font-semibold">
					{formatMonthlyRate(cost.total, "exact")}
				</span>
			</div>
		</div>
	);
}

/**
 * One plan-summary count tile (add / change / destroy / replace).
 *
 * The NUMBER is `CountFigure` from `@repo/ui/count-pill` — the shared mono, tabular figure — at
 * display size, because in a tile the count IS the content. It used to be a `CountPill`, the
 * heading-count chip; that component went with the console's list counts (LST-14, #7496), and
 * this tile, its last caller, was never a list count to begin with.
 */
function PlanCountTile({ n, label }: { n: number; label: string }) {
	return (
		<div className="border border-border px-2.5 py-1.5 text-center">
			{/* The display size and weight replace the figure's trailing-count rung; the mono face and
			    tabular figures come from the component. */}
			<CountFigure className="text-base font-semibold text-foreground">{n.toLocaleString()}</CountFigure>
			<div className="vx-eyebrow text-ui-3xs">{label}</div>
		</div>
	);
}

/**
 * Verdict/status → the shared grayscale status tier.
 *
 * `StatusBadge` resolves the infrastructure vocabulary (active/queued/failed/…) on its own, and
 * NONE of the gate's four words is in it: `statusTier("not_evaluable")` returns `idle` silently,
 * which would render "not evaluable" and "warnings" identically to a pass a reader has already
 * learned to trust. So this is the explicit `tier` the component asks for when a domain brings its
 * own words — a vocabulary map, not the local colour map it replaces.
 *
 * The ordering it preserves is the one the old Badge variants encoded: `fail` carries the most ink
 * (a solid dot with a cut-out), `pass` the settled one, and the two honest non-answers sit between
 * them without claiming either — `warn` still in flight, `not_evaluable` present but saying
 * nothing. A `not_evaluable` must never read as a pass.
 */
const VERDICT_TIER: Record<VerifyStatus, StatusTier> = {
	pass: "active",
	fail: "failed",
	warn: "pending",
	not_evaluable: "idle",
};


/**
 * The verification gate's per-control result (elench). Renders the overall verdict,
 * each control's status + findings, and — importantly — the coverage notes that say
 * what the gate could NOT inspect, so a `not_evaluable` is never mistaken for a pass.
 */
export function VerifyBlock({ report }: { report: VerifyReport }) {
	const t = useTranslations("agent.panel");
	return (
		<Section title={t("verification")}>
			<div className="flex items-center justify-between border-b border-border py-2">
				<span className="font-mono text-ui-2xs text-muted-foreground">
					{report.provider} · {report.catalog_version}
				</span>
				<StatusBadge
					status={report.verdict}
					tier={VERDICT_TIER[report.verdict]}
					label={t(`verdict.${report.verdict}`)}
					className="text-ui-3xs"
				/>
			</div>
			{report.controls.map((c) => (
				<div key={c.id} className="border-b border-border py-2 last:border-0">
					<div className="flex items-center justify-between gap-2">
						<span className="font-mono text-ui-xs text-foreground">{c.id}</span>
						<StatusBadge
							status={c.status}
							tier={VERDICT_TIER[c.status]}
							label={t(`control.${c.status}`)}
							className="text-ui-3xs"
						/>
					</div>
					<div className="text-ui-2xs text-muted-foreground">
						{c.title}
						{c.frameworks?.length ? ` · ${c.frameworks.join(", ")}` : ""}
					</div>
					{(c.findings ?? []).map((f, i) => (
						<div
							key={`${f.address}-${i}`}
							className="mt-1 font-mono text-ui-2xs text-foreground"
						>
							<span className="text-muted-foreground">{f.address}</span> — {f.message}
						</div>
					))}
					{c.coverage && (
						<div className="mt-1 text-ui-2xs italic text-muted-foreground">
							{t("coverage", { coverage: c.coverage })}
						</div>
					)}
				</div>
			))}
		</Section>
	);
}

/**
 * The version-compatibility gate (packages/core/compat): a 1:1 mirror of VerifyBlock
 * for the compat report the apply gate attaches on `execution_metadata.compat_result`
 * (#1215). CompatReport carries no `provider`/`frameworks`, so the header shows only the
 * catalog version and each control shows only its title. `CompatStatus` is the same union
 * as `VerifyStatus`, so it reuses `VERDICT_TIER` and the `verdict.*` labels verbatim.
 */
export function CompatBlock({ report }: { report: CompatReport }) {
	const t = useTranslations("agent.panel");
	return (
		<Section title={t("compatibility")}>
			<div className="flex items-center justify-between border-b border-border py-2">
				<span className="font-mono text-ui-2xs text-muted-foreground">
					compat · {report.catalog_version}
				</span>
				<StatusBadge
					status={report.verdict}
					tier={VERDICT_TIER[report.verdict]}
					label={t(`verdict.${report.verdict}`)}
					className="text-ui-3xs"
				/>
			</div>
			{report.controls.map((c) => (
				<div key={c.id} className="border-b border-border py-2 last:border-0">
					<div className="flex items-center justify-between gap-2">
						<span className="font-mono text-ui-xs text-foreground">{c.id}</span>
						<StatusBadge
							status={c.status}
							tier={VERDICT_TIER[c.status]}
							label={t(`control.${c.status}`)}
							className="text-ui-3xs"
						/>
					</div>
					<div className="text-ui-2xs text-muted-foreground">{c.title}</div>
					{(c.findings ?? []).map((f, i) => (
						<div
							key={`${f.address}-${i}`}
							className="mt-1 font-mono text-ui-2xs text-foreground"
						>
							<span className="text-muted-foreground">{f.address}</span> — {f.message}
						</div>
					))}
					{c.coverage && (
						<div className="mt-1 text-ui-2xs italic text-muted-foreground">
							{t("coverage", { coverage: c.coverage })}
						</div>
					)}
				</div>
			))}
		</Section>
	);
}

/**
 * The signed evidence receipt (elench): shows whether the receipt is signed, the
 * plan hash it is bound to, any recorded exception, and a download of the raw
 * receipt JSON (which can be verified offline against the signing public key).
 */
function ReceiptBlock({ receipt, jobId }: { receipt: SignedReceipt; jobId: string }) {
	const t = useTranslations("agent.panel");
	const signed = receipt.algorithm === "ed25519";
	const body = receipt.receipt;
	const download = () => {
		const blob = new Blob([JSON.stringify(receipt, null, 2)], {
			type: "application/json",
		});
		const url = URL.createObjectURL(blob);
		const a = document.createElement("a");
		a.href = url;
		a.download = `elench-receipt-${jobId.slice(0, 8)}.json`;
		a.click();
		URL.revokeObjectURL(url);
	};
	return (
		<Section title={t("receipt")}>
			<Row
				k={t("receiptRow.status")}
				v={signed ? t("receiptRow.signed", { key: receipt.key_id ?? "" }) : t("receiptRow.unsigned")}
			/>
			<Row k={t("receiptRow.planSha")} v={body.plan_sha256 ? `${body.plan_sha256.slice(0, 16)}…` : "—"} />
			<Row k={t("receiptRow.catalog")} v={body.catalog_version} />
			{body.tofu_version && <Row k={t("receiptRow.opentofu")} v={body.tofu_version} />}
			{body.evaluated_at && <Row k={t("receiptRow.evaluated")} v={body.evaluated_at} />}
			{body.exception && (
				<Row
					k={t("receiptRow.exception")}
					v={t("receiptRow.exceptionBy", {
						controls: body.exception.controls.join(", "),
						by: body.exception.by,
					})}
				/>
			)}
			<div className="py-2">
				<button
					type="button"
					onClick={download}
					className="w-full border border-border px-2 py-1 text-ui-2xs uppercase tracking-wide text-muted-foreground transition-colors hover:text-foreground"
				>
					{t("downloadReceipt")}
				</button>
			</div>
		</Section>
	);
}

function PlanPane({
	plan,
	jobId,
}: {
	plan: PlanState | null;
	jobId: string | undefined;
}) {
	const t = useTranslations("agent.panel");
	if (!jobId) return <EmptyState title={t("openJobPlan")} className={PANEL_EMPTY} />;
	if (!plan) return <EmptyState title={t("loading")} className={PANEL_EMPTY} />;
	return (
		<div className="space-y-3">
			{plan.verifyReport && <VerifyBlock report={plan.verifyReport} />}
			{plan.compatReport && <CompatBlock report={plan.compatReport} />}
			{plan.receipt && <ReceiptBlock receipt={plan.receipt} jobId={jobId} />}
			{plan.planSummary ? (
				<>
					<div className="flex gap-2">
						<PlanCountTile n={plan.planSummary.counts.create} label={t("count.add")} />
						<PlanCountTile n={plan.planSummary.counts.update} label={t("count.change")} />
						<PlanCountTile n={plan.planSummary.counts.delete} label={t("count.destroy")} />
						{plan.planSummary.counts.replace > 0 && (
							<PlanCountTile n={plan.planSummary.counts.replace} label={t("count.replace")} />
						)}
					</div>
					{plan.costSummary?.totalMonthlyCost != null && (
						<div className="font-mono text-xs text-muted-foreground">
							{formatMonthlyRate(plan.costSummary.totalMonthlyCost, "estimate", plan.costSummary.currency)}
						</div>
					)}
					<div className="divide-y divide-border border border-border">
						{plan.planSummary.resources.map((r) => (
							<div
								key={r.address}
								className="flex items-center justify-between gap-2 px-3 py-1.5 font-mono text-ui-xs"
							>
								<span className="truncate text-foreground">
									{r.displayName} · {r.name}
								</span>
								<span className="flex-none text-muted-foreground">{r.action}</span>
							</div>
						))}
					</div>
				</>
			) : (
				// The one call site with two registers: a failure names the failure and then
				// carries the reason, which is what `EmptyState`'s title/description split is
				// for. The local `Empty({text})` could only ever run them together as one line.
				<EmptyState
					className={PANEL_EMPTY}
					title={plan.error ? t("planFailed") : t("noPlanYet")}
					description={plan.error ?? t("runPlan")}
				/>
			)}
		</div>
	);
}
