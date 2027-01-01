// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

"use client";

// What blocks a delete, inside the delete's own confirmation (CON-L14, #6927; canvas signed off
// 2026-12-04). Every delete of a project, an environment, an organization and a cloud account opens
// on this list; the typed name and the Delete button stay disabled until it is empty, and the server
// asks the same list again on confirm. One row per blocker, each with the resolutions the reader may
// actually use — release here, destroy or wait where the environment lives — and a sentence saying
// why the others are not offered. A runner Alethia deployed is released here too (#9932); it is
// destroyed from Runners.

import { StatusBadge } from "@repo/ui/status-badge";
import { Button } from "@repo/ui/button";
import { SectionHeading } from "@repo/ui/section-heading";
import { Skeleton } from "@repo/ui/skeleton";
import { useQuery } from "@tanstack/react-query";
import Link from "next/link";
import { type ReactNode, useId, useState } from "react";
import { envLifecycleBadge } from "@/components/environments/environment-status";
import type { DeleteBlocker, EnvironmentBlocker, RunnerBlocker } from "@/lib/deletion/blockers";
import { blockerFacts, blockerReason } from "@/lib/deletion/describe";
import { envDestroyHref, envHref, globalHref } from "@/lib/routing";
import { orpc } from "@/lib/rpc/client";
import type { BlockerPermissions, DeleteBlockersView } from "@/lib/rpc/procedures/deletion";
import { useActiveOrgSlug } from "@/lib/stores/use-workspace-store";
import { useTranslations } from "next-intl";
import { ReleaseDialog, type ReleaseTarget } from "./release-dialog";

/** The delete a list is for, as the read router takes it. */
export type DeleteBlockersTarget =
	| { kind: "project"; projectId: string }
	| { kind: "environment"; projectId: string; environmentId: string }
	| { kind: "organization" }
	| { kind: "cloud_account"; cloudIdentityId: string };

/** The sentence for a reader who cannot use every resolution a blocker offers. */
function permissionHint(b: EnvironmentBlocker, may: BlockerPermissions | undefined): "hintNoRole" | "hintNoRelease" | null {
	if (b.resolve.includes("wait")) return null;
	if (!may?.destroy && !may?.release) return "hintNoRole";
	if (b.resolve.includes("release") && !may?.release) return "hintNoRelease";
	return null;
}

/** The sentence for a reader who may not release a runner that blocks (#9932). */
function runnerHint(b: RunnerBlocker, may: BlockerPermissions | undefined): "hintNoRunnerRole" | "hintNoRunnerRelease" | null {
	if (!b.resolve.includes("release") || may?.release) return null;
	return may?.destroy ? "hintNoRunnerRelease" : "hintNoRunnerRole";
}

/** One blocker row. */
function BlockerRow({
	blocker,
	may,
	orgSlug,
	onRelease,
}: {
	blocker: DeleteBlocker;
	may: BlockerPermissions | undefined;
	orgSlug: string;
	onRelease: (b: DeleteBlocker) => void;
}) {
	const t = useTranslations("overview.deletion");
	const env = blocker.kind === "environment" ? blocker : null;
	const runner = blocker.kind === "runner" ? blocker : null;
	const badge = env ? envLifecycleBadge(env.status) : null;
	const hint = env ? permissionHint(env, may) : null;
	const ownRunnerHint = runner ? runnerHint(runner, may) : null;
	return (
		<li data-list-item className="grid gap-1.5 border-b border-border py-3 last:border-b-0">
			<div className="flex flex-wrap items-center gap-2">
				<span className="font-mono text-ui-md text-foreground">{blocker.ref}</span>
				{badge ? <StatusBadge status={env?.status ?? ""} tier={badge.tier} label={badge.label} /> : null}
				<span className="text-ui-sm text-muted-foreground">{blockerFacts(blocker)}</span>
			</div>
			<p className="text-ui-sm text-muted-foreground">{blockerReason(blocker)}</p>
			{hint && env ? (
				<p className="text-ui-sm text-muted-foreground">
					{t(hint, { environment: env.environmentName, project: env.projectName })}
				</p>
			) : null}
			{ownRunnerHint && runner ? (
				<p className="text-ui-sm text-muted-foreground">{t(ownRunnerHint, { runner: runner.runnerName })}</p>
			) : null}
			<div className="flex flex-wrap gap-2">
				{env && env.resolve.includes("release") && may?.release ? (
					<Button type="button" size="sm" variant="outline" onClick={() => onRelease(env)}>
						{t("release", { name: env.environmentName })}
					</Button>
				) : null}
				{env && env.projectSlug ? (
					env.resolve.includes("wait") || !may?.destroy ? (
						<Button
							size="sm"
							variant="ghost"
							nativeButton={false}
							render={<Link href={envHref(orgSlug, env.projectSlug, env.environmentId)} />}
						>
							{t("openEnvironment")}
						</Button>
					) : (
						// Straight to the environment's settings, where Destroy is (#9286): the bare board
						// has no destroy control until they are opened.
						<Button
							size="sm"
							variant="ghost"
							nativeButton={false}
							render={<Link href={envDestroyHref(orgSlug, env.projectSlug, env.environmentId)} />}
						>
							{t("destroyFromPage", { name: env.environmentName })}
						</Button>
					)
				) : null}
				{runner && runner.resolve.includes("release") && may?.release ? (
					<Button type="button" size="sm" variant="outline" onClick={() => onRelease(runner)}>
						{t("releaseRunner")}
					</Button>
				) : null}
				{runner ? (
					<Button size="sm" variant="ghost" nativeButton={false} render={<Link href={globalHref(orgSlug, "runners")} />}>
						{t("openRunners")}
					</Button>
				) : null}
			</div>
		</li>
	);
}

/** The list itself: one section per project for an organization or a cloud account, one flat list otherwise. */
function BlockerList({
	view,
	grouped,
	onRelease,
}: {
	view: DeleteBlockersView;
	grouped: boolean;
	onRelease: (b: DeleteBlocker) => void;
}) {
	const t = useTranslations("overview.deletion");
	const orgSlug = useActiveOrgSlug();
	const groups = new Map<string, DeleteBlocker[]>();
	for (const b of view.blockers) {
		const key = b.kind === "environment" ? t("groupProject", { name: b.projectName }) : t("groupRunners");
		groups.set(key, [...(groups.get(key) ?? []), b]);
	}
	const row = (b: DeleteBlocker) => (
		<BlockerRow
			key={b.kind === "environment" ? b.environmentId : b.runnerId}
			blocker={b}
			may={b.kind === "environment" ? view.may[b.projectId] : view.runnerMay[b.runnerId]}
			orgSlug={orgSlug}
			onRelease={onRelease}
		/>
	);
	return (
		<section className="grid gap-2">
			<SectionHeading level={3} title={t("resolveFirst")} description={t("resolveFirstDescription")} />
			{grouped ? (
				[...groups.entries()].map(([title, items]) => (
					<div key={title} className="grid gap-1">
						<SectionHeading level={4} title={title} />
						<ul>{items.map(row)}</ul>
					</div>
				))
			) : (
				<ul>{view.blockers.map(row)}</ul>
			)}
		</section>
	);
}

/**
 * The short list (settings General Δ10, 2026-12-31): one heading per project, and one line per blocker
 * with its name, its status and a single way to where it is resolved. Destroy and Release live on the
 * environment's own page, behind their own confirmations, so this list offers neither and does not
 * repeat the rule the dialog's description already states.
 */
/**
 * One project's rows in the short list: a small label above a bordered list, as the approved dialog
 * draws it. A label rather than a `SectionHeading`, whose one size (15px) is the page's section rung
 * and outweighed the dialog's own title; the list is named by the label for a screen reader.
 */
function BlockerGroup({ title, children }: { title: string; children: ReactNode }) {
	const labelId = useId();
	return (
		<section aria-labelledby={labelId} className="grid gap-1.5">
			<p id={labelId} className="m-0 text-ui-sm font-semibold text-text-secondary">
				{title}
			</p>
			<ul aria-labelledby={labelId} className="m-0 list-none rounded-md border border-border p-0">
				{children}
			</ul>
		</section>
	);
}

function CompactBlockerList({ view }: { view: DeleteBlockersView }) {
	const t = useTranslations("overview.deletion");
	const orgSlug = useActiveOrgSlug();
	const groups = new Map<string, DeleteBlocker[]>();
	for (const b of view.blockers) {
		const key = b.kind === "environment" ? b.projectName : t("groupRunners");
		groups.set(key, [...(groups.get(key) ?? []), b]);
	}
	return (
		<div className="grid gap-3">
			{[...groups.entries()].map(([title, items]) => (
				<BlockerGroup key={title} title={title}>
						{items.map((b) => {
							const badge = b.kind === "environment" ? envLifecycleBadge(b.status) : null;
							return (
								<li
									key={b.kind === "environment" ? b.environmentId : b.runnerId}
									data-list-item
									className="flex items-center justify-between gap-3 border-b border-border px-3 py-2 last:border-b-0"
								>
									<div className="flex min-w-0 items-center gap-2">
										<span className="min-w-0 wrap-anywhere font-mono text-ui-md text-foreground">
											{b.kind === "environment" ? b.environmentName : b.runnerName}
										</span>
										{badge && b.kind === "environment" ? (
											<StatusBadge status={b.status} tier={badge.tier} label={badge.label} />
										) : null}
									</div>
									{b.kind === "environment" && b.projectSlug ? (
										<Button
											size="xs"
											variant="outline"
											nativeButton={false}
											render={<Link href={envHref(orgSlug, b.projectSlug, b.environmentId)} />}
										>
											{t("openEnvironment")}
										</Button>
									) : b.kind === "runner" ? (
										<Button
											size="xs"
											variant="outline"
											nativeButton={false}
											render={<Link href={globalHref(orgSlug, "runners")} />}
										>
											{t("openRunners")}
										</Button>
									) : null}
								</li>
							);
						})}
				</BlockerGroup>
			))}
		</div>
	);
}

/** What the release dialog releases for blocker `b`. */
function releaseTarget(b: DeleteBlocker): ReleaseTarget {
	return b.kind === "environment"
		? { kind: "environment", projectId: b.projectId, environmentId: b.environmentId, ref: b.ref }
		: { kind: "runner", runnerId: b.runnerId, ref: b.runnerName };
}

/** What {@link useDeleteBlockers} answers. */
export interface DeleteBlockersState {
	/** What the dialog renders between its description and its confirmation; null when nothing is to be said. */
	gate: ReactNode;
	/** True while the confirmation must stay off: loading, a failed read, or anything listed. */
	blocked: boolean;
	/** True once the list has loaded and holds at least one blocker. */
	listed: boolean;
	/** Environments in the loaded list (0 while loading). */
	environments: number;
	/** Deployed runners in the loaded list (0 while loading). */
	runners: number;
}

/** How a dialog shows its blockers. */
export interface DeleteBlockersOptions {
	/**
	 * The short list (settings General Δ10): name, status and one link per blocker, and nothing said
	 * when nothing blocks. The caller's description then carries the count and the rule.
	 */
	compact?: boolean;
}

/**
 * The blocker list for `target` while its dialog is `open`, as the gate a `ConfirmAction` renders,
 * and whether it still blocks. Loading and a failed read block too: the confirmation is enabled only
 * once the list has said, empty, that nothing blocks.
 */
export function useDeleteBlockers(
	target: DeleteBlockersTarget,
	open: boolean,
	noun: string,
	options: DeleteBlockersOptions = {},
): DeleteBlockersState {
	const t = useTranslations("overview.deletion");
	const blockers = useQuery({
		...orpc.deletion.blockers.queryOptions({ input: target }),
		enabled: open,
		refetchOnMount: "always",
	});
	const [releasing, setReleasing] = useState<DeleteBlocker | null>(null);

	if (blockers.isPending) {
		return {
			blocked: true,
			listed: false,
			environments: 0,
			runners: 0,
			gate: (
				<div className="grid gap-2" aria-busy="true">
					<Skeleton className="h-4 w-40" />
					<Skeleton className="h-12 w-full" />
				</div>
			),
		};
	}
	if (blockers.isError) {
		return {
			blocked: true,
			listed: false,
			environments: 0,
			runners: 0,
			gate: <p className="text-ui-sm text-destructive">{t("checkFailed", { noun })}</p>,
		};
	}
	const view = blockers.data;
	if (view.blockers.length === 0) {
		return {
			blocked: false,
			listed: false,
			environments: 0,
			runners: 0,
			gate: options.compact ? null : (
				<p className="text-ui-sm text-muted-foreground">
					{t("nothingBlocks", { noun })}
				</p>
			),
		};
	}
	const environments = view.blockers.filter((b) => b.kind === "environment").length;
	if (options.compact) {
		return {
			blocked: true,
			listed: true,
			environments,
			runners: view.blockers.length - environments,
			gate: <CompactBlockerList view={view} />,
		};
	}
	return {
		blocked: true,
		listed: true,
		environments,
		runners: view.blockers.length - environments,
		gate: (
			<>
				<BlockerList
					view={view}
					grouped={target.kind === "organization" || target.kind === "cloud_account"}
					onRelease={setReleasing}
				/>
				{releasing ? (
					<ReleaseDialog
						open
						onOpenChange={(next) => {
							if (!next) setReleasing(null);
						}}
						target={releaseTarget(releasing)}
						resources={releasing.resources}
					/>
				) : null}
			</>
		),
	};
}
