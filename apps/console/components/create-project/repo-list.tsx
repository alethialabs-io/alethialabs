"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { useTranslations } from "next-intl";
import { Plus } from "lucide-react";
import Link from "next/link";
import { useEffect, useState } from "react";
import { formatDuration } from "@repo/format";
import { ConnectorIcon } from "@/components/connectors/connector-icon";
import { useFormatLocale } from "@/components/i18n/primitive-words";

import { startRepoScan } from "@/app/server/actions/scanner";
import type { ActionResult, FieldErrors } from "@/lib/actions/result";
import { useActionMutation } from "@/lib/actions/use-action-mutation";
import type { GitProviderAvailability } from "@/lib/connectors/git-providers";
import { orpc } from "@/lib/rpc/client";
import { Button } from "@repo/ui/button";
import { StatusBadge } from "@repo/ui/status-badge";
import type { ScanAllowance } from "@/lib/scanner/scan-limits";

import type { ImportedRepo } from "./create-project.wizard";
import { type FoundPricing, type FoundRow, FoundTable } from "./found-table";
import { RepoPicker } from "./repo-picker";
import { type RepoScan, useLinkedGitProviders } from "./use-create-project-reads";

/** `owner/repo` from a repository URL, or the URL itself when it does not parse. */
export function repoLabel(url: string): string {
	try {
		return new URL(url).pathname.replace(/^\/+|\.git$/g, "");
	} catch {
		return url;
	}
}

/**
 * A row's repository URL: the one it was added with, else the one its scan names. A row a `?scan=`
 * link handed the screen starts with no URL; its status read says which repository the scan is of, so
 * a failed one can still be named and scanned again. Empty when neither knows.
 */
export function rowRepoUrl(repo: ImportedRepo, scan: RepoScan | undefined): string {
	if (repo.repoUrl) return repo.repoUrl;
	return scan && "repoUrl" in scan && scan.repoUrl ? scan.repoUrl : "";
}

/** A row's branch: the one it was added with, else the one its scan names; empty for the default. */
export function rowRef(repo: ImportedRepo, scan: RepoScan | undefined): string {
	if (repo.repoUrl) return repo.ref;
	return scan && "ref" in scan && scan.ref ? scan.ref : "";
}

/**
 * A row's repository in words: its `owner/repo`, or `unnamed` (the caller's "a scanned repository",
 * in the interface language) when neither the row nor its scan names it.
 */
export function rowLabel(repo: ImportedRepo, unnamed: string, scan?: RepoScan): string {
	const url = rowRepoUrl(repo, scan);
	return url ? repoLabel(url) : unnamed;
}

/** The git host's mark for a repository URL: GitHub's, GitLab's or Bitbucket's; null for another host. */
export function hostMark(url: string): { src: string; name: string } | null {
	let host = "";
	try {
		host = new URL(url).hostname.toLowerCase();
	} catch {
		return null;
	}
	if (host === "github.com") return { src: "/icons/github/GitHub_Invertocat_Black.png", name: "GitHub" };
	if (host === "gitlab.com") return { src: "/icons/gitlab/gitlab-32x32.png", name: "GitLab" };
	if (host === "bitbucket.org") return { src: "/icons/bitbucket/bitbucket-tile-light.svg", name: "Bitbucket" };
	return null;
}

/** The reads a new scan changes: the shell's job feed and the jobs lists. */
function scanChangedKeys() {
	return [orpc.workspace.recentJobs.key(), orpc.workspace.jobs.key(), orpc.jobs.page.key()];
}

/** A scan to start again for a row whose scan failed, and the job it replaces. */
interface RescanVariables {
	readonly repo: ImportedRepo;
}

/** A scan running longer than this is slow, and its row says the person can leave. */
export const SLOW_SCAN_MS = 120_000;

/** Whether a finished scan found nothing deployable: a row that says so, not "Scanned". */
function foundNothing(scan: RepoScan): boolean {
	return scan.status === "SCANNED" && scan.found === 0;
}

/** The badge for one row's scan. */
function RowState({ scan }: { scan: RepoScan }) {
	const t = useTranslations("projects.create.repos.badge");
	switch (scan.status) {
		case "SCANNING":
			return <StatusBadge status={t("scanning")} tier="pending" />;
		case "SCANNED":
			return foundNothing(scan) ? (
				<StatusBadge status={t("nothing")} tier="idle" />
			) : (
				<StatusBadge status={t("scanned")} tier="active" />
			);
		case "FAILED":
		case "NOT_FOUND":
			return <StatusBadge status={t("failed")} tier="failed" />;
		case "ERROR":
			return <StatusBadge status={t("unknown")} tier="idle" />;
	}
}

type ReposT = ReturnType<typeof useTranslations<"projects.create.repos">>;

/** The ms a running scan has run at `now`, or null when its start is not known. */
export function scanElapsedMs(scan: RepoScan, now: number): number | null {
	if (scan.status !== "SCANNING" || !scan.startedAt) return null;
	const started = Date.parse(scan.startedAt);
	return Number.isFinite(started) ? Math.max(0, now - started) : null;
}

/** "under services/api, services/web and services/worker": the paths, joined the way the locale lists them. */
function listPaths(paths: readonly string[], locale: string): string {
	return new Intl.ListFormat(locale, { style: "long", type: "conjunction" }).format(paths);
}

/** The line under a row's name: what its scan is doing, in a sentence. */
function RowDetail({
	scan,
	now,
	orgSlug,
	proposed,
}: {
	scan: RepoScan;
	now: number;
	orgSlug: string;
	/** The components the proposal shows for this row's scan, when the table is this row's alone. */
	proposed: number | null;
}) {
	const t: ReposT = useTranslations("projects.create.repos");
	const locale = useFormatLocale();
	switch (scan.status) {
		case "SCANNING": {
			const elapsed = scanElapsedMs(scan, now);
			if (elapsed === null) return t("detail.scanning");
			const words = formatDuration(elapsed, locale);
			if (elapsed < SLOW_SCAN_MS) return t("detail.running", { elapsed: words });
			return t.rich("detail.slow", {
				elapsed: words,
				jobs: (chunks) => (
					<Link href={`/${orgSlug}/~/jobs`} className="text-foreground underline underline-offset-2">
						{chunks}
					</Link>
				),
			});
		}
		case "SCANNED":
			if (foundNothing(scan)) return t("detail.nothing");
			if (scan.services && scan.services.length >= 2) {
				return t("detail.monorepo", { count: scan.services.length, paths: listPaths(scan.services, locale) });
			}
			if (typeof scan.seconds !== "number") {
				return proposed === null ? t("detail.scanned") : t("detail.scannedProposed", { count: proposed });
			}
			return proposed === null
				? t("detail.scannedIn", { elapsed: formatDuration(scan.seconds * 1000, locale) })
				: t("detail.scannedInProposed", { elapsed: formatDuration(scan.seconds * 1000, locale), count: proposed });
		case "FAILED":
			if (scan.reason) return t("detail.stopped", { reason: scan.reason.replace(/[.\s]+$/, "") });
			// A job that SUCCEEDED but left no result is a failed scan too; "did not finish (success)"
			// would contradict itself.
			return scan.jobStatus === "SUCCESS"
				? t("detail.noResult")
				: t("detail.failed", { status: scan.jobStatus.toLowerCase() });
		case "NOT_FOUND":
			return t("detail.notFound");
		case "ERROR":
			return t("detail.error");
	}
}

/** The time now, ticking once a second while `active`: a running row's elapsed time follows it. */
function useSecondTick(active: boolean): number {
	const [now, setNow] = useState(() => Date.now());
	useEffect(() => {
		if (!active) return;
		const timer = setInterval(() => setNow(Date.now()), 1000);
		return () => clearInterval(timer);
	}, [active]);
	return now;
}

interface RepoListProps {
	/** The repositories added so far, in the order they were added. */
	repos: readonly ImportedRepo[];
	/** Each row's scan, by job id. */
	scans: ReadonlyMap<string, RepoScan>;
	/** What Create starts with, once every scan has finished and proposed something; null until then. */
	found: { rows: readonly FoundRow[]; pricing: FoundPricing } | null;
	/** A repository was added and its scan started. */
	onAdd: (repo: ImportedRepo) => void;
	/** Drops a row. Its scan is not cancelled; this project just stops reading it. */
	onRemove: (scanJobId: string) => void;
	/**
	 * A failed row was scanned again: the job that replaces its old one, and the repository it scans
	 * (which a row from a `?scan=` link learns only from its scan).
	 */
	onRescanned: (previousJobId: string, nextJobId: string, repo: { repoUrl: string; ref: string }) => void;
	/** Re-asks a status read that failed. */
	onRetryRead: (scanJobId: string) => void;
	/** Creates an empty project instead (offered only when every row failed). */
	onCreateWithoutScan: () => void;
	/** Which git providers this instance can link (server-computed). */
	providerAvailability: GitProviderAvailability;
	/** True while a create is in flight: nothing here can be pressed. */
	pending: boolean;
	/** The Hobby scans left today, as the page read them; `null` when they are not counted. */
	scanAllowance: ScanAllowance | null;
	/** Switches the start to a template (offered when no scans are left). */
	onUseTemplate: () => void;
	/** The organization's address, for the link to its jobs. */
	orgSlug: string;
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
	found,
	onAdd,
	onRemove,
	onRescanned,
	onRetryRead,
	onCreateWithoutScan,
	providerAvailability,
	pending,
	scanAllowance,
	onUseTemplate,
	orgSlug,
}: RepoListProps) {
	const t = useTranslations("projects.create.repos");
	const linked = useLinkedGitProviders();
	const now = useSecondTick(repos.some((r) => scans.get(r.scanJobId)?.status === "SCANNING"));
	const [picked, setPicked] = useState<string | undefined>(undefined);
	// Once a repository is in, the list closes to its rows and "Add another repository" opens it again.
	const [adding, setAdding] = useState(false);
	const [refusal, setRefusal] = useState<string | null>(null);
	// Scans started from this page since it read the allowance: the count goes down as they start.
	const [started, setStarted] = useState(0);
	const allowance =
		scanAllowance === null ? null : { ...scanAllowance, left: Math.max(0, scanAllowance.left - started) };

	const refusalTarget = {
		target: {
			applyFieldErrors: (fields: FieldErrors, summary?: string) =>
				setRefusal(fields.repoUrl?.[0] ?? summary ?? t("cannotScan")),
		},
	};

	// The scan through the mutation contract: pending state, a double-submit guard, and a refusal the
	// row can say (an AI budget, a job quota, a repository too large) instead of a toast.
	const add = useActionMutation(startRepoScan, {
		outcome: { on: "screen" },
		invalidates: scanChangedKeys(),
		form: refusalTarget,
		onEntitlement: (_feature, message) => setRefusal(message),
		onSuccess: ({ jobId }, variables) => {
			setPicked(undefined);
			setAdding(false);
			setStarted((n) => n + 1);
			onAdd({ repoUrl: variables.repoUrl, ref: variables.ref ?? "", scanJobId: jobId });
		},
	});

	/** Starts a new scan of a failed row's repository. */
	const rescanAction = ({ repo }: RescanVariables): Promise<ActionResult<{ jobId: string }>> =>
		startRepoScan({ repoUrl: repo.repoUrl, ...(repo.ref ? { ref: repo.ref } : {}) });
	const rescan = useActionMutation(rescanAction, {
		outcome: { on: "screen" },
		invalidates: scanChangedKeys(),
		form: refusalTarget,
		onEntitlement: (_feature, message) => setRefusal(message),
		onSuccess: ({ jobId }, { repo }) => {
			setStarted((n) => n + 1);
			onRescanned(repo.scanJobId, jobId, { repoUrl: repo.repoUrl, ref: repo.ref });
		},
	});

	/** Adds a repository and starts its scan; refused here when it is already in the list. */
	const addRepository = (url: string, ref: string) => {
		if (add.isPending) return;
		setRefusal(null);
		if (repos.some((r) => r.repoUrl === url && r.ref === ref)) {
			setRefusal(
				ref
					? t("alreadyAddedOnRef", { repo: repoLabel(url), ref })
					: t("alreadyAdded", { repo: repoLabel(url) }),
			);
			return;
		}
		setPicked(url);
		add.mutate({ repoUrl: url, ...(ref ? { ref } : {}) });
	};

	const everyFailed =
		repos.length > 0 &&
		repos.every((r) => {
			const status = scans.get(r.scanJobId)?.status;
			return status === "FAILED" || status === "NOT_FOUND";
		});

	const pickerOpen = repos.length === 0 || adding;
	// One repository's table is that repository's: its row says how many components it proposed. With
	// several, the merged table counts them once (a database two of them need is one row).
	const proposed = repos.length === 1 && found ? found.rows.length : null;

	return (
		<div className="space-y-3" data-testid="repo-list">
			{repos.length > 0 ? (
				<div className="border border-border bg-card">
				<ul aria-label={t("heading")}>
					{repos.map((repo) => {
						const scan: RepoScan = scans.get(repo.scanJobId) ?? { status: "SCANNING", jobStatus: null };
						const label = rowLabel(repo, t("unnamed"), scan);
						const repoUrl = rowRepoUrl(repo, scan);
						const ref = rowRef(repo, scan);
						const failed = scan.status === "FAILED";
						const mark = repoUrl ? hostMark(repoUrl) : null;
						return (
							<li
								key={repo.scanJobId}
								data-list-item=""
								className="flex min-h-12 items-start gap-3 border-t border-border px-3 py-2 first:border-t-0"
							>
								<span className="mt-0.5 flex size-5 shrink-0 items-center justify-center">
									{mark ? <ConnectorIcon src={mark.src} name={mark.name} size={18} /> : null}
								</span>
								<span className="flex min-w-0 flex-1 flex-col gap-1">
									<span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
										<span className="min-w-0 truncate font-mono text-ui-md text-foreground">{label}</span>
										<span className="font-mono text-ui-sm text-muted-foreground">{ref || t("defaultBranch")}</span>
										<RowState scan={scan} />
									</span>
									<span
										role={failed || scan.status === "NOT_FOUND" ? "alert" : undefined}
										className="text-ui-sm text-muted-foreground"
									>
										<RowDetail scan={scan} now={now} orgSlug={orgSlug} proposed={proposed} />
									</span>
								</span>
								<span className="flex shrink-0 items-center gap-1">
									{failed && repoUrl ? (
										<Button
											type="button"
											variant="outline"
											size="sm"
											disabled={pending}
											pending={rescan.isPending && rescan.variables?.repo.scanJobId === repo.scanJobId}
											onClick={() => {
												setRefusal(null);
												rescan.mutate({ repo: { ...repo, repoUrl, ref } });
											}}
										>
											{t("scanAgain")}
										</Button>
									) : null}
									{scan.status === "ERROR" ? (
										<Button type="button" variant="outline" size="sm" onClick={() => onRetryRead(repo.scanJobId)}>
											{t("tryAgain")}
										</Button>
									) : null}
									<Button
										type="button"
										variant="ghost"
										size="sm"
										disabled={pending}
										aria-label={t("removeLabel", { repo: label })}
										onClick={() => onRemove(repo.scanJobId)}
									>
										{t("remove")}
									</Button>
								</span>
							</li>
						);
					})}
				</ul>
				{found && found.rows.length > 0 ? (
					<div className="border-t border-border">
						<FoundTable rows={found.rows} pricing={found.pricing} />
					</div>
				) : null}
				{pickerOpen ? null : (
					<div className="flex min-h-12 flex-wrap items-center justify-between gap-x-4 gap-y-1 border-t border-border px-3 py-2">
						<Button type="button" variant="ghost" size="sm" disabled={pending} onClick={() => setAdding(true)}>
							<Plus aria-hidden="true" />
							{t("addAnother")}
						</Button>
						{found && found.rows.length > 0 ? (
							<span className="text-ui-sm text-muted-foreground">{t("found.note")}</span>
						) : null}
					</div>
				)}
				</div>
			) : null}

			<div className="space-y-2">
				{pickerOpen ? (
					<RepoPicker
						providerAvailability={providerAvailability}
						linkedProviders={linked.data}
						onImport={addRepository}
						onManualAdd={(url) => addRepository(url, "")}
						allowance={allowance}
						onUseTemplate={onUseTemplate}
						busy={pending || add.isPending}
					/>
				) : null}
				{add.isPending ? (
					<p role="status" className="flex items-center gap-2 text-ui-sm text-muted-foreground">
						<Plus aria-hidden="true" className="size-3.5" />
						{picked ? t("adding", { repo: repoLabel(picked) }) : t("addingUnnamed")}
					</p>
				) : refusal ? (
					<p role="alert" className="text-ui-sm text-foreground">
						{refusal}
					</p>
				) : null}
				{everyFailed ? (
					<Button type="button" variant="outline" size="sm" onClick={onCreateWithoutScan} disabled={pending}>
						{t("createWithoutScans")}
					</Button>
				) : null}
			</div>
		</div>
	);
}
