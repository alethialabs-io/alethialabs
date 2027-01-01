"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The artifact panel's Deploy tab (#574): GitOps wiring facts + per-component ArgoCD
// health for one environment, rendered from the GitopsDeployStatus read model. Fail-loud:
// when the wiring failed before the health read, service rows show Unknown — never a
// stale pass — and the failure banner says which step died and how to fix it.

import { ExternalLink } from "lucide-react";
import { useTranslations } from "next-intl";
import { PANEL_EMPTY } from "@/components/agent/panel-empty";
import { EmptyState } from "@repo/ui/empty";
import { StatusBadge, type StatusTier } from "@repo/ui/status-badge";
import type {
	AddonDriftRow,
	GitopsComponentRow,
	GitopsCredentialStatus,
	GitopsDeployStatus,
} from "@/lib/gitops/deploy-status";
import type { DnsDelegationStatus } from "@/lib/gitops/dns-delegation";
import type { ByoAdmissionNamespaceReport } from "@/types/jsonb.types";
import { useRelativeTime } from "@/components/time/relative-time";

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

/** The deploy pane's translator. */
type DeployT = ReturnType<typeof useTranslations<"agent.deploy">>;

/** The wiring steps (GitopsStep*, Go) with a fix hint of their own, under `agent.deploy.fix.<step>`. */
const FIX_STEPS = [
	"argocd_install",
	"git_token",
	"repo_credentials",
	"templates_missing",
	"render",
	"apply",
] as const;

/** The fix hint for the wiring failure banner, by its failed step. */
function fixHint(step: string, t: DeployT): string {
	const known = FIX_STEPS.find((s) => s === step);
	return known === undefined ? t("fix.default") : t(`fix.${known}`);
}

/** The rollup line: component counts, or the honest fail-loud message. */
function rollup(status: GitopsDeployStatus, t: DeployT): string {
	if (!status.statusAvailable) {
		return status.failedStep ? t("rollup.unavailableFailed") : t("rollup.unavailablePredates");
	}
	const rows = [...status.services, ...status.addons, ...status.dataServices];
	const degraded = rows.filter((r) => r.health === "Degraded" || r.health === "Missing").length;
	const outOfSync = rows.filter((r) => r.sync === "OutOfSync").length;
	// A drifted GitOps add-on is a warning too; it is rendered in its own section (#6549).
	const warned = status.warnings.length + status.addonDrift.length;
	const parts = [t("rollup.components", { count: rows.length })];
	if (degraded) parts.push(t("rollup.degraded", { count: degraded }));
	if (outOfSync) parts.push(t("rollup.outOfSync", { count: outOfSync }));
	if (warned) parts.push(t("rollup.warnings", { count: warned }));
	// A certificate that is not issued and a domain that is not delegated are not "all healthy" (#10685).
	const uncertified = status.services.filter((r) => r.certificate).length;
	const undelegated = status.delegation?.state === "not_delegated";
	if (uncertified) parts.push(t("rollup.certificates", { count: uncertified }));
	if (undelegated) parts.push(t("rollup.undelegated"));
	if (!degraded && !outOfSync && !warned && !uncertified && !undelegated) parts.push(t("rollup.allHealthy"));
	return parts.join(" · ");
}

/**
 * One GitOps add-on whose seeded manifest is behind the chart the deploy would seed (#6549): the
 * add-on, the file and both versions, and the one field to change. Alethia never rewrites the file.
 */
function AddonDriftItem({ drift }: { drift: AddonDriftRow }) {
	const t = useTranslations("agent.deploy.drift");
	const mono = (chunks: React.ReactNode) => <span className="font-mono">{chunks}</span>;
	return (
		<div className="flex items-start gap-2.5 border-b border-border py-2 last:border-0">
			<span className="flex-none pt-px font-mono text-ui-xs leading-none text-muted-foreground">!</span>
			<div className="min-w-0 space-y-0.5 text-ui-xs leading-snug">
				<div className="font-mono text-foreground">
					{drift.addonId} · {drift.seededVersion} → {drift.desiredVersion}
				</div>
				<div className="text-muted-foreground">
					{t.rich("installs", {
						file: mono,
						chart: mono,
						field: mono,
						version: mono,
						fileName: drift.file,
						chartName: drift.chart,
						seeded: drift.seededVersion,
						desired: drift.desiredVersion,
					})}
				</div>
				{drift.pull ? (
					<div className="text-foreground">
						<a href={drift.pull.url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 underline underline-offset-2">
							{t("pullRequest", { number: drift.pull.number })}
							<ExternalLink className="size-3" aria-hidden />
						</a>{" "}
						<span className="text-muted-foreground">
							{drift.pull.state === "open" && t("pullOpen")}
							{drift.pull.state === "merged" && t("pullMerged")}
							{drift.pull.state === "declined" && t("pullDeclined")}
						</span>
					</div>
				) : (
					<div className="text-muted-foreground">
						{t("canOpenPull")}
					</div>
				)}
			</div>
		</div>
	);
}

/** Why a refresher's last mint was refused, as the person reading the Deploy tab needs it (#9423). */
const CREDENTIAL_REASONS = [
	"repo_not_installed",
	"installation_refused",
	"repo_not_bound",
	"mint_unavailable",
	"mint_failed",
	"bot_not_connected",
	"bot_credential_revoked",
	"bot_scope_refused",
	"bot_credential_refused",
	"refresher_silent",
	"cluster_keys_missing",
] as const;

/** Narrows a refusal reason from the runner to one the catalogue words. */
function isCredentialReason(reason: string | null | undefined): reason is (typeof CREDENTIAL_REASONS)[number] {
	return CREDENTIAL_REASONS.some((known) => known === reason);
}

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
	const rel = useRelativeTime();
	const t = useTranslations("agent.deploy.credential");
	const tier = CREDENTIAL_TIERS[credential.state];
	const detail =
		credential.state === "expires"
			? t("expiresDetail")
			: credential.state === "needs_attention"
				? isCredentialReason(credential.reason)
					? t(`reason.${credential.reason}`)
					: t("refused")
				: credential.lastRefreshAt
					? t("lastRenewed", { when: rel(credential.lastRefreshAt) })
					: null;
	return (
		<div className="border-b border-border py-2 last:border-0">
			<div className="flex items-center justify-between gap-3 font-mono text-ui-xs">
				<span className="text-muted-foreground">{t("label")}</span>
				<StatusBadge status={credential.state} tier={tier} label={t(`state.${credential.state}`)} />
			</div>
			{detail && <p className="mt-1 text-ui-xs leading-snug text-muted-foreground">{detail}</p>}
		</div>
	);
}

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

/** One component row: name + optional ArgoCD message and certificate reason, health + sync badges. */
function ComponentRow({ row }: { row: GitopsComponentRow }) {
	const t = useTranslations("agent.deploy.certificate");
	return (
		<div className="flex items-start justify-between gap-3 border-b border-border py-2 last:border-0">
			<div className="flex min-w-0 flex-col gap-0.5">
				<span className="truncate font-mono text-xs text-foreground">{row.name}</span>
				{row.message && (
					<span className="text-ui-xs leading-snug text-muted-foreground">
						{row.message}
					</span>
				)}
				{row.certificate && (
					<span className="text-ui-xs leading-snug text-foreground">
						{t(row.certificate.source, { reason: row.certificate.reason })}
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

/**
 * The domain's delegation (#10685): when the registrar does not send the domain to the zone the deploy
 * created, the name servers to set, one per line so each can be copied. Re-checked on every read of the
 * status; nothing here polls.
 */
function DelegationNotice({ delegation }: { delegation: DnsDelegationStatus }) {
	const t = useTranslations("agent.deploy.delegation");
	if (delegation.state !== "not_delegated") return null;
	return (
		<Section
			title={t("title")}
			hint={
				delegation.registrarNameServers.length > 0
					? t("currently", { servers: delegation.registrarNameServers.join(", ") })
					: t("none")
			}
		>
			<p className="pt-2 text-xs leading-snug text-foreground">
				{t("setThese", { domain: delegation.domain })}
			</p>
			<ul className="py-2">
				{delegation.zoneNameServers.map((ns) => (
					<li key={ns} className="font-mono text-ui-xs leading-relaxed text-foreground select-all">
						{ns}
					</li>
				))}
			</ul>
		</Section>
	);
}

/** The reasons (Go `ByoAdmissionReason`) a person reads, under `agent.deploy.admission.<reason>`. */
const ADMISSION_REASONS = [
	"kept",
	"environment-setting",
	"environment-setting-off",
	"chart-history",
	"environment-namespace",
	"new-namespace",
	"existing-namespace",
	"namespaces-unread",
	"not-this-environments-namespace",
] as const;

/** A BYO namespace's mode as a grayscale tier: refusing is active, reporting idle, refused failed. */
function admissionTier(mode: ByoAdmissionNamespaceReport["mode"]): StatusTier {
	if (mode === "enforce") return "active";
	if (mode === "refused") return "failed";
	return "idle";
}

/** One BYO namespace (#6541): its mode, the change this deploy made, and why. */
function AdmissionRow({ ns }: { ns: ByoAdmissionNamespaceReport }) {
	const changed = ns.previous && ns.previous !== ns.mode && ns.mode !== "refused";
	const t = useTranslations("agent.deploy.admission");
	const known = ADMISSION_REASONS.find((r) => r === ns.reason);
	const reason = known === undefined ? ns.reason : t(known);
	const findings = ns.findings?.length ?? 0;
	return (
		<div className="flex items-start justify-between gap-3 border-b border-border py-2 last:border-0">
			<div className="flex min-w-0 flex-col gap-0.5">
				<span className="truncate font-mono text-xs text-foreground">{ns.namespace}</span>
				<span className="text-ui-xs leading-snug text-muted-foreground">
					{changed ? `${ns.previous} → ${ns.mode} · ` : ""}
					{reason}
					{findings > 0 ? ` · ${t("findings", { count: findings })}` : ""}
				</span>
			</div>
			<StatusBadge status={ns.mode} tier={admissionTier(ns.mode)} />
		</div>
	);
}

/** The Deploy tab's content — null status means the read hasn't landed yet. */
export function DeployPane({ status }: { status: GitopsDeployStatus | null }) {
	const rel = useRelativeTime();
	const t = useTranslations("agent.deploy");
	if (!status) {
		return <EmptyState className={PANEL_EMPTY} title={t("loading")} />;
	}

	const gitops = status.mode === "gitops";
	// Reads the clock during render, with no hydration gate. That holds only while no server
	// render carries a status: the artifact panel fetches it in an effect (null on the server),
	// and the canvas inspector mounts only for a node the user opened. A mount that prefetches a
	// status on the server must gate this behind `useHydrated()` (see `jobs/columns.tsx`).
	const lastDeploy = status.lastDeployAt ? rel(status.lastDeployAt) : null;

	return (
		<div className="space-y-4">
			<div className="font-mono text-ui-xs tracking-wide text-muted-foreground">
				{rollup(status, t)}
			</div>

			{status.failedStep && (
				<div className="border border-border bg-muted/40 p-3">
					<div className="flex items-center gap-2.5">
						<StatusBadge status="failed" label={t("failed")} />
						<span className="vx-eyebrow text-ui-3xs">
							{t("failedHeading", { step: status.failedStep })}
						</span>
					</div>
					{status.failureMessage && (
						<p className="mt-2.5 font-mono text-ui-xs leading-relaxed text-foreground">
							{status.failureMessage}
						</p>
					)}
					<div className="mt-2.5 flex items-baseline gap-2 border-t border-border pt-2.5">
						<span className="vx-eyebrow flex-none text-ui-3xs">{t("fixLabel")}</span>
						<span className="text-xs leading-snug text-muted-foreground">
							{fixHint(status.failedStep, t)}
						</span>
					</div>
				</div>
			)}

			{status.delegation && <DelegationNotice delegation={status.delegation} />}

			{status.addonDrift.length > 0 && (
				<Section
					title={t("addonUpdates", { count: status.addonDrift.length })}
					hint={t("addonUpdatesHint")}
				>
					{status.addonDrift.map((d) => (
						<AddonDriftItem key={d.addonId} drift={d} />
					))}
				</Section>
			)}

			{status.warnings.length > 0 && (
				<Section
					title={t("warnings", { count: status.warnings.length })}
					hint={t("warningsHint")}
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
				title={t("wiring")}
				hint={gitops ? undefined : t("directHint")}
			>
				<Row k={t("row.mode")} v={gitops ? t("gitopsManaged") : t("directApply")} />
				<Row k={t("row.appsRepo")} v={gitops ? status.appsRepo : t("none")} />
				{gitops && (
					<Row
						k={t("row.argocdApp")}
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
				{gitops && <Row k={t("row.revision")} v={status.revision?.slice(0, 7) ?? "—"} />}
				{gitops && status.credential && <CredentialRow credential={status.credential} />}
				<Row
					k={t("row.lastDeploy")}
					v={
						status.lastDeployFailed
							? lastDeploy
								? t("lastDeployFailedAt", { when: lastDeploy })
								: t("lastDeployFailed")
							: (lastDeploy ?? t("never"))
					}
				/>
			</Section>

			{gitops && (
				<Group
					title={t("services")}
					rows={status.services}
					emptyText={t("noServicesYet")}
					hint={
						status.statusAvailable
							? undefined
							: status.failedStep
								? t("servicesFailedHint")
								: t("servicesPredatesHint")
					}
				/>
			)}
			{!gitops && (
				<Group
					title={t("services")}
					rows={[]}
					emptyText={t("noAppsRepo")}
				/>
			)}

			{status.byoAdmission.length > 0 && (
				<Section
					title={t("byoAdmission")}
					hint={t("byoAdmissionHint")}
				>
					{status.byoAdmission.map((ns) => (
						<AdmissionRow key={ns.namespace} ns={ns} />
					))}
				</Section>
			)}

			<Group title={t("addons")} rows={status.addons} />
			<Group title={t("dataServices")} rows={status.dataServices} />
		</div>
	);
}
