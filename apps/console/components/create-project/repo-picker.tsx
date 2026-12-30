"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { zodResolver } from "@hookform/resolvers/zod";
import { useQuery } from "@tanstack/react-query";
import { ArrowUpRight, CircleAlert, Clock, GitBranch, Link2, Lock, RotateCw, Search } from "lucide-react";
import { useTranslations } from "next-intl";
import { type ReactNode, useState } from "react";
import { useForm } from "react-hook-form";
import { z } from "zod";

import type { Repository } from "@/app/server/actions/git/types";
import { githubAppInstallHref } from "@/components/connectors/connectors-query";
import type { GitProviderAvailability } from "@/lib/connectors/git-providers";
import { orpc } from "@/lib/rpc/client";
import type { ScanAllowance } from "@/lib/scanner/scan-limits";
import { Button } from "@repo/ui/button";
import { EmptyState } from "@repo/ui/empty";
import { Input } from "@repo/ui/input";
import { Notice } from "@repo/ui/notice";
import { Skeleton } from "@repo/ui/skeleton";

/** A git provider the picker can list. */
export type PickerProvider = "github" | "gitlab" | "bitbucket";

const PROVIDERS: readonly PickerProvider[] = ["github", "gitlab", "bitbucket"];

/** The rows past which the list scrolls inside its card and ends with "End of list". */
const SCROLL_AFTER = 8;

/**
 * The providers the picker offers: GitHub when this instance offers GitHub sign-in or `linked` holds
 * "github" — which it does for a live installation of the org's app, and also for a person's own
 * linked GitHub login. Repositories always come from the app's installation, never a person's link;
 * when there is none the list says why (not installed, or no app on this console) and offers the
 * URL. GitLab or Bitbucket when the instance offers them and the person linked them.
 */
export function pickerProviders(
	availability: GitProviderAvailability,
	linked: readonly string[] | undefined,
): PickerProvider[] {
	const has = (p: PickerProvider) => (linked ?? []).includes(p);
	return PROVIDERS.filter((p) => (p === "github" ? availability.github || has("github") : availability[p] && has(p)));
}

/** The repositories whose `owner/name` contains the search, case-insensitively. */
export function matchRepositories(repositories: readonly Repository[], search: string): Repository[] {
	const needle = search.trim().toLowerCase();
	if (needle === "") return [...repositories];
	return repositories.filter((r) => r.full_name.toLowerCase().includes(needle));
}

/** Where an install started here returns to: this page, on the org's address. */
function installReturnPath(): string {
	const [, org = ""] = window.location.pathname.split("/");
	return `/${org}/~/new`;
}

interface RepoPickerProps {
	providerAvailability: GitProviderAvailability;
	/** The git providers the person linked; `undefined` while that read runs. */
	linkedProviders: readonly string[] | undefined;
	/** Import was pressed on a listed repository: scan it on its default branch. */
	onImport: (url: string, ref: string) => void;
	/** A repository URL was entered: scan it on its default branch. */
	onManualAdd: (url: string) => void;
	/** The Hobby scans left today; `null` when they are not counted. */
	allowance: ScanAllowance | null;
	/** Switches the start to a template, offered when no scans are left. */
	onUseTemplate: () => void;
	/** True while a scan is being started or a create is in flight: nothing can be imported. */
	busy: boolean;
}

/**
 * The repositories the org can import, inline on the page (CP-23..28): one card with the provider,
 * a search and "Enter a URL"; a row per repository with its own Import; and a footer that says how to
 * reach a missing repository and how many scans are left. Each way the list can be empty has its own
 * sentence and the one action that fills it.
 */
export function RepoPicker({
	providerAvailability,
	linkedProviders,
	onImport,
	onManualAdd,
	allowance,
	onUseTemplate,
	busy,
}: RepoPickerProps) {
	const t = useTranslations("projects.create.repos.picker");
	const providers = pickerProviders(providerAvailability, linkedProviders);
	const [chosen, setChosen] = useState<PickerProvider | null>(null);
	const provider = chosen !== null && providers.includes(chosen) ? chosen : (providers[0] ?? null);
	const [search, setSearch] = useState("");
	const [manual, setManual] = useState(false);

	const listing = useQuery({
		...orpc.projects.repositories.queryOptions({ input: { provider: provider ?? "github" } }),
		enabled: provider !== null,
		staleTime: 60_000,
	});

	const noScans = allowance !== null && allowance.left === 0;
	const enterUrl = (
		<Button type="button" variant="ghost" size="sm" onClick={() => setManual(true)}>
			<Link2 aria-hidden="true" />
			{t("enterUrl")}
		</Button>
	);
	const manualForm = manual ? (
		<ManualUrl
			onAdd={(url) => {
				setManual(false);
				onManualAdd(url);
			}}
			onCancel={() => setManual(false)}
			disabled={busy || noScans}
		/>
	) : null;

	const result = listing.data;
	const app = provider === "github" ? result?.githubApp : undefined;

	// Installation rows can outlive the App's credentials on this console: no list can come, so this
	// says what is missing and who fixes it, and offers the URL instead of a Retry that cannot work.
	if (provider === "github" && result?.notConfigured) {
		return (
			<div className="space-y-2">
				<EmptyState
					className="border border-border"
					icon={<CircleAlert aria-hidden="true" />}
					title={t("notConfigured.title")}
					description={t("notConfigured.description")}
					action={enterUrl}
				/>
				{manualForm}
			</div>
		);
	}

	if (provider === null || app?.kind === "not_installed") {
		return (
			<div className="space-y-2">
				<EmptyState
					className="border border-border"
					icon={<GitBranch aria-hidden="true" />}
					title={t("noApp.title")}
					description={t("noApp.description")}
					action={
						<div className="flex flex-wrap justify-center gap-2">
							{providerAvailability.github ? (
								<Button
									type="button"
									size="sm"
									onClick={() => window.location.assign(githubAppInstallHref(installReturnPath()))}
								>
									{t("noApp.install")}
								</Button>
							) : null}
							{enterUrl}
						</div>
					}
				/>
				{manualForm}
			</div>
		);
	}
	if (app?.kind === "pending_owner") {
		return (
			<div className="space-y-2">
				<EmptyState
					className="border border-border"
					icon={<Clock aria-hidden="true" />}
					title={app.accountLogin ? t("pending.title", { account: app.accountLogin }) : t("pending.titleUnnamed")}
					description={t("pending.description")}
					action={enterUrl}
				/>
				{manualForm}
			</div>
		);
	}

	const listed = result?.repositories ?? [];
	const rows = matchRepositories(listed, search);
	const failed = listing.isError || (result?.error !== undefined && listed.length === 0);
	const manageUrl = app?.manageUrl ?? null;

	let body: ReactNode;
	if (listing.isPending) {
		body = (
			<ul aria-busy="true" aria-label={t("loading")} className="divide-y divide-border">
				{[0, 1, 2, 3, 4, 5].map((i) => (
					<li key={i} className="flex min-h-12 items-center gap-3 px-3 py-2">
						<Skeleton className="size-4" />
						<span className="flex-1 space-y-1">
							<Skeleton className="h-3" style={{ width: `${40 - i * 3}%` }} />
							<Skeleton className="h-2.5 w-1/4" />
						</span>
						<Skeleton className="h-7 w-16" />
					</li>
				))}
			</ul>
		);
	} else if (failed) {
		body = (
			<div role="alert">
				<EmptyState
					icon={<CircleAlert aria-hidden="true" />}
					title={t("error.title")}
					description={t("error.description")}
					action={
						<Button type="button" variant="outline" size="sm" onClick={() => void listing.refetch()}>
							<RotateCw aria-hidden="true" />
							{t("error.retry")}
						</Button>
					}
				/>
			</div>
		);
	} else if (app?.kind === "no_access" || app?.kind === "suspended") {
		const account = app.accountLogin ?? "";
		body = (
			<EmptyState
				title={app.kind === "no_access" ? t("noAccess.title", { account }) : t("suspended.title", { account })}
				description={app.kind === "no_access" ? t("noAccess.description") : t("suspended.description")}
				action={
					manageUrl ? (
						<Button variant="outline" size="sm" nativeButton={false} render={<a href={manageUrl} target="_blank" rel="noreferrer" />}>
							{app.kind === "no_access" ? t("noAccess.choose") : t("suspended.open")}
							<ArrowUpRight aria-hidden="true" />
						</Button>
					) : undefined
				}
			/>
		);
	} else if (rows.length === 0) {
		body = (
			<EmptyState
				title={search.trim() ? t("noMatch.title", { search: search.trim() }) : t("none.title")}
				description={provider === "github" ? t("noMatch.githubOnly") : t("noMatch.description")}
				action={
					<div className="flex flex-wrap justify-center gap-2">
						{manageUrl ? (
							<Button variant="outline" size="sm" nativeButton={false} render={<a href={manageUrl} target="_blank" rel="noreferrer" />}>
								{t("adjustAccess")}
								<ArrowUpRight aria-hidden="true" />
							</Button>
						) : null}
						{enterUrl}
					</div>
				}
			/>
		);
	} else {
		body = (
			<ul
				aria-label={t("listLabel")}
				className={rows.length > SCROLL_AFTER ? "max-h-96 divide-y divide-border overflow-y-auto" : "divide-y divide-border"}
			>
				{rows.map((repo) => (
					<li key={`${repo.provider}:${repo.id}`} data-list-item="" className="flex min-h-12 items-center gap-3 px-3 py-2">
						<GitBranch aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
						<span className="flex min-w-0 flex-1 flex-col gap-1">
							<span className="flex items-center gap-2">
								<span className="truncate font-mono text-ui-md text-foreground">{repo.full_name}</span>
								{repo.private ? <Lock aria-label={t("private")} className="size-3 shrink-0 text-muted-foreground" /> : null}
							</span>
							<span className="block truncate text-ui-sm text-muted-foreground">{repo.default_branch}</span>
						</span>
						<Button
							type="button"
							size="sm"
							variant="outline"
							disabled={busy || noScans}
							title={noScans ? t("noScansTip") : undefined}
							aria-label={t("importLabel", { repo: repo.full_name })}
							onClick={() => onImport(repo.url, repo.default_branch || "")}
						>
							{t("import")}
						</Button>
					</li>
				))}
				{rows.length > SCROLL_AFTER ? (
					<li className="px-3 py-2 text-center text-ui-xs text-muted-foreground">{t("endOfList")}</li>
				) : null}
			</ul>
		);
	}

	return (
		<div className="space-y-2">
			<div className="border border-border bg-card" data-testid="repo-picker">
				<div className="flex flex-wrap items-center gap-2 border-b border-border px-2 py-2">
					{providers.length > 1 ? (
						<div role="group" aria-label={t("providerLabel")} className="flex gap-1">
							{providers.map((p) => (
								<Button
									key={p}
									type="button"
									size="sm"
									variant={p === provider ? "outline" : "ghost"}
									aria-pressed={p === provider}
									onClick={() => setChosen(p)}
								>
									{t(`provider.${p}`)}
								</Button>
							))}
						</div>
					) : (
						<span className="px-1 text-ui-sm text-foreground">
							{app?.accountLogin ? t("source", { account: app.accountLogin, provider: t(`provider.${provider}`) }) : t(`provider.${provider}`)}
						</span>
					)}
					<label className="relative min-w-50 flex-1">
						<Search aria-hidden="true" className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-muted-foreground" />
						<Input
							type="search"
							value={search}
							onChange={(e) => setSearch(e.target.value)}
							placeholder={t("search")}
							aria-label={t("search")}
							className="pl-7"
						/>
					</label>
					{enterUrl}
				</div>
				{noScans ? (
					<div className="px-2 pt-2">
						<Notice tone="condition" action={{ label: t("useTemplate"), onSelect: onUseTemplate }}>
							{t("noScans")}
						</Notice>
					</div>
				) : null}
				{body}
				<div className="flex flex-wrap items-center justify-between gap-2 border-t border-border px-3 py-2 text-ui-sm text-muted-foreground">
					<span>
						{manageUrl ? (
							<>
								{t("missing")}{" "}
								<a href={manageUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-0.5 text-foreground underline underline-offset-2">
									{t("adjustAccess")}
									<ArrowUpRight aria-hidden="true" className="size-3" />
								</a>
							</>
						) : null}
					</span>
					<span>{allowance === null ? t("aiCredits") : t("scansLeft", { left: allowance.left, cap: allowance.cap })}</span>
				</div>
			</div>
			{manualForm}
		</div>
	);
}

/** The repository URL a person types: https only, the runner resolves its default branch. */
function ManualUrl({ onAdd, onCancel, disabled }: { onAdd: (url: string) => void; onCancel: () => void; disabled: boolean }) {
	const t = useTranslations("projects.create.repos.picker.manual");
	const schema = z.object({
		url: z
			.string()
			.trim()
			.min(1, t("required"))
			.url(t("invalid"))
			.refine((url) => url.startsWith("https://"), t("httpsOnly")),
	});
	const form = useForm<z.infer<typeof schema>>({ resolver: zodResolver(schema), defaultValues: { url: "" } });
	const error = form.formState.errors.url?.message;
	return (
		<div className="flex flex-wrap items-start gap-2 border border-border px-3 py-2.5">
			<span className="min-w-60 flex-1 space-y-1">
				<Input
					{...form.register("url")}
					type="url"
					autoFocus
					placeholder="https://github.com/acme/checkout"
					aria-label={t("label")}
					aria-invalid={error ? true : undefined}
				/>
				{error ? <span className="block text-ui-xs text-foreground">{error}</span> : null}
			</span>
			<Button type="button" size="sm" disabled={disabled} onClick={() => void form.handleSubmit((v) => onAdd(v.url))()}>
				{t("add")}
			</Button>
			<Button type="button" size="sm" variant="ghost" onClick={onCancel}>
				{t("cancel")}
			</Button>
		</div>
	);
}
