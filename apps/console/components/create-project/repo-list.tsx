"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { Plus } from "lucide-react";
import { useState } from "react";

import type { Repository } from "@/app/server/actions/git/types";
import { startRepoScan } from "@/app/server/actions/scanner";
import { RepositorySelector } from "@/components/repository-selector";
import type { ActionResult, FieldErrors } from "@/lib/actions/result";
import { useActionMutation } from "@/lib/actions/use-action-mutation";
import type { GitProviderAvailability } from "@/lib/connectors/git-providers";
import type { ProposalChangeset } from "@/lib/proposals/contract";
import { orpc } from "@/lib/rpc/client";
import { Button } from "@repo/ui/button";
import { StatusBadge } from "@repo/ui/status-badge";

import type { ImportedRepo } from "./create-project.wizard";
import { type RepoScan, useLinkedGitProviders } from "./use-create-project-reads";

/** What a scan costs, said where a repository is added. */
const SCAN_COST = "Adding one scans it. Each scan uses AI credits.";

/** `owner/repo` from a repository URL, or the URL itself when it does not parse. */
export function repoLabel(url: string): string {
	try {
		return new URL(url).pathname.replace(/^\/+|\.git$/g, "");
	} catch {
		return url;
	}
}

/** A row's repository in words: its `owner/repo`, or what is known when only its scan is. */
export function rowLabel(repo: ImportedRepo): string {
	return repo.repoUrl ? repoLabel(repo.repoUrl) : "A scanned repository";
}

/** The reads a new scan changes: the shell's job feed and the jobs lists. */
function scanChangedKeys() {
	return [orpc.workspace.recentJobs.key(), orpc.workspace.jobs.key(), orpc.jobs.page.key()];
}

/** A scan to start again for a row whose scan failed, and the job it replaces. */
interface RescanVariables {
	readonly repo: ImportedRepo;
}

/** The badge and the sentence for one row's scan. */
function RowState({ scan }: { scan: RepoScan }) {
	switch (scan.status) {
		case "SCANNING":
			return <StatusBadge status="Scanning" tier="pending" />;
		case "SCANNED":
			return <StatusBadge status="Scanned" tier="active" />;
		case "FAILED":
		case "NOT_FOUND":
			return <StatusBadge status="Failed" tier="failed" />;
		case "ERROR":
			return <StatusBadge status="Unknown" tier="idle" />;
	}
}

/** The line under a row's name: what its scan is doing, in a sentence. */
function rowDetail(scan: RepoScan): string {
	switch (scan.status) {
		case "SCANNING":
			return "Usually under a minute.";
		case "SCANNED":
			return "Scanned.";
		case "FAILED":
			return `The scan did not finish (${scan.jobStatus.toLowerCase()}).`;
		case "NOT_FOUND":
			return "That scan was not found. Remove it and add the repository again.";
		case "ERROR":
			return "We could not check on this scan.";
	}
}

/** One component of the merged proposal, in words: `Database · main`, or the bare kind. */
function changeLabel(componentType: string, key: string): string {
	const name = key.startsWith(`${componentType}:`) ? key.slice(componentType.length + 1) : "";
	const kind = componentType.replace(/_/g, " ");
	const word = kind.charAt(0).toUpperCase() + kind.slice(1);
	return name ? `${word} · ${name}` : word;
}

interface RepoListProps {
	/** The repositories added so far, in the order they were added. */
	repos: readonly ImportedRepo[];
	/** Each row's scan, by job id. */
	scans: ReadonlyMap<string, RepoScan>;
	/** The merged proposal's changes, once every scan has finished; null until then. */
	merged: ProposalChangeset | null;
	/** A repository was added and its scan started. */
	onAdd: (repo: ImportedRepo) => void;
	/** Drops a row. Its scan is not cancelled; this project just stops reading it. */
	onRemove: (scanJobId: string) => void;
	/** A failed row was scanned again: the job that replaces its old one. */
	onRescanned: (previousJobId: string, nextJobId: string) => void;
	/** Re-asks a status read that failed. */
	onRetryRead: (scanJobId: string) => void;
	/** Creates an empty project instead (offered only when every row failed). */
	onCreateWithoutScan: () => void;
	/** Which git providers this instance can link (server-computed). */
	providerAvailability: GitProviderAvailability;
	/** True while a create is in flight: nothing here can be pressed. */
	pending: boolean;
}

/**
 * The "Import a repository" starting point, as a LIST (GIT-A2): one project, designed from every
 * repository in it. Picking a repository adds it and starts its scan (`startRepoScan`) in the same
 * action, so a second repository is one pick, not two clicks. Each row follows its own scan; a failed
 * one can be scanned again or removed. Once all are scanned the merged proposal's components are
 * listed once — a database two repositories both need appears once.
 *
 * A scan the server refuses before it starts (too large, the plan's daily scan limit, AI credits, no
 * access) is said under the picker in the server's own words, and nothing is added. "Already added"
 * is the one refusal decided here.
 */
export function RepoList({
	repos,
	scans,
	merged,
	onAdd,
	onRemove,
	onRescanned,
	onRetryRead,
	onCreateWithoutScan,
	providerAvailability,
	pending,
}: RepoListProps) {
	const linked = useLinkedGitProviders();
	const [picked, setPicked] = useState<string | undefined>(undefined);
	const [refusal, setRefusal] = useState<string | null>(null);

	const refusalTarget = {
		target: {
			applyFieldErrors: (fields: FieldErrors, summary?: string) =>
				setRefusal(fields.repoUrl?.[0] ?? summary ?? "This repository cannot be scanned."),
		},
	};

	// The scan through the mutation contract: pending state, a double-submit guard, and a refusal the
	// row can say (an AI budget, a job quota, a repository too large) instead of a toast.
	const add = useActionMutation(startRepoScan, {
		invalidates: scanChangedKeys(),
		form: refusalTarget,
		onEntitlement: (_feature, message) => setRefusal(message),
		onSuccess: ({ jobId }, variables) => {
			setPicked(undefined);
			onAdd({ repoUrl: variables.repoUrl, ref: variables.ref ?? "", scanJobId: jobId });
		},
	});

	/** Starts a new scan of a failed row's repository. */
	const rescanAction = ({ repo }: RescanVariables): Promise<ActionResult<{ jobId: string }>> =>
		startRepoScan({ repoUrl: repo.repoUrl, ...(repo.ref ? { ref: repo.ref } : {}) });
	const rescan = useActionMutation(rescanAction, {
		invalidates: scanChangedKeys(),
		form: refusalTarget,
		onEntitlement: (_feature, message) => setRefusal(message),
		onSuccess: ({ jobId }, { repo }) => onRescanned(repo.scanJobId, jobId),
	});

	/** A repository was picked: refused here when it is already in the list, else added and scanned. */
	const onRepositorySelect = (repository: Repository) => {
		if (add.isPending) return;
		const ref = repository.default_branch || "";
		setRefusal(null);
		if (repos.some((r) => r.repoUrl === repository.url && r.ref === ref)) {
			setRefusal(
				`Already added. ${repoLabel(repository.url)}${ref ? ` on ${ref}` : ""} is in this project.`,
			);
			return;
		}
		add.mutate({ repoUrl: repository.url, ...(ref ? { ref } : {}) });
	};

	const everyFailed =
		repos.length > 0 &&
		repos.every((r) => {
			const status = scans.get(r.scanJobId)?.status;
			return status === "FAILED" || status === "NOT_FOUND";
		});
	const components = merged?.changes.filter((c) => c.op !== "DELETE") ?? [];

	return (
		<div className="border border-border bg-card" data-testid="repo-list">
			<div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
				<span className="vx-eyebrow text-muted-foreground">Repositories</span>
				<span className="text-ui-xs text-muted-foreground">One project, designed from all of them.</span>
			</div>

			{repos.length > 0 ? (
				<ul aria-label="Repositories" className="border-t border-border">
					{repos.map((repo) => {
						const scan: RepoScan = scans.get(repo.scanJobId) ?? { status: "SCANNING", jobStatus: null };
						const label = rowLabel(repo);
						const failed = scan.status === "FAILED";
						return (
							<li
								key={repo.scanJobId}
								data-list-item=""
								className="flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-border px-3 py-2.5 first:border-t-0"
							>
								<span className="w-24 shrink-0">
									<RowState scan={scan} />
								</span>
								<span className="min-w-0 truncate font-mono text-ui-md text-foreground">{label}</span>
								<span className="font-mono text-ui-xs text-muted-foreground">{repo.ref || "default branch"}</span>
								<span
									role={failed || scan.status === "NOT_FOUND" ? "alert" : undefined}
									className="min-w-0 basis-full text-ui-xs text-muted-foreground sm:flex-1 sm:basis-auto"
								>
									{rowDetail(scan)}
								</span>
								<span className="ml-auto flex items-center gap-1">
									{failed && repo.repoUrl ? (
										<Button
											type="button"
											variant="outline"
											size="sm"
											disabled={pending}
											pending={rescan.isPending && rescan.variables?.repo.scanJobId === repo.scanJobId}
											onClick={() => {
												setRefusal(null);
												rescan.mutate({ repo });
											}}
										>
											Scan again
										</Button>
									) : null}
									{scan.status === "ERROR" ? (
										<Button type="button" variant="outline" size="sm" onClick={() => onRetryRead(repo.scanJobId)}>
											Try again
										</Button>
									) : null}
									<Button
										type="button"
										variant="ghost"
										size="sm"
										disabled={pending}
										aria-label={`Remove ${label}`}
										onClick={() => onRemove(repo.scanJobId)}
									>
										Remove
									</Button>
								</span>
							</li>
						);
					})}
				</ul>
			) : null}

			{components.length > 0 ? (
				<div className="space-y-2 border-t border-border px-3 py-2.5">
					<p className="text-ui-xs text-muted-foreground">
						One design from {repos.length === 1 ? "this repository" : "these repositories"}. It opens in
						Architecture as proposed changes to review; nothing is provisioned.
					</p>
					<ul aria-label="Proposed components" className="flex flex-wrap gap-1.5">
						{components.map((change) => (
							<li key={change.key} className="border border-border px-2 py-1 text-ui-xs text-foreground">
								{changeLabel(change.component_type, change.key)}
							</li>
						))}
					</ul>
				</div>
			) : null}

			<div className="space-y-2 border-t border-border px-3 py-2.5">
				<RepositorySelector
					value={picked}
					onChange={(value) => setPicked(value || undefined)}
					onRepositorySelect={onRepositorySelect}
					label=""
					placeholder={repos.length === 0 ? "Select a repository to import…" : "Add a repository…"}
					providerAvailability={providerAvailability}
					linkedProviders={linked.data}
				/>
				{add.isPending ? (
					<p role="status" className="flex items-center gap-2 text-ui-xs text-muted-foreground">
						<Plus aria-hidden="true" className="size-3.5" />
						Adding {picked ? repoLabel(picked) : "the repository"} and starting its scan.
					</p>
				) : refusal ? (
					<p role="alert" className="text-ui-sm text-foreground">
						{refusal}
					</p>
				) : (
					<p className="text-ui-xs text-muted-foreground">
						{repos.length === 0
							? "Picking a repository adds it here and scans it. Add as many as make up the project: services, a web front end, workers."
							: SCAN_COST}
					</p>
				)}
				{everyFailed ? (
					<Button type="button" variant="outline" size="sm" onClick={onCreateWithoutScan} disabled={pending}>
						Create without the scans
					</Button>
				) : null}
			</div>
		</div>
	);
}
