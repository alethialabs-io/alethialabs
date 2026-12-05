"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The GitHub connector's two parts inside the existing manage sheet (GIT-G3 canvas, "Sheet · …"
// artboards): the Alethia app — the org's connection — and "Your GitHub account", the person's own
// OAuth link, relabelled. Nothing here is a new surface: `ConnectorDetailSheet` renders these in
// place of its generic git body when the row carries `github_app`.

import { formatDate } from "@repo/format";
import { Button } from "@repo/ui/button";
import { DisabledReason } from "@repo/ui/disabled-reason";
import { SectionHeading } from "@repo/ui/section-heading";
import { ExternalLink, Unlink } from "lucide-react";
import type { ConnectorWithConnection } from "@/app/server/actions/connectors";
import { GitHubAppRepositories } from "@/components/connectors/github-app-repositories";
import type { GitHubAppInstallationView, GitHubAppState } from "@/lib/git/github-app/connector-state";
import { GITHUB_APP_PERMISSIONS } from "@/lib/git/github-app/manifest";

/** How GitHub's manifest names each permission, as an installer reads it. */
const PERMISSION_LABEL: Record<keyof typeof GITHUB_APP_PERMISSIONS, string> = {
	metadata: "Metadata",
	contents: "Contents",
	pull_requests: "Pull requests",
	checks: "Checks",
	deployments: "Deployments",
};

/** The order the permissions are listed in; the type makes a missing or unknown one a compile error. */
const PERMISSION_ORDER = [
	"metadata",
	"contents",
	"pull_requests",
	"checks",
	"deployments",
] as const satisfies readonly (keyof typeof GITHUB_APP_PERMISSIONS)[];

/** What the App deliberately does not ask for (manifest.ts says why each is absent). */
const NOT_ASKED = "workflows, issues, members";

/** One label/value line of the sheet's facts. */
function Fact({ label, children }: { label: string; children: React.ReactNode }) {
	return (
		<div className="flex items-baseline justify-between gap-3 text-ui-sm">
			<dt className="text-muted-foreground">{label}</dt>
			<dd className="min-w-0 truncate text-right text-foreground">{children}</dd>
		</div>
	);
}

/** "acme · organization" — the GitHub account an installation or a request is on. */
function accountLine(login: string, type: "organization" | "user" | null): string {
	return type ? `${login} · ${type === "organization" ? "organization" : "personal account"}` : login;
}

/** The facts of one live installation. */
function InstallationFacts({ installation }: { installation: GitHubAppInstallationView }) {
	return (
		<dl className="space-y-1.5" data-slot="github-app-installation">
			<Fact label="GitHub account">{accountLine(installation.accountLogin, installation.accountType)}</Fact>
			<Fact label="Repository access">
				{installation.repositorySelection === "all"
					? `All repositories in ${installation.accountLogin}`
					: "Selected repositories"}
			</Fact>
			{installation.status === "active" && <Fact label="Status">Active</Fact>}
		</dl>
	);
}

/**
 * The "Alethia app" section: what the org's installation is, in the state it is in. Text only; the
 * one action each state has is the sheet's pinned footer ({@link GitHubAppSheetFooter}).
 */
export function GitHubAppSection({ app }: { app: GitHubAppState }) {
	return (
		<section className="space-y-3" data-slot="github-app-section" data-state={app.kind}>
			<SectionHeading level={3} title="Alethia app" />
			{app.kind === "not_installed" && (
				<div className="space-y-3">
					<p className="text-ui-sm font-medium text-foreground">Not installed on a GitHub account for this organization</p>
					<p className="text-ui-sm leading-relaxed text-muted-foreground">
						Install it on your GitHub organization or personal account and pick which repositories it can see. Alethia
						reads designs, plans pull requests and opens them through the app, not through anyone&apos;s personal token.
					</p>
					<div className="space-y-1.5">
						<p className="text-ui-xs font-medium text-muted-foreground">What it asks GitHub for</p>
						<ul className="flex flex-wrap gap-1.5" aria-label="Permissions the app asks for">
							{PERMISSION_ORDER.map((p) => (
								<li key={p} className="rounded-full border border-border/60 px-2 py-0.5 font-mono text-ui-2xs text-muted-foreground">
									{PERMISSION_LABEL[p]}: {GITHUB_APP_PERMISSIONS[p]}
								</li>
							))}
						</ul>
						<p className="text-ui-2xs text-muted-foreground">Not asked: {NOT_ASKED}</p>
					</div>
				</div>
			)}
			{app.kind === "pending_owner" && (
				<div className="space-y-3">
					<p className="text-ui-sm font-medium text-foreground">
						{app.request.accountLogin
							? `Requested on ${app.request.accountLogin}, waiting for an owner`
							: "Requested, waiting for an owner"}
					</p>
					<p className="text-ui-sm leading-relaxed text-muted-foreground">
						The install went to the GitHub organization&apos;s owners as a request. Nothing is reachable until one of
						them approves it. This sheet and the card update when they do.
					</p>
					<dl className="space-y-1.5">
						{app.request.accountLogin && (
							<Fact label="GitHub account">{accountLine(app.request.accountLogin, "organization")}</Fact>
						)}
						<Fact label="Requested">
							{formatDate(app.request.createdAt)}
							{app.requestedByViewer ? ", by you" : app.request.requesterLogin ? `, by @${app.request.requesterLogin}` : ""}
						</Fact>
					</dl>
				</div>
			)}
			{app.kind === "installed" &&
				app.installations.map((installation) =>
					installation.status === "suspended" ? (
						<div key={installation.id} className="space-y-3">
							<p className="text-ui-sm font-medium text-foreground">Suspended on GitHub for {installation.accountLogin}</p>
							<p className="text-ui-sm leading-relaxed text-muted-foreground">
								Alethia can&apos;t read {installation.accountLogin}&apos;s repositories, plan their pull requests or
								open new ones. Git-managed projects keep their last synced design; nothing deploys from git until an
								owner unsuspends the app.
							</p>
							<InstallationFacts installation={installation} />
						</div>
					) : (
						<InstallationFacts key={installation.id} installation={installation} />
					),
				)}
			{app.kind === "installed" && app.installations.some((i) => i.status === "active") && <GitHubAppRepositories />}
			{app.kind === "not_configured" && (
				<p className="text-ui-sm leading-relaxed text-muted-foreground">
					This instance has no GitHub app yet. An instance admin creates it from the GitHub connector.
				</p>
			)}
		</section>
	);
}

/**
 * "Your GitHub account": the person's own OAuth link, which signs them in and tells Alethia which
 * pull requests are theirs. Disconnect is today's `deleteProviderToken`, unchanged. Not drawn when
 * this person has no link: the App does not need one, and the install links it on the way back.
 */
export function GitHubAccountSection({
	integration,
	denied,
	onDisconnect,
}: {
	integration: ConnectorWithConnection;
	/** Why the viewer may not change connections, or null when they may. */
	denied: string | null;
	onDisconnect: () => void;
}) {
	if (!integration.connected) return null;
	const app = integration.github_app;
	return (
		<section className="space-y-2" data-slot="github-account-section">
			<SectionHeading level={3} title="Your GitHub account" />
			<div className="flex items-center justify-between gap-2 rounded-lg border border-border/50 px-3 py-2">
				<span className="text-ui-sm text-foreground">
					Linked{integration.linked_at ? ` ${formatDate(integration.linked_at)}` : ""}
				</span>
				<DisabledReason reason={denied}>
					<Button
						variant="ghost"
						size="sm"
						className="h-7 px-2 text-xs text-destructive hover:text-destructive"
						aria-label="Disconnect your GitHub account"
						onClick={onDisconnect}
					>
						<Unlink className="mr-1 size-3.5" aria-hidden />
						Disconnect
					</Button>
				</DisabledReason>
			</div>
			<p className="text-ui-xs leading-relaxed text-muted-foreground">
				Signs you in and tells Alethia which pull requests are yours.
				{app?.kind === "not_installed" && app.oauthRepoFallback
					? " Until the app covers a repository, jobs can still read it through this link."
					: ""}
			</p>
		</section>
	);
}

/**
 * The sheet's pinned action for each App state, or null for none: Install (not installed), Install
 * on a different account (waiting for an owner), Manage on GitHub (active) or Open on GitHub
 * (suspended). The GitHub links leave the console; Install goes through the console's own install
 * route, which checks the person may manage connectors before it sends them to GitHub.
 */
export function GitHubAppSheetFooter({
	app,
	denied,
	isConnecting,
	onInstall,
}: {
	app: GitHubAppState;
	denied: string | null;
	isConnecting?: boolean;
	onInstall: () => void;
}) {
	if (app.kind === "not_configured") return null;
	if (app.kind === "not_installed" || app.kind === "pending_owner") {
		const primary = app.kind === "not_installed";
		return (
			<div className="w-full space-y-1.5">
				<DisabledReason reason={denied} className="flex w-full">
					<Button
						className="w-full"
						variant={primary ? "default" : "outline"}
						pending={isConnecting}
						onClick={onInstall}
					>
						{primary ? "Install the Alethia app on GitHub" : "Install on a different account"}
					</Button>
				</DisabledReason>
				{!primary && (
					<p className="text-center text-ui-2xs text-muted-foreground">
						For example your personal account, while the organization&apos;s owners decide.
					</p>
				)}
			</div>
		);
	}
	const primary = app.installations[0];
	if (!primary) return null;
	const suspended = primary.status === "suspended";
	return (
		<div className="w-full space-y-1.5">
			<Button
				variant="outline"
				className="w-full"
				nativeButton={false}
				render={<a href={primary.manageUrl} target="_blank" rel="noopener noreferrer" />}
			>
				{suspended ? "Open on GitHub" : "Manage on GitHub"}
				<ExternalLink className="ml-1.5 size-3.5" aria-hidden />
			</Button>
			<p className="text-center text-ui-2xs text-muted-foreground">
				{suspended
					? `Only an owner of ${primary.accountLogin} can unsuspend it.`
					: "Add or remove repositories, or uninstall, on GitHub. This list follows."}
			</p>
		</div>
	);
}
export { PERMISSION_LABEL as GITHUB_PERMISSION_LABEL, PERMISSION_ORDER as GITHUB_PERMISSION_ORDER };
