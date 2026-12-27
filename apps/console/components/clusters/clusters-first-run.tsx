"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The Clusters page before its first cluster: the path there, from where the org (or the project)
// actually stands. Signed off 2026-12-26 (management/design/clusters-and-setup-guide-2026-12-26):
// the org page is variant A — the three steps as a path, the current one open with ONE button and
// its `alethia` command, over a dashed preview of the list it will become; a project's page is
// variant B — one next step, centred.
//
// Every word comes from the setup guide's own steps (components/onboarding/setup-steps.ts) over the
// same server read, so this page and the guide panel cannot disagree. Nothing here polls: the read
// is refreshed by the realtime topics (jobs, projects, connectors), and the page gives way to the
// list the moment the first cluster is under management.

import { Button } from "@repo/ui/button";
import { CommandLine } from "@repo/ui/command-line";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@repo/ui/empty";
import { ProviderIcon } from "@repo/ui/provider-icon";
import { StatusBadge } from "@repo/ui/status-badge";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@repo/ui/table";
import { RegionError } from "@repo/ui/region-error";
import { cn } from "@repo/ui/utils";
import { useQuery } from "@tanstack/react-query";
import { ChevronRight, ClipboardList, Cloud, Eye, ExternalLink, Plus, Rocket } from "lucide-react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import type { ReactNode } from "react";
import type { GettingStartedState } from "@/app/server/actions/onboarding";
import {
	type ClustersStage,
	type SetupStep,
	type SetupStepAction,
	clustersStage,
	cloudLabel,
	commandCloud,
	commandClouds,
	getSetupSteps,
	stateForProject,
} from "@/components/onboarding/setup-steps";
import { StepDot } from "@/components/onboarding/step-dot";
import type { CloudProvider } from "@/lib/db/schema";
import type { ProjectFirstRun } from "@/lib/onboarding/first-run";
import { jobDetailHref } from "@/lib/routing";
import { orpc } from "@/lib/rpc/client";
import { retryUnlessRefused } from "@/lib/rpc/refusal";
import { useSetupGuideQuery, useSetupGuideStore } from "@/lib/stores/use-setup-guide-store";
import { CLUSTERS_REGION, ClustersSkeleton } from "./clusters-skeleton";
import { useRelativeTime } from "@/components/time/relative-time";

/** The empty state's translator (`environments.clusters.firstRun`). */
type FirstRunTranslator = ReturnType<typeof useTranslations<"environments.clusters.firstRun">>;

/** One cell of the three-step path: the guide's steps, folded to three. */
interface PathCell {
	key: "cloud" | "project" | "ship";
	title: string;
	done: boolean;
	current: boolean;
	phase: SetupStep["phase"];
	description: string;
	action: SetupStepAction;
	commands: string[];
}

/**
 * The guide's four core steps folded into the page's three: connect, create, and "preview and
 * deploy" — whose content is the preview step's until a preview exists, then the deploy step's.
 * The current cell is the one the stage names; a cell before it is done.
 */
function pathCells(steps: SetupStep[], stage: ClustersStage, t: FirstRunTranslator): PathCell[] {
	const byKey = (key: SetupStep["key"]) => {
		const found = steps.find((s) => s.key === key);
		if (!found) throw new Error(`setup step ${key} missing`);
		return found;
	};
	const cloud = byKey("cloud");
	const project = byKey("project");
	const preview = byKey("preview");
	const deploy = byKey("deploy");
	const position = stage === "no-cloud" || stage === "cloud-verifying" ? 0 : stage === "no-project" ? 1 : 2;
	const onPreview = stage === "never-previewed" || stage === "previewing";
	const ship = onPreview ? preview : deploy;
	return [
		{
			key: "cloud",
			title: t("pathCloud"),
			done: position > 0,
			current: position === 0,
			phase: cloud.phase,
			description: cloud.description,
			action: cloud.action,
			commands: [cloud.command],
		},
		{
			key: "project",
			title: t("pathProject"),
			done: position > 1,
			current: position === 1,
			phase: "todo",
			description: project.description,
			action: project.action,
			commands: [project.command],
		},
		{
			key: "ship",
			title: t("pathShip"),
			done: false,
			current: position === 2,
			phase: ship.phase,
			description: ship.description,
			action: ship.action,
			commands: stage === "never-previewed" ? [preview.command, deploy.command] : [ship.command],
		},
	];
}

/** The one-line heading for a stage. */
function headline(stage: ClustersStage, focus: ProjectFirstRun | null, t: FirstRunTranslator): string {
	switch (stage) {
		case "no-cloud":
			return t("headline.noCloud");
		case "cloud-verifying":
			return t("headline.cloudVerifying");
		case "no-project":
			return t("headline.noProject");
		case "never-previewed":
			return focus ? t("headline.neverPreviewed", { project: focus.project.name }) : t("headline.neverPreviewedUnnamed");
		case "previewing":
			return t("headline.previewing", { project: focus?.project.name ?? "" });
		case "preview-ready":
			return t("headline.previewReady");
		case "deploying":
			return t("headline.deploying");
		case "deploy-failed":
			return t("headline.deployFailed");
	}
}

/** The icon of a cell's one button. */
function actionIcon(cell: PathCell, stage: ClustersStage): ReactNode {
	if (cell.phase === "running" || cell.phase === "failed") return <ExternalLink />;
	if (cell.key === "cloud") return <Cloud />;
	if (cell.key === "project") return <Plus />;
	return stage === "never-previewed" ? <Eye /> : <Rocket />;
}

/** A cell's ONE button: a link to where the step is taken. Outline when it only opens a running thing. */
function CellAction({ cell, stage }: { cell: PathCell; stage: ClustersStage }) {
	const action = cell.action;
	if (action.kind !== "link") return null;
	return (
		<Button
			size="sm"
			variant={action.emphasis === "primary" ? "default" : "outline"}
			nativeButton={false}
			render={<Link href={action.href} />}
		>
			{actionIcon(cell, stage)}
			{action.label}
		</Button>
	);
}

/** The live status word beside a running or failed cell's title. */
function CellStatus({ cell, stage, t }: { cell: PathCell; stage: ClustersStage; t: FirstRunTranslator }) {
	if (cell.phase === "failed") return <StatusBadge status="failed" tier="failed" label={t("failed")} />;
	if (cell.phase !== "running") return null;
	const label = cell.key === "cloud" ? t("verifying") : stage === "previewing" ? t("previewingStatus") : t("deployingStatus");
	return <StatusBadge status="pending" tier="live" label={label} />;
}

/** "or in a terminal", then each command with its copy button. */
function Terminal({ commands, t, className }: { commands: string[]; t: FirstRunTranslator; className?: string }) {
	return (
		<div className={cn("flex flex-col gap-1.5", className)}>
			<span className="text-ui-xs text-text-tertiary">{t("orTerminal")}</span>
			{commands.map((command) => (
				<CommandLine key={command} command={command} />
			))}
		</div>
	);
}

/**
 * The picker for the cloud the connect command names: only clouds this deployment offers AND the
 * CLI can connect, each by its owner's mark. It changes the command, not where the button goes.
 */
function CloudPicker({ state, compact, t }: { state: GettingStartedState; compact?: boolean; t: FirstRunTranslator }) {
	const picked = useSetupGuideStore((s) => s.cloud);
	const setCloud = useSetupGuideStore((s) => s.setCloud);
	const clouds = commandClouds(state);
	const active = commandCloud(state, picked);
	if (clouds.length < 2) return null;
	return (
		<div role="group" aria-label={t("cloudPicker")} className="inline-flex w-fit overflow-hidden rounded-[3px] border border-border">
			{clouds.map((cloud: CloudProvider) => (
				<button
					key={cloud}
					type="button"
					aria-pressed={cloud === active}
					aria-label={cloudLabel(cloud)}
					title={cloudLabel(cloud)}
					onClick={() => setCloud(cloud)}
					className={cn(
						"inline-flex h-[26px] items-center gap-1.5 border-r border-border px-2 text-ui-sm last:border-r-0",
						cloud === active ? "bg-surface-muted text-text-primary" : "text-text-secondary hover:text-text-primary",
					)}
				>
					<ProviderIcon provider={cloud} size={16} decorative />
					{compact ? null : <span className="max-sm:hidden">{cloudLabel(cloud)}</span>}
				</button>
			))}
		</div>
	);
}

/** The running or failed job, one line: its type and id, where it runs, and when. Links to the job. */
function JobLine({
	orgSlug,
	focus,
	stage,
	t,
}: {
	orgSlug: string;
	focus: ProjectFirstRun;
	stage: ClustersStage;
	t: FirstRunTranslator;
}) {
	const rel = useRelativeTime();
	const previewing = stage === "previewing";
	const jobId = previewing ? focus.preview.jobId : focus.deploy.jobId;
	if (!jobId) return null;
	// A running preview's environment is not among the facts read (only the last successful one's).
	const environment = previewing ? null : focus.deploy.environmentName;
	const when = previewing ? null : focus.deploy.at;
	return (
		<div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-ui-sm text-text-secondary">
			<Link href={jobDetailHref(orgSlug, jobId)} className="font-mono underline underline-offset-2 hover:text-text-primary">
				{previewing ? "PLAN" : "DEPLOY"} · {jobId.slice(0, 8)}
			</Link>
			<span className="text-text-tertiary" aria-hidden>
				·
			</span>
			<span>
				{focus.project.name}
				{environment ? ` / ${environment}` : ""}
			</span>
			{when ? (
				<>
					<span className="text-text-tertiary" aria-hidden>
						·
					</span>
					<span>{stage === "deploy-failed" ? t("jobFailed", { ago: rel(when) }) : t("jobStarted", { ago: rel(when) })}</span>
				</>
			) : null}
		</div>
	);
}

/** The fact that proves a done cell done: the cloud account, or the project and its environments. */
function DoneFact({ cell, state, focus }: { cell: PathCell; state: GettingStartedState; focus: ProjectFirstRun | null }) {
	if (cell.key === "cloud" && state.cloudAccount) {
		return (
			<>
				<ProviderIcon provider={state.cloudAccount.provider} size={16} decorative />
				<span className="font-mono">{state.cloudAccount.accountId ?? cloudLabel(state.cloudAccount.provider)}</span>
			</>
		);
	}
	if (cell.key === "project" && focus) {
		return (
			<>
				<span className="font-mono">{focus.project.name}</span>
				{focus.environments.length > 0 ? (
					<span className="text-text-tertiary">· {focus.environments.map((e) => e.name).join(", ")}</span>
				) : null}
			</>
		);
	}
	return null;
}

/** The dot in front of a path cell. */
function cellDot(cell: PathCell, index: number) {
	if (cell.done) return <StepDot state="done" />;
	if (cell.current && cell.phase === "running") return <StepDot state="running" />;
	if (cell.current && cell.phase === "failed") return <StepDot state="failed" />;
	return <StepDot state={cell.current ? "current" : "todo"} number={index + 1} />;
}

/** The grid template per current cell: the current step is wider. Only from `lg`, where cells sit in a row. */
const PATH_COLUMNS = [
	"lg:grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)_minmax(0,1fr)]",
	"lg:grid-cols-[minmax(0,1fr)_minmax(0,1.6fr)_minmax(0,1fr)]",
	"lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(0,1.6fr)]",
] as const;

/**
 * The list the page will be, drawn as an outline: the real column headers over dashed rows —
 * hatched placeholders before there is a project, then the project's own environments marked "Not
 * deployed" (or "Deploying" / "Failed" on the one being deployed). It never pretends a cluster exists.
 */
function ListPreview({
	state,
	focus,
	stage,
	showProject,
	t,
}: {
	state: GettingStartedState;
	focus: ProjectFirstRun | null;
	stage: ClustersStage;
	showProject: boolean;
	t: FirstRunTranslator;
}) {
	const tColumns = useTranslations("environments.clusters.columns");
	const tClusters = useTranslations("environments.clusters");
	const provider = focus?.provider ?? state.cloudAccount?.provider ?? null;
	const hatch = (width: string) => (
		<span
			aria-hidden
			className={cn(
				"inline-block h-2.5 rounded-[2px] bg-[repeating-linear-gradient(-45deg,var(--border)_0_6px,transparent_6px_12px)]",
				width,
			)}
		/>
	);
	const deployingEnv = stage === "deploying" || stage === "deploy-failed" ? focus?.deploy.environmentName : null;
	const status = (name: string) => {
		if (name === deployingEnv && stage === "deploying") return <StatusBadge status="pending" tier="live" label={t("deployingStatus")} />;
		if (name === deployingEnv && stage === "deploy-failed") return <StatusBadge status="failed" tier="failed" label={t("failed")} />;
		return <StatusBadge status="idle" tier="idle" label={t("notDeployed")} />;
	};
	const cloudCell = (region: string | null) =>
		provider ? (
			<span className="flex items-center gap-2">
				<ProviderIcon provider={provider} size={16} decorative />
				<span className="text-text-secondary">
					{cloudLabel(provider)}
					{region ? <span className="text-text-tertiary"> · {region}</span> : null}
				</span>
			</span>
		) : (
			hatch("w-28")
		);
	const rows = focus && focus.environments.length > 0 ? focus.environments : null;
	return (
		<div>
			<p className="mb-2 text-ui-xs text-text-tertiary">{rows ? t("ghostCaptionKnown") : t("ghostCaption")}</p>
			<div className="overflow-hidden rounded-[4px] border border-dashed border-border">
				{/* `scroll` makes the wrapper `overflow-x: auto`, which per spec computes `overflow-y` to `auto`
				    too; the hatched row overhangs the box by a pixel or two, so the empty page carried a second,
				    vertical scroll container that moved by 2px. Only the narrow-screen sideways scroll is meant. */}
				<Table scroll containerClassName="overflow-y-hidden" aria-label={t("ghostLabel")} className="min-w-[640px]">
					<TableHeader>
						<TableRow>
							<TableHead>{tColumns("environment")}</TableHead>
							{showProject ? <TableHead>{tColumns("project")}</TableHead> : null}
							<TableHead>{tColumns("status")}</TableHead>
							<TableHead>{tColumns("cloud")}</TableHead>
							<TableHead>{tColumns("components")}</TableHead>
							<TableHead>{tColumns("observed")}</TableHead>
						</TableRow>
					</TableHeader>
					<TableBody className="text-text-tertiary">
						{rows && focus ? (
							rows.map((env) => (
								<TableRow key={env.id}>
									<TableCell className="font-mono text-ui-md text-text-secondary">{env.name}</TableCell>
									{showProject ? <TableCell className="text-text-secondary">{focus.project.name}</TableCell> : null}
									<TableCell>{status(env.name)}</TableCell>
									<TableCell>{cloudCell(env.region)}</TableCell>
									<TableCell>—</TableCell>
									<TableCell>{tClusters("never")}</TableCell>
								</TableRow>
							))
						) : (
							<TableRow>
								<TableCell>{hatch("w-24")}</TableCell>
								{showProject ? <TableCell>{hatch("w-16")}</TableCell> : null}
								<TableCell>{hatch("w-20")}</TableCell>
								<TableCell>{cloudCell(null)}</TableCell>
								<TableCell>{hatch("w-16")}</TableCell>
								<TableCell>{hatch("w-14")}</TableCell>
							</TableRow>
						)}
					</TableBody>
				</Table>
			</div>
		</div>
	);
}

/**
 * The org Clusters page with no cluster under management (variant A): the stage's heading, the
 * three-step path with the current step open, and the list it will become. `state` is the
 * `workspace.setupGuide` answer; the project it names is the org's focus project.
 */
function ClustersFirstRun({ orgSlug, state }: { orgSlug: string; state: GettingStartedState }) {
	const t = useTranslations("environments.clusters.firstRun");
	const tGuide = useTranslations("onboarding.setupGuide");
	const picked = useSetupGuideStore((s) => s.cloud);
	const focus = state.focus;
	const stage = clustersStage(state, focus);
	const cells = pathCells(getSetupSteps(orgSlug, state, tGuide, picked), stage, t);
	const position = cells.findIndex((c) => c.current);

	return (
		<div className={cn("flex flex-col gap-7", CLUSTERS_REGION)} data-first-run={stage}>
			<div className="flex flex-col gap-1">
				<EmptyTitle level={2}>{headline(stage, focus, t)}</EmptyTitle>
				<EmptyDescription>{t("intro")}</EmptyDescription>
			</div>
			<ol
				aria-label={t("stepsLabel")}
				className={cn("grid overflow-hidden rounded-[4px] border border-border", PATH_COLUMNS[Math.max(position, 0)])}
			>
				{cells.map((cell, index) => (
					<li
						key={cell.key}
						aria-current={cell.current ? "step" : undefined}
						className={cn(
							"border-b border-border px-5 py-[18px] last:border-b-0 lg:border-b-0",
							index < 2 && "lg:border-r",
							cell.current && "bg-surface",
						)}
					>
						<div className="flex items-center gap-2.5">
							{cellDot(cell, index)}
							<span className={cn("text-sm font-medium", !cell.current && "text-text-tertiary")}>
								{cell.title}
								{cell.done ? <span className="sr-only">{tGuide("done")}</span> : null}
							</span>
							{cell.current ? (
								<span className="ml-auto">
									<CellStatus cell={cell} stage={stage} t={t} />
								</span>
							) : null}
						</div>
						{cell.done ? (
							<div className="mt-2.5 flex items-center gap-2 pl-7 text-ui-sm text-text-secondary">
								<DoneFact cell={cell} state={state} focus={focus} />
							</div>
						) : cell.current ? (
							<div className="mt-2.5 flex flex-col gap-3 pl-7">
								<p className="text-ui-md leading-relaxed text-text-secondary">{cell.description}</p>
								{stage === "no-cloud" ? <CloudPicker state={state} compact t={t} /> : null}
								{focus && (stage === "deploying" || stage === "deploy-failed" || stage === "previewing") ? (
									<JobLine orgSlug={orgSlug} focus={focus} stage={stage} t={t} />
								) : null}
								<div>
									<CellAction cell={cell} stage={stage} />
								</div>
								<Terminal commands={cell.commands} t={t} />
							</div>
						) : (
							<p className="mt-2 pl-7 text-ui-sm leading-relaxed text-text-tertiary">
								{cell.key === "project" ? t("futureProject") : t("futureShip")}
							</p>
						)}
					</li>
				))}
			</ol>
			<ListPreview state={state} focus={focus} stage={stage} showProject t={t} />
		</div>
	);
}

/**
 * The Clusters page's empty region: reads the setup guide's state (the `[org]` layout prefetched
 * it) and, on a project's page, that project's own facts (`clusters.firstRun`, prefetched by the
 * route), then renders variant A or B. Until both are there it is the list's skeleton; if either
 * read fails it is the page's error with a retry.
 */
export function ClustersFirstRunRegion({ orgSlug, projectId }: { orgSlug: string; projectId?: string }) {
	const t = useTranslations("environments.clusters");
	const guide = useSetupGuideQuery();
	const project = useQuery(
		orpc.clusters.firstRun.queryOptions({
			input: { projectId: projectId ?? "" },
			enabled: projectId !== undefined,
			retry: retryUnlessRefused,
		}),
	);
	const failed = guide.isError || (projectId !== undefined && project.isError);
	if (failed) {
		return (
			<RegionError
				className={CLUSTERS_REGION}
				title={t("failedTitle")}
				description={t("failedDescription")}
				onRetry={() => {
					if (guide.isError) void guide.refetch();
					if (project.isError) void project.refetch();
				}}
			/>
		);
	}
	if (guide.data === undefined || (projectId !== undefined && project.data === undefined)) {
		return <ClustersSkeleton showProject={projectId === undefined} />;
	}
	if (projectId !== undefined) {
		// A project the read answers null for (not viewable) names no project rather than the org's.
		const scoped = project.data ? stateForProject(guide.data, project.data) : { ...guide.data, hasProject: true, focus: null };
		return <ProjectClustersFirstRun orgSlug={orgSlug} state={scoped} />;
	}
	return <ClustersFirstRun orgSlug={orgSlug} state={guide.data} />;
}

/** The tile icon for a stage of variant B. */
function stageIcon(stage: ClustersStage): ReactNode {
	if (stage === "no-cloud" || stage === "cloud-verifying") return <Cloud />;
	if (stage === "no-project") return <Plus />;
	if (stage === "deploying" || stage === "deploy-failed" || stage === "previewing") return <ClipboardList />;
	return <Rocket />;
}

/**
 * A project's Clusters page with no cluster under management (variant B): one next step, centred —
 * the stage's heading, the step's sentence, ONE button, the command, and a one-line trail of the
 * three steps. `state` is the org's answer with the preview and deploy steps about THIS project
 * (`stateForProject`).
 */
function ProjectClustersFirstRun({ orgSlug, state }: { orgSlug: string; state: GettingStartedState }) {
	const t = useTranslations("environments.clusters.firstRun");
	const tGuide = useTranslations("onboarding.setupGuide");
	const picked = useSetupGuideStore((s) => s.cloud);
	const focus = state.focus;
	const stage = clustersStage(state, focus);
	const cells = pathCells(getSetupSteps(orgSlug, state, tGuide, picked), stage, t);
	const cell = cells.find((c) => c.current) ?? cells[2];
	if (!cell) return null;

	return (
		<Empty className={CLUSTERS_REGION} data-first-run={stage}>
			<EmptyHeader className="max-w-[520px]">
				<EmptyMedia variant="icon">{stageIcon(stage)}</EmptyMedia>
				<EmptyTitle level={2}>{headline(stage, focus, t)}</EmptyTitle>
				<EmptyDescription>{cell.description}</EmptyDescription>
			</EmptyHeader>
			<EmptyContent className="max-w-[440px]">
				{stage === "no-cloud" ? <CloudPicker state={state} t={t} /> : null}
				{stage === "cloud-verifying" ? <StatusBadge status="pending" tier="live" label={t("verifying")} /> : null}
				{focus && (stage === "deploying" || stage === "deploy-failed" || stage === "previewing") ? (
					<JobLine orgSlug={orgSlug} focus={focus} stage={stage} t={t} />
				) : null}
				<CellAction cell={cell} stage={stage} />
				<Terminal commands={cell.commands} t={t} className="w-full text-left" />
				<ol
					aria-label={t("stepsLabel")}
					className="mt-3 flex w-full flex-wrap items-center justify-center gap-2 border-t border-border pt-4 text-ui-sm"
				>
					{cells.map((c, index) => (
						<li
							key={c.key}
							aria-current={c.current ? "step" : undefined}
							className={cn("inline-flex items-center gap-1.5", c.current ? "font-medium text-text-primary" : "text-text-tertiary")}
						>
							{c.done ? <StepDot state="done" className="size-3.5" /> : <span className="font-mono text-ui-xs">{index + 1}</span>}
							{c.title}
							{c.done ? <span className="sr-only">{tGuide("done")}</span> : null}
							{index < cells.length - 1 ? <ChevronRight aria-hidden className="size-3.5 text-text-tertiary" /> : null}
						</li>
					))}
				</ol>
			</EmptyContent>
		</Empty>
	);
}
