"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { useTranslations } from "next-intl";
import { Boxes, ExternalLink, GitBranch, LayoutTemplate, Plus } from "lucide-react";
import { useState, type ReactNode } from "react";
import { Button } from "@repo/ui/button";
import { DisabledReason } from "@repo/ui/disabled-reason";
import {
	Empty,
	EmptyContent,
	EmptyDescription,
	EmptyHeader,
	EmptyMedia,
	EmptyTitle,
} from "@repo/ui/empty";
import { SegmentedControl } from "@repo/ui/segmented-control";
import { TEMPLATE_OPTIONS, type TemplateId } from "@/components/create-project/templates";
import { PROVIDERS, type CloudProviderSlug } from "@/lib/cloud-providers";
import type { EnvironmentStatus } from "@/lib/canvas/component-status";


/**
 * The clouds a template can be sized for when the project has none yet: the server's list, or why
 * there is no list to choose from.
 */
export type CloudChoices =
	| { readonly status: "ready"; readonly clouds: readonly CloudProviderSlug[] }
	| { readonly status: "loading" }
	| { readonly status: "error" };

/** A template that is applied to the board right now, and what to do with its starter. */
export interface AppliedTemplateNote {
	/** The template, whose title and next step are `design.boardGuide.templates.<id>`. */
	templateId: TemplateId;
	cloud: string;
	starter: { name: string; url: string } | null;
}

/**
 * What the environment already holds in the cloud, which decides what the guide's heading says. A
 * board with nothing to draw but the cluster is not "nothing designed" once that cluster exists: the
 * beta run of 2026-12-21 showed "Nothing designed yet" over a cluster-only project whose deploy had
 * created 96 resources before it was cancelled.
 * - `none`: nothing deployed, nothing left behind.
 * - `deployed`: a deploy succeeded; the cluster runs.
 * - `partial`: a deploy stopped part-way on an environment nothing deployed to completion.
 * - `deploying`: a DEPLOY is in flight on it — queued or applying. Whatever it ends as is decided
 *   when it ends; until then it is neither partial nor destroyed (beta-az, 2026-12-22).
 * - `destroyed`: a destroy succeeded and nothing was deployed since; nothing runs (beta-r3,
 *   2026-12-21: the board said "Cluster deployed" over an environment whose AWS account was empty).
 */
export type BoardStanding =
	| { readonly kind: "none" }
	| { readonly kind: "deploying" }
	| { readonly kind: "destroyed" }
	| { readonly kind: "deployed" }
	| { readonly kind: "partial"; readonly outcome: "failed" | "cancelled" };

/**
 * What the environment already holds, from its status read: a partial deploy first (nothing finished,
 * but resources exist), then a deploy that finished. The board's own design cannot say either. Only a
 * deploy state that says so reads `deployed`; anything else — including a status not read yet — is
 * `none`, the guide's original words.
 */
export function boardStanding(
	status: Partial<Pick<EnvironmentStatus, "deployState" | "partialDeploy" | "destroyed" | "activeJob">>,
): BoardStanding {
	// A deploy in flight comes first: what it leaves behind is not known until it ends.
	if (status.activeJob?.type === "DEPLOY") return { kind: "deploying" };
	if (status.partialDeploy) return { kind: "partial", outcome: status.partialDeploy.outcome };
	// The environment's own jobs outrank any fingerprint: torn down is never "deployed".
	if (status.destroyed) return { kind: "destroyed" };
	return status.deployState === "in-sync" || status.deployState === "ahead"
		? { kind: "deployed" }
		: { kind: "none" };
}

/** The environment's cluster as the guide names it once it exists: "EKS · Kubernetes 1.35 · eu-west-1". */
export interface ClusterFacts {
	/** The cloud's managed Kubernetes service (`PROVIDERS[slug].clusterService`); null with no cloud. */
	service: string | null;
	/** The cluster's Kubernetes version; null when the design leaves it to the provider's default. */
	version: string | null;
	/** Where it runs: the cluster's own region, else the project's; null when neither is set. */
	region: string | null;
}

/** The cluster's facts from what the design holds. The cluster's own region wins; NULL inherits the project's. */
export function clusterFacts(input: {
	provider: CloudProviderSlug | null;
	version: string | null | undefined;
	clusterRegion: string | null | undefined;
	projectRegion: string | null | undefined;
}): ClusterFacts {
	return {
		service: input.provider ? PROVIDERS[input.provider].clusterService : null,
		version: input.version || null,
		region: input.clusterRegion || input.projectRegion || null,
	};
}

/** Everything the guide draws and every start it offers. It holds no board state of its own. */
export interface BoardGuideViewProps {
	/** The project's own cloud, when it has one: templates are sized for it and nothing is asked. */
	projectCloud: CloudProviderSlug | null;
	/** The clouds to choose from when the project has none. */
	cloudChoices: CloudChoices;
	/** Size the cluster from a template on a cloud. */
	onTemplate: (templateId: TemplateId, provider: CloudProviderSlug) => void;
	/** Open the Add picker. */
	onAdd: () => void;
	/** Open the attach flow for the user's own Helm chart; absent when the instance has it off. */
	onAttachChart?: () => void;
	/** Open the attach flow for the user's own IaC module; absent when the instance has it off. */
	onAttachIac?: () => void;
	/** Open the environment's cluster settings. */
	onOpenCluster: () => void;
	/** The template applied to the board right now, if one is. */
	applied?: AppliedTemplateNote | null;
	/** What the environment already holds; absent reads as `none`. */
	standing?: BoardStanding;
	/** The cluster the design holds, named as the board's content once it is deployed (or part of it is). */
	cluster?: ClusterFacts | null;
}

/** Why the template buttons cannot be used, or null when they can. */
function templateGate(
	t: GuideT,
	projectCloud: CloudProviderSlug | null,
	choices: CloudChoices,
): string | null {
	if (projectCloud) return null;
	if (choices.status === "loading") return t("gate.loading");
	if (choices.status === "error") return t("gate.error");
	return choices.clouds.length === 0 ? t("gate.none") : null;
}

type GuideT = ReturnType<typeof useTranslations<"design.boardGuide">>;

/** One start: what it is, what it does, and its actions underneath. */
function Start({
	icon,
	title,
	description,
	children,
}: {
	icon: ReactNode;
	title: string;
	description: ReactNode;
	children: ReactNode;
}) {
	return (
		<li className="flex flex-col gap-2.5 p-3">
			<div className="flex items-start gap-2.5">
				<span className="mt-0.5 grid size-6 shrink-0 place-items-center border border-border bg-surface-sunken text-muted-foreground [&_svg]:size-3.5">
					{icon}
				</span>
				<div className="min-w-0">
					<p className="text-ui-md font-medium text-foreground">{title}</p>
					<p className="text-ui-sm text-muted-foreground">{description}</p>
				</div>
			</div>
			<div className="flex flex-wrap items-center gap-2 pl-[34px]">{children}</div>
		</li>
	);
}

/**
 * What an empty board says and offers (#6836): one sentence naming what the board is, then three
 * starts that each do something — a template sized for the project's cloud, the first component
 * added by hand, or the user's own chart or IaC module.
 *
 * Purely drawn from its props, so the server's picture of the board (`BoardPreview`) and the live
 * board render the same guide; only the live one's handlers do anything.
 */
export function BoardGuideView({
	projectCloud,
	cloudChoices,
	onTemplate,
	onAdd,
	onAttachChart,
	onAttachIac,
	onOpenCluster,
	applied,
	standing = { kind: "none" },
	cluster = null,
}: BoardGuideViewProps) {
	// The cloud picked for a project that has none. Until one is picked it is the first offered.
	const t = useTranslations("design.boardGuide");
	const [picked, setPicked] = useState<CloudProviderSlug | null>(null);
	const choices = cloudChoices.status === "ready" ? cloudChoices.clouds : [];
	const fallback = picked !== null && choices.includes(picked) ? picked : (choices[0] ?? null);
	const cloud = projectCloud ?? fallback;
	const gate = templateGate(t, projectCloud, cloudChoices);

	return (
		<Empty className="pointer-events-auto max-w-xl flex-none gap-5">
			<EmptyHeader className="max-w-md">
				<EmptyMedia variant="icon">
					<Boxes aria-hidden />
				</EmptyMedia>
				<EmptyTitle>
					{standing.kind === "partial"
						? t("partial.title")
						: standing.kind === "deployed"
							? t("deployed.title")
							: standing.kind === "destroyed"
								? t("destroyed.title")
								: standing.kind === "deploying"
									? t("deploying.title")
									: t("title")}
				</EmptyTitle>
				<EmptyDescription>
					{standing.kind === "partial"
						? t("partial.sentence", { outcome: standing.outcome })
						: standing.kind === "deployed"
							? t("deployed.sentence")
							: standing.kind === "destroyed"
								? t("destroyed.sentence")
								: standing.kind === "deploying"
									? t("deploying.sentence")
									: t("sentence")}
				</EmptyDescription>
			</EmptyHeader>
			{/* Once the cluster exists it IS the environment's content: named here, with its settings one
			    press away, rather than an empty board's invitation (beta run 2026-12-21). */}
			{/* Only while something exists: a destroyed environment's cluster is gone. */}
			{(standing.kind === "deployed" || standing.kind === "partial" || standing.kind === "deploying") &&
				cluster && (
				<div
					data-testid="board-guide-cluster"
					className="flex w-full max-w-xl flex-wrap items-center justify-between gap-2 border border-border bg-background px-3 py-2 text-left"
				>
					<span className="min-w-0 font-mono text-ui-sm text-foreground wrap-anywhere">
						{[
							cluster.service,
							cluster.version ? t("clusterVersion", { version: cluster.version }) : null,
							cluster.region,
						]
							.filter((part): part is string => part !== null && part !== "")
							.join(" · ") || t("clusterUnnamed")}
					</span>
					<Button type="button" variant="link" size="sm" className="h-auto px-0" onClick={onOpenCluster}>
						{t("openCluster")}
					</Button>
				</div>
			)}
			<EmptyContent className="max-w-xl items-stretch gap-3">
				<ul
					aria-label={t("waysToStart")}
					className="divide-y divide-border border border-border bg-background text-left"
				>
					<Start
						icon={<LayoutTemplate aria-hidden />}
						title={t("template.title")}
						description={
							projectCloud
								? t("template.descriptionFor", { cloud: PROVIDERS[projectCloud].name })
								: t("template.descriptionPick")
						}
					>
						{!projectCloud && choices.length > 1 && fallback && (
							<SegmentedControl
								label={t("template.cloudToSizeFor")}
								options={choices.map((slug) => ({ value: slug, label: PROVIDERS[slug].shortName }))}
								value={fallback}
								onChange={setPicked}
							/>
						)}
						{TEMPLATE_OPTIONS.map((option) => (
							<DisabledReason key={option.id} reason={gate}>
								<Button
									type="button"
									variant="outline"
									size="sm"
									aria-label={t("template.startFrom", { template: t(`templates.${option.id}.title`) })}
									title={t(`templates.${option.id}.description`)}
									onClick={() => {
										if (cloud) onTemplate(option.id, cloud);
									}}
								>
									{t(`templates.${option.id}.title`)}
								</Button>
							</DisabledReason>
						))}
					</Start>
					<Start
						icon={<Plus aria-hidden />}
						title={t("add.title")}
						description={t("add.description")}
					>
						<Button type="button" size="sm" onClick={onAdd}>
							<Plus aria-hidden />
							{t("add.button")}
						</Button>
					</Start>
					<Start
						icon={<GitBranch aria-hidden />}
						title={t("byo.title")}
						description={t("byo.description")}
					>
						<DisabledReason reason={onAttachChart ? null : t("byo.notEnabled")}>
							<Button type="button" variant="outline" size="sm" onClick={onAttachChart}>
								{t("byo.chart")}
							</Button>
						</DisabledReason>
						<DisabledReason reason={onAttachIac ? null : t("byo.notEnabled")}>
							<Button type="button" variant="outline" size="sm" onClick={onAttachIac}>
								{t("byo.iac")}
							</Button>
						</DisabledReason>
					</Start>
				</ul>
				{applied && (
					<p role="status" className="text-left text-ui-sm text-muted-foreground">
						<span className="text-foreground">
							{t("applied", { template: t(`templates.${applied.templateId}.title`), cloud: applied.cloud })}
						</span>{" "}
						{t(`templates.${applied.templateId}.nextStep`)}
						{applied.starter && (
							<>
								{" "}
								<a
									href={applied.starter.url}
									target="_blank"
									rel="noreferrer"
									className="inline-flex items-center gap-1 text-foreground underline underline-offset-4"
								>
									{applied.starter.name}
									<ExternalLink aria-hidden className="size-3" />
									<span className="sr-only">{t("newTab")}</span>
								</a>
							</>
						)}
					</p>
				)}
				<div className="flex justify-center">
					<Button type="button" variant="link" size="sm" onClick={onOpenCluster}>
						{t("openCluster")}
					</Button>
				</div>
			</EmptyContent>
		</Empty>
	);
}
