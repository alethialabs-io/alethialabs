"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The artifact panel's Deploy tab (#574): GitOps wiring facts + per-component ArgoCD
// health for one environment, rendered from the GitopsDeployStatus read model. Fail-loud:
// when the wiring failed before the health read, service rows show Unknown — never a
// stale pass — and the failure banner says which step died and how to fix it.

import { ExternalLink } from "lucide-react";
import { PANEL_EMPTY } from "@/components/agent/panel-empty";
import { formatRelative } from "@repo/format";
import { EmptyState } from "@repo/ui/empty";
import { StatusBadge, type StatusTier } from "@repo/ui/status-badge";
import type {
	AddonDriftRow,
	GitopsComponentRow,
	GitopsCredentialStatus,
	GitopsDeployStatus,
} from "@/lib/gitops/deploy-status";
import type { ByoAdmissionNamespaceReport } from "@/types/jsonb.types";

/** Maps an ArgoCD health string onto the grayscale status tiers. */
function healthTier(health: string): StatusTier {
	switch (health) {
		case "Healthy":
			return "active";
		case "Progressing":
			return "pending";
		case "Degraded":
		case "Missing":
			return "failed";
		case "Suspended":
			return "idle";
		default:
			return "disabled"; // Unknown — an honest "we don't know", faint not alarming
	}
}

/** Maps an ArgoCD sync string onto the grayscale status tiers. */
function syncTier(sync: string): StatusTier {
	switch (sync) {
		case "Synced":
			return "active";
		case "OutOfSync":
			return "idle"; // hollow ring — divergent, not broken
		default:
			return "disabled";
	}
}

/** Per-step fix hints for the wiring failure banner, keyed by GitopsStep* (Go). */
const FIX_HINTS: Record<string, string> = {
	argocd_install:
		"Check the cluster's capacity and network egress, then re-run the deploy.",
	git_token: "Reconnect the git provider for this project, then re-run the deploy.",
	repo_credentials:
		"Verify the apps repo exists and the git connection can read it, then re-run the deploy.",
	templates_missing:
		"The runner image is missing its baked templates — update the runner, then re-run the deploy.",
	render: "The ArgoCD application templates failed to render — report this and re-run the deploy.",
	apply: "ArgoCD applications could not be applied — check cluster reachability, then re-run the deploy.",
};

/** The rollup line: component counts, or the honest fail-loud message. */
function rollup(status: GitopsDeployStatus): string {
	if (!status.statusAvailable) {
		return status.failedStep
			? "status unavailable · deploy failed before the health read"
			: "status unavailable · last deploy predates the health read";
	}
	const rows = [...status.services, ...status.addons, ...status.dataServices];
	const degraded = rows.filter((r) => r.health === "Degraded" || r.health === "Missing").length;
	const outOfSync = rows.filter((r) => r.sync === "OutOfSync").length;
	// A drifted GitOps add-on is a warning too; it is rendered in its own section (#6549).
	const warned = status.warnings.length + status.addonDrift.length;
	const parts = [`${rows.length} component${rows.length === 1 ? "" : "s"}`];
	if (degraded) parts.push(`${degraded} degraded`);
	if (outOfSync) parts.push(`${outOfSync} out of sync`);
	if (warned) parts.push(`${warned} warning${warned === 1 ? "" : "s"}`);
	if (!degraded && !outOfSync && !warned) parts.push("all healthy");
	return parts.join(" · ");
}

/**
 * One GitOps add-on whose seeded manifest is behind the chart the deploy would seed (#6549): the
 * add-on, the file and both versions, and the one field to change. Alethia never rewrites the file.
 */
function AddonDriftItem({ drift }: { drift: AddonDriftRow }) {
	return (
		<div className="flex items-start gap-2.5 border-b border-border py-2 last:border-0">
			<span className="flex-none pt-px font-mono text-ui-xs leading-none text-muted-foreground">!</span>
			<div className="min-w-0 space-y-0.5 text-ui-xs leading-snug">
				<div className="font-mono text-foreground">
					{drift.addonId} · {drift.seededVersion} → {drift.desiredVersion}
				</div>
				<div className="text-muted-foreground">
					<span className="font-mono">{drift.file}</span> in your apps repo installs chart{" "}
					<span className="font-mono">{drift.chart}</span> {drift.seededVersion}. Set{" "}
					<span className="font-mono">spec.source.targetRevision</span> in that file to{" "}
					<span className="font-mono">{drift.desiredVersion}</span> to move it.
				</div>
				{drift.pull ? (
					<div className="text-foreground">
						<a href={drift.pull.url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 underline underline-offset-2">
							Pull request #{drift.pull.number}
							<ExternalLink className="size-3" aria-hidden />
						</a>{" "}
						<span className="text-muted-foreground">
							{drift.pull.state === "open" && "is open in your apps repo."}
							{drift.pull.state === "merged" && "was merged. The next deploy reads the new version."}
							{drift.pull.state === "declined" && "was closed without merging."}
						</span>
					</div>
				) : (
					<div className="text-muted-foreground">
						On GitHub, the add-on&apos;s card can open a pull request that makes this change.
					</div>
				)}
			</div>
		</div>
	);
}

/** Why a refresher's last mint was refused, as the person reading the Deploy tab needs it (#9423). */
const CREDENTIAL_REASONS: Record<string, string> = {
	repo_not_installed:
		"The Alethia GitHub App no longer lists this repository. Add it to the App's installation, then re-run the deploy.",
	installation_refused:
		"GitHub refused the Alethia GitHub App's installation (suspended or removed). Reinstall the App, then re-run the deploy.",
	repo_not_bound: "The refresher asked for a repository this environment does not use. Re-run the deploy.",
	mint_unavailable: "GitHub did not answer. The refresher retries on its own.",
	mint_failed: "GitHub issued no token. Re-run the deploy; if it repeats, contact support.",
};

/** The badge text of each credential state. */
const CREDENTIAL_LABELS: Record<GitopsCredentialStatus["state"], string> = {
	refreshing: "Renewed",
	pending: "Waiting for first renewal",
	needs_attention: "Needs attention",
	expires: "Expires",
};

/** The badge tier of each credential state. */
const CREDENTIAL_TIERS: Record<GitopsCredentialStatus["state"], StatusTier> = {
	refreshing: "active",
	pending: "pending",
	needs_attention: "failed",
	expires: "caution",
};

/**
 * The git credential row of the GitOps wiring section (#9423): whether ArgoCD's token for the apps repo
 * is renewed in-cluster, and what to do when it is not.
 */
function CredentialRow({ credential }: { credential: GitopsCredentialStatus }) {
	const label = CREDENTIAL_LABELS[credential.state];
	const tier = CREDENTIAL_TIERS[credential.state];
	const detail =
		credential.state === "expires"
			? "For a private GitLab or Bitbucket repository, ArgoCD's token expires a few hours after each deploy and is not renewed yet. Re-run the deploy to restore syncing."
			: credential.state === "needs_attention"
				? (CREDENTIAL_REASONS[credential.reason ?? ""] ?? "The last renewal was refused. Re-run the deploy.")
				: credential.lastRefreshAt
					? `Last renewed ${formatRelative(credential.lastRefreshAt)}.`
					: null;
	return (
		<div className="border-b border-border py-2 last:border-0">
			<div className="flex items-center justify-between gap-3 font-mono text-ui-xs">
				<span className="text-muted-foreground">git credential</span>
				<StatusBadge status={credential.state} tier={tier} label={label} />
			</div>
			{detail && <p className="mt-1 text-ui-xs leading-snug text-muted-foreground">{detail}</p>}
		</div>
	);
}

/** Section — the panel's shared eyebrow + bordered-rows idiom. */
function Section({
	title,
	hint,
	children,
}: {
	title: string;
	hint?: string;
	children: React.ReactNode;
}) {
	return (
		<div>
			<div className="vx-eyebrow pb-1 text-ui-3xs">{title}</div>
			<div className="border border-border px-3">{children}</div>
			{hint && (
				<p className="mx-0.5 mt-1.5 text-ui-xs leading-snug text-muted-foreground">
					{hint}
				</p>
			)}
		</div>
	);
}

/** One key/value wiring row (mono, right-aligned value). */
function Row({ k, v }: { k: string; v: React.ReactNode }) {
	return (
		<div className="flex items-center justify-between gap-3 border-b border-border py-2 font-mono text-ui-xs last:border-0">
			<span className="text-muted-foreground">{k}</span>
			<span className="truncate text-right text-foreground">{v || "—"}</span>
		</div>
	);
}

/** One component row: name + optional ArgoCD message, health + sync badges. */
function ComponentRow({ row }: { row: GitopsComponentRow }) {
	return (
		<div className="flex items-start justify-between gap-3 border-b border-border py-2 last:border-0">
			<div className="flex min-w-0 flex-col gap-0.5">
				<span className="truncate font-mono text-xs text-foreground">{row.name}</span>
				{row.message && (
					<span className="text-ui-xs leading-snug text-muted-foreground">
						{row.message}
					</span>
				)}
			</div>
			<div className="flex flex-none flex-col items-end gap-1">
				<StatusBadge status={row.health} tier={healthTier(row.health)} />
				<StatusBadge status={row.sync} tier={syncTier(row.sync)} />
			</div>
		</div>
	);
}

/** A component group; renders an empty-state note instead of rows when empty. */
function Group({
	title,
	rows,
	emptyText,
	hint,
}: {
	title: string;
	rows: GitopsComponentRow[];
	emptyText?: string;
	hint?: string;
}) {
	if (rows.length === 0 && !emptyText) return null;
	return (
		<Section title={title} hint={hint}>
			{rows.length === 0 ? (
				<div className="py-2.5 font-mono text-ui-xs leading-snug text-muted-foreground">
					{emptyText}
				</div>
			) : (
				rows.map((row) => <ComponentRow key={row.name} row={row} />)
			)}
		</Section>
	);
}

/** Why the runner chose a BYO namespace's mode (Go `ByoAdmissionReason`), as a person reads it. */
const ADMISSION_REASON: Record<string, string> = {
	kept: "kept the mode it had",
	"environment-setting": "this environment's setting refuses",
	"environment-setting-off": "the setting is off again",
	"chart-history": "a chart here has run before",
	"environment-namespace": "already this environment's namespace",
	"new-namespace": "new namespace, nothing ran here",
	"existing-namespace": "the namespace already existed",
	"namespaces-unread": "the namespaces could not be read",
	"not-this-environments-namespace": "not this environment's namespace",
};

/** A BYO namespace's mode as a grayscale tier: refusing is active, reporting idle, refused failed. */
function admissionTier(mode: ByoAdmissionNamespaceReport["mode"]): StatusTier {
	if (mode === "enforce") return "active";
	if (mode === "refused") return "failed";
	return "idle";
}

/** One BYO namespace (#6541): its mode, the change this deploy made, and why. */
function AdmissionRow({ ns }: { ns: ByoAdmissionNamespaceReport }) {
	const changed = ns.previous && ns.previous !== ns.mode && ns.mode !== "refused";
	const reason = ADMISSION_REASON[ns.reason] ?? ns.reason;
	const findings = ns.findings?.length ?? 0;
	return (
		<div className="flex items-start justify-between gap-3 border-b border-border py-2 last:border-0">
			<div className="flex min-w-0 flex-col gap-0.5">
				<span className="truncate font-mono text-xs text-foreground">{ns.namespace}</span>
				<span className="text-ui-xs leading-snug text-muted-foreground">
					{changed ? `${ns.previous} → ${ns.mode} · ` : ""}
					{reason}
					{findings > 0 ? ` · ${findings} finding${findings === 1 ? "" : "s"}` : ""}
				</span>
			</div>
			<StatusBadge status={ns.mode} tier={admissionTier(ns.mode)} />
		</div>
	);
}

/** The Deploy tab's content — null status means the read hasn't landed yet. */
export function DeployPane({ status }: { status: GitopsDeployStatus | null }) {
	if (!status) {
		return <EmptyState className={PANEL_EMPTY} title="Loading…" />;
	}

	const gitops = status.mode === "gitops";
	// Reads the clock during render, with no hydration gate. That holds only while no server
	// render carries a status: the artifact panel fetches it in an effect (null on the server),
	// and the canvas inspector mounts only for a node the user opened. A mount that prefetches a
	// status on the server must gate this behind `useHydrated()` (see `jobs/columns.tsx`).
	const lastDeploy = status.lastDeployAt ? formatRelative(status.lastDeployAt) : null;

	return (
		<div className="space-y-4">
			<div className="font-mono text-ui-xs tracking-wide text-muted-foreground">
				{rollup(status)}
			</div>

			{status.failedStep && (
				<div className="border border-border bg-muted/40 p-3">
					<div className="flex items-center gap-2.5">
						<StatusBadge status="failed" label="Failed" />
						<span className="vx-eyebrow text-ui-3xs">
							GitOps deploy failed · {status.failedStep}
						</span>
					</div>
					{status.failureMessage && (
						<p className="mt-2.5 font-mono text-ui-xs leading-relaxed text-foreground">
							{status.failureMessage}
						</p>
					)}
					<div className="mt-2.5 flex items-baseline gap-2 border-t border-border pt-2.5">
						<span className="vx-eyebrow flex-none text-ui-3xs">Fix</span>
						<span className="text-xs leading-snug text-muted-foreground">
							{FIX_HINTS[status.failedStep] ?? "Re-run the deploy."}
						</span>
					</div>
				</div>
			)}

			{status.addonDrift.length > 0 && (
				<Section
					title={`GitOps add-on updates · ${status.addonDrift.length}`}
					hint="Alethia seeds a GitOps add-on's file once and never rewrites it, so these stay on the older chart until the file changes. The add-on's card says whether the newer version is a security release."
				>
					{status.addonDrift.map((d) => (
						<AddonDriftItem key={d.addonId} drift={d} />
					))}
				</Section>
			)}

			{status.warnings.length > 0 && (
				<Section
					title={`Warnings · ${status.warnings.length}`}
					hint="Non-fatal — the deploy proceeded, but these workloads may boot misconfigured (a binding that couldn't resolve, a service skipped) until you fix them and re-deploy."
				>
					{status.warnings.map((w) => (
						<div
							key={w}
							className="flex items-start gap-2.5 border-b border-border py-2 last:border-0"
						>
							<span className="flex-none pt-px font-mono text-ui-xs leading-none text-muted-foreground">
								!
							</span>
							<span className="font-mono text-ui-xs leading-snug text-foreground">
								{w}
							</span>
						</div>
					))}
				</Section>
			)}

			<Section
				title="GitOps wiring"
				hint={
					gitops
						? undefined
						: "No GitOps repo connected — this environment applies directly. Add-on and data-service health is still read from ArgoCD."
				}
			>
				<Row k="mode" v={gitops ? "GitOps-managed" : "Direct apply"} />
				<Row k="apps repo" v={gitops ? status.appsRepo : "— none —"} />
				{gitops && (
					<Row
						k="argocd app"
						v={
							status.argocdUrl ? (
								<a
									href={status.argocdUrl}
									target="_blank"
									rel="noopener noreferrer"
									className="inline-flex items-center gap-1 underline underline-offset-2"
								>
									{status.argocdApp}
									<ExternalLink className="h-3 w-3" />
								</a>
							) : (
								status.argocdApp
							)
						}
					/>
				)}
				{gitops && <Row k="revision" v={status.revision?.slice(0, 7) ?? "—"} />}
				{gitops && status.credential && <CredentialRow credential={status.credential} />}
				<Row
					k="last deploy"
					v={
						status.lastDeployFailed
							? `failed${lastDeploy ? ` · ${lastDeploy}` : ""}`
							: (lastDeploy ?? "never")
					}
				/>
			</Section>

			{gitops && (
				<Group
					title="Services"
					rows={status.services}
					emptyText="No services detected in the apps repo yet."
					hint={
						status.statusAvailable
							? undefined
							: status.failedStep
								? "The wiring failed before ArgoCD health could be read — services read Unknown, not a stale pass."
								: "This environment was deployed before per-service health reads existed — re-deploy (or wait for the next drift scan) to populate."
					}
				/>
			)}
			{!gitops && (
				<Group
					title="Services"
					rows={[]}
					emptyText="No apps repo — services are not GitOps-managed in this environment."
				/>
			)}

			{status.byoAdmission.length > 0 && (
				<Section
					title="BYO admission"
					hint="Each bring-your-own namespace's admission mode as the last deploy left it: enforce refuses, warn only reports. The environment's BYO admission setting moves every one to enforce."
				>
					{status.byoAdmission.map((ns) => (
						<AdmissionRow key={ns.namespace} ns={ns} />
					))}
				</Section>
			)}

			<Group title="Add-ons" rows={status.addons} />
			<Group title="Data services" rows={status.dataServices} />
		</div>
	);
}
