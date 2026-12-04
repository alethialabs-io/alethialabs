// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

"use client";

// What blocks a delete, inside the delete's own confirmation (CON-L14, #6927; canvas signed off
// 2026-12-04). Every delete of a project, an environment, an organization and a cloud account opens
// on this list; the typed name and the Delete button stay disabled until it is empty, and the server
// asks the same list again on confirm. One row per blocker, each with the resolutions the reader may
// actually use — release here, destroy or wait where the environment lives — and a sentence saying
// why the others are not offered.

import { StatusBadge } from "@repo/ui/status-badge";
import { Button } from "@repo/ui/button";
import { SectionHeading } from "@repo/ui/section-heading";
import { Skeleton } from "@repo/ui/skeleton";
import { useQuery } from "@tanstack/react-query";
import Link from "next/link";
import { type ReactNode, useState } from "react";
import { envLifecycleBadge } from "@/components/environments/environment-status";
import type { DeleteBlocker, EnvironmentBlocker } from "@/lib/deletion/blockers";
import { envHref, globalHref } from "@/lib/routing";
import { orpc } from "@/lib/rpc/client";
import type { BlockerPermissions, DeleteBlockersView } from "@/lib/rpc/procedures/deletion";
import { useActiveOrgSlug } from "@/lib/stores/use-workspace-store";
import { ReleaseDialog } from "./release-dialog";

/** The delete a list is for, as the read router takes it. */
export type DeleteBlockersTarget =
	| { kind: "project"; projectId: string }
	| { kind: "environment"; projectId: string; environmentId: string }
	| { kind: "organization" }
	| { kind: "cloud_account"; cloudIdentityId: string };

/** `n resources`, singular for one. */
function resourcesLabel(n: number): string {
	return n === 1 ? "1 resource" : `${n} resources`;
}

/** The line under a blocker's name: its status and what its state holds. */
function blockerFacts(b: DeleteBlocker): string {
	if (b.kind === "runner") {
		return b.resources === null ? "Runner deployed by Alethia" : `Runner deployed by Alethia · ${resourcesLabel(b.resources)}`;
	}
	if (b.resolve.includes("wait")) return "A job is running on it";
	if (b.resources === null) return "Its state could not be counted";
	return b.status === "ACTIVE" ? resourcesLabel(b.resources) : `${resourcesLabel(b.resources)} in state`;
}

/** Why a blocker blocks, in the canvas's words. */
function blockerReason(b: DeleteBlocker): string {
	if (b.kind === "runner") {
		return "Alethia deployed this runner and holds its state. Destroy it from Runners first.";
	}
	if (b.resolve.includes("wait")) {
		return "It cannot be released or destroyed until the job finishes. Wait for it, or cancel it from the job.";
	}
	switch (b.status) {
		case "ACTIVE":
			return "This environment is running in your cloud. Deleting would leave it there with nothing in Alethia that names it.";
		case "FAILED":
			return "The last job failed after creating resources, so something is probably still running. If a destroy keeps failing, release it and clean up in your cloud.";
		default:
			return "A plan set it back to draft, but its state still lists running resources.";
	}
}

/** The sentence for a reader who cannot use every resolution a blocker offers. */
function permissionHint(b: EnvironmentBlocker, may: BlockerPermissions | undefined): string | null {
	if (b.resolve.includes("wait")) return null;
	if (!may?.destroy && !may?.release) {
		return `You can see what blocks this delete. Destroying or releasing ${b.environmentName} needs permissions your role does not have.`;
	}
	if (b.resolve.includes("release") && !may?.release) {
		return `Releasing needs the Release environments permission on ${b.projectName}. Owners have it, and an owner can grant it through a custom role.`;
	}
	return null;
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
	onRelease: (b: EnvironmentBlocker) => void;
}) {
	const env = blocker.kind === "environment" ? blocker : null;
	const badge = env ? envLifecycleBadge(env.status) : null;
	const hint = env ? permissionHint(env, may) : null;
	return (
		<li data-list-item className="grid gap-1.5 border-b border-border py-3 last:border-b-0">
			<div className="flex flex-wrap items-center gap-2">
				<span className="font-mono text-ui-md text-foreground">{blocker.ref}</span>
				{badge ? <StatusBadge status={env?.status ?? ""} tier={badge.tier} label={badge.label} /> : null}
				<span className="text-ui-sm text-muted-foreground">{blockerFacts(blocker)}</span>
			</div>
			<p className="text-ui-sm text-muted-foreground">{blockerReason(blocker)}</p>
			{hint ? <p className="text-ui-sm text-muted-foreground">{hint}</p> : null}
			<div className="flex flex-wrap gap-2">
				{env && env.resolve.includes("release") && may?.release ? (
					<Button type="button" size="sm" variant="outline" onClick={() => onRelease(env)}>
						Release {env.environmentName}
					</Button>
				) : null}
				{env && env.projectSlug ? (
					<Button
						size="sm"
						variant="ghost"
						nativeButton={false}
						render={<Link href={envHref(orgSlug, env.projectSlug, env.environmentId)} />}
					>
						{env.resolve.includes("wait") || !may?.destroy ? "Open environment" : `Destroy ${env.environmentName} from its page`}
					</Button>
				) : null}
				{blocker.kind === "runner" ? (
					<Button size="sm" variant="ghost" nativeButton={false} render={<Link href={globalHref(orgSlug, "runners")} />}>
						Open runners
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
	onRelease: (b: EnvironmentBlocker) => void;
}) {
	const orgSlug = useActiveOrgSlug();
	const groups = new Map<string, DeleteBlocker[]>();
	for (const b of view.blockers) {
		const key = b.kind === "environment" ? `Project ${b.projectName}` : "Runners deployed by Alethia";
		groups.set(key, [...(groups.get(key) ?? []), b]);
	}
	const row = (b: DeleteBlocker) => (
		<BlockerRow
			key={b.kind === "environment" ? b.environmentId : b.runnerId}
			blocker={b}
			may={b.kind === "environment" ? view.may[b.projectId] : undefined}
			orgSlug={orgSlug}
			onRelease={onRelease}
		/>
	);
	return (
		<section className="grid gap-2">
			<SectionHeading level={3} title="Resolve first" description="This list updates as each one resolves." />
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
 * The blocker list for `target` while its dialog is `open`, as the gate a `ConfirmAction` renders,
 * and whether it still blocks. Loading and a failed read block too: the confirmation is enabled only
 * once the list has said, empty, that nothing blocks.
 */
export function useDeleteBlockers(
	target: DeleteBlockersTarget,
	open: boolean,
	noun: string,
): { gate: ReactNode; blocked: boolean } {
	const blockers = useQuery({
		...orpc.deletion.blockers.queryOptions({ input: target }),
		enabled: open,
		refetchOnMount: "always",
	});
	const [releasing, setReleasing] = useState<EnvironmentBlocker | null>(null);

	if (blockers.isPending) {
		return {
			blocked: true,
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
			gate: <p className="text-ui-sm text-destructive">Could not check what blocks this {noun}. Close this and try again.</p>,
		};
	}
	const view = blockers.data;
	if (view.blockers.length === 0) {
		return {
			blocked: false,
			gate: (
				<p className="text-ui-sm text-muted-foreground">
					Nothing blocks this. Nothing Alethia manages is left running in your cloud for this {noun}.
				</p>
			),
		};
	}
	return {
		blocked: true,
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
						projectId={releasing.projectId}
						environmentId={releasing.environmentId}
						environmentRef={releasing.ref}
						resources={releasing.resources}
					/>
				) : null}
			</>
		),
	};
}
