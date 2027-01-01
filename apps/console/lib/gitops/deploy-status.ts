// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The GitOps deploy-status read model (#574) — ONE server-side assembly both surfaces
// (the artifact panel's Deploy tab and the canvas badges via EnvironmentStatus) read,
// so they can never disagree. Sources: the latest DEPLOY job's `gitops_status`
// execution_metadata (wiring outcome), the latest successful DETECT_DRIFT's snapshot
// (day-2 freshness), `project_repositories`/`project_cluster`/`project_environments`
// wiring facts, `project_addons` health columns, and the in-cluster data-service keys
// of `addon_status`, and `project_addons.gitops_bump` for the pull request a drifted GitOps add-on
// row links to (#6549).
//
// Fail-loud rules encoded here:
// - `failed_step` set on the latest deploy ⇒ the wiring died before any health read:
//   service rows render Unknown (`statusAvailable=false`), NEVER a stale pass.
// - Pre-#574 jobs carry no `gitops_status` ⇒ mode is inferred from the repo row, and
//   services are honestly Unknown until the next deploy populates the snapshot.
// - Add-ons/data services keep their own refresh channel (`recordAddonHealth`, day-2
//   DETECT_DRIFT → project_addons columns), so they stay real even when the latest
//   deploy failed — a first failed deploy has no health rows and reads Unknown anyway.

import { and, desc, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { getServiceDb } from "@/lib/db";
import {
	gitopsCredentialBindings,
	jobs,
	projectAddons,
	projectCluster,
	projectDns,
	projectEnvironments,
	projectRepositories,
	projectServices,
} from "@/lib/db/schema";
import type {
	AddOnStatusEntry,
	AddonDriftReport,
	ByoAdmissionNamespaceReport,
	ExecutionMetadata,
	GitopsBumpRecord,
	GitopsFailedStep,
	GitopsStatusReport,
} from "@/types/jsonb.types";
import { configuredGitProviderHosts } from "@/lib/git/configured-hosts";
import { resolveGitProvider } from "@/lib/git/provider-host";
import { addonStatusSchema, argocdHealth, argocdSync } from "./argocd-status";
import { type DnsDelegationStatus, checkDnsDelegation } from "./dns-delegation";

// Our own GitOps wiring steps (set by the runner — a controlled domain, so it parses strict),
// kept in lockstep with the jsonb.types union via `satisfies`.
const GITOPS_STEPS = [
	"argocd_install",
	"git_token",
	"repo_credentials",
	"templates_missing",
	"render",
	"apply",
] as const satisfies readonly GitopsFailedStep[];

/** Wire-shape validator for one `gitops_status.byo_admission` entry (Go
 *  `argocd.ByoAdmissionNamespaceStatus`, #6541). `reason` stays an open string so a reason a newer
 *  runner adds still renders. */
const byoAdmissionNamespaceSchema = z.object({
	namespace: z.string(),
	charts: z.array(z.string()),
	mode: z.enum(["enforce", "warn", "refused"]),
	previous: z.enum(["enforce", "warn"]).optional(),
	reason: z.string(),
	findings: z.array(z.string()).optional(),
	policy_unavailable: z.string().optional(),
	checks: z
		.array(z.object({ kind: z.string(), state: z.enum(["checked", "failed", "enforced"]) }))
		.optional(),
}) satisfies z.ZodType<ByoAdmissionNamespaceReport>;

/** Wire-shape validator for one `gitops_status.addon_drift` entry (Go `argocd.AddonDriftStatus`). */
const addonDriftSchema = z.object({
	addon_id: z.string(),
	file: z.string(),
	chart: z.string(),
	seeded_version: z.string(),
	desired_version: z.string(),
	warning: z.string(),
}) satisfies z.ZodType<AddonDriftReport>;

/** Wire-shape validator for `execution_metadata.gitops_status` (Go `argocd.GitopsStatus`).
 *  Every field beyond `mode` is optional so pre-#574 and partial payloads parse. */
export const gitopsStatusReportSchema = z.object({
	mode: z.enum(["gitops", "direct"]),
	apps_repo: z.string().optional(),
	argocd_app: z.string().optional(),
	revision: z.string().optional(),
	failed_step: z.enum(GITOPS_STEPS).optional(),
	error: z.string().optional(),
	app_health: z.object({ health: argocdHealth, sync: argocdSync }).optional(),
	services: z
		.record(
			z.string(),
			z.object({
				health: argocdHealth,
				sync: argocdSync,
				message: z.string().optional(),
			}),
		)
		.optional(),
	manifest_warnings: z.array(z.string()).optional(),
	byo_admission: z.array(byoAdmissionNamespaceSchema).optional(),
	addon_drift: z.array(addonDriftSchema).optional(),
	// Why each public service's cert-manager certificate is not Ready (Go `Certificates`, #10685).
	certificates: z
		.record(
			z.string(),
			z.object({
				reason: z.string().optional(),
				message: z.string().optional(),
				challenge: z.string().optional(),
			}),
		)
		.optional(),
});

/** One component row on the Deploy tab: ArgoCD health + sync + optional message. */
export interface GitopsComponentRow {
	name: string;
	/** Healthy | Progressing | Degraded | Suspended | Missing | Unknown. */
	health: string;
	/** Synced | OutOfSync | Unknown. */
	sync: string;
	message: string | null;
	/** Why the service's certificate is not issued; null when nothing says it is failing. */
	certificate?: ServiceCertificateReason | null;
}

/**
 * Why a public service's certificate is not issued (#10685): the upstream words, which the Deploy tab
 * wraps in a catalogue sentence. `acme` is cert-manager's Ready condition (azure, hetzner), with the
 * failing ACME challenge's reason when there is one; `acm` is AWS Certificate Manager's failure as the
 * deploy reported it.
 */
export interface ServiceCertificateReason {
	source: "acme" | "acm";
	reason: string;
}

/** The assembled Deploy-tab read model for one environment. */
export interface GitopsDeployStatus {
	/** "gitops" when an apps repo is wired, "direct" otherwise (inferred from the repo
	 *  row for pre-#574 jobs that carry no snapshot). */
	mode: "gitops" | "direct";
	appsRepo: string | null;
	/** The ArgoCD Application syncing the apps repo ("apps"); null in direct mode. */
	argocdApp: string | null;
	argocdUrl: string | null;
	/** The apps Application's synced commit SHA; null when unread. */
	revision: string | null;
	/** env.last_deployed_at (ISO); null = never successfully deployed. */
	lastDeployAt: string | null;
	/** The latest DEPLOY job ended FAILED. */
	lastDeployFailed: boolean;
	/** Set ⇒ the latest deploy died INSIDE the GitOps wiring (the failure banner). One of
	 *  argocd_install | git_token | repo_credentials | templates_missing | render | apply. */
	failedStep: string | null;
	/** The wiring failure message (token-sanitized in Go), else the job's error_message. */
	failureMessage: string | null;
	/** False ⇒ no trustworthy service snapshot exists (wiring failed before the health
	 *  read, or a pre-#574 job): service rows render Unknown — never a stale pass. */
	statusAvailable: boolean;
	/** GitOps-managed workloads from the apps Application (union of designed services
	 *  and the snapshot's workloads). Empty in direct mode. */
	services: GitopsComponentRow[];
	/** Marketplace add-ons (project_addons — day-2 refreshed by recordAddonHealth). */
	addons: GitopsComponentRow[];
	/** In-cluster data services (the addon-db-/cache-/queue- keys of addon_status).
	 *  Cloud-managed data services live on the canvas, not here. */
	dataServices: GitopsComponentRow[];
	/** Non-fatal warnings from the LATEST deploy's manifest generation: a skipped service, an
	 *  unresolved binding endpoint (#710), an unsatisfiable credential facet — why a rendered
	 *  service may boot misconfigured. Empty ⇒ generation was clean (or bring-your-own). */
	warnings: string[];
	/** Each GitOps-mode add-on whose seeded manifest installs an older chart than the LATEST deploy
	 *  would seed (#6549). Its sentence is NOT also in `warnings`: see `splitDeployWarnings`. */
	addonDrift: AddonDriftRow[];
	/** Each bring-your-own namespace's admission mode as the LATEST deploy left it, and what its rules
	 *  refuse there (#6541). Empty when the environment has no BYO chart, or the latest deploy came
	 *  from a runner that predates it. */
	byoAdmission: ByoAdmissionNamespaceReport[];
	/** When the deploy that produced `byoAdmission` was created (ISO); null when there is none. */
	byoAdmissionReportAt: string | null;
	/** Whether ArgoCD's git credential for the apps repo is kept fresh in-cluster (#9423); null when
	 *  there is nothing to say (direct mode, or a GitHub repo no refresher was wired for). */
	credential: GitopsCredentialStatus | null;
	/**
	 * Whether the registrar delegates the environment's domain to the zone the deploy created, checked
	 * when this model is read (#10685). Null when there is no domain or no created zone to compare with.
	 */
	delegation?: DnsDelegationStatus | null;
}

/**
 * The in-cluster git credential refresher's state for one environment (#9423):
 *   - `refreshing`: the last mint succeeded;
 *   - `pending`: registered, no mint yet, and still inside the window in which a working refresher
 *     makes its first one;
 *   - `needs_attention`: the last mint was refused, `reason` says why — or no mint was ever made and
 *     that window has passed (`refresher_silent`, `cluster_keys_missing`);
 *   - `expires`: the apps repo is on GitLab or Bitbucket and no refresher renews it — no bot credential
 *     of the org covered it at the last deploy (#9434), so ArgoCD reads it with a person's token.
 */
export interface GitopsCredentialStatus {
	state: "refreshing" | "pending" | "needs_attention" | "expires";
	/** ISO time of the last successful mint; null when there was none. */
	lastRefreshAt: string | null;
	/** The typed refusal (`repo_not_installed`, `installation_refused`, …); null unless needs_attention. */
	reason: string | null;
}

/** The binding columns {@link gitopsCredentialStatus} reads. */
export interface GitopsCredentialBindingFacts {
	lastRefreshAt: Date | null;
	lastRefreshError: string | null;
	/** Whether the binding renews the apps repo itself, not only chart repos. Absent reads as false. */
	coversAppsRepo?: boolean;
	/**
	 * Whether the deploy recorded the cluster's ServiceAccount issuer and keys on the binding (its
	 * second registration call). Without them the token route answers every refresher request 401,
	 * which it never records. Absent: unknown, and the silence checks below are skipped.
	 */
	keysRecorded?: boolean;
	/** When a deploy last registered the binding (`updated_at`). Absent or null: unknown. */
	registeredAt?: Date | null;
}

/**
 * How long after the deploy records the cluster's keys a working refresher has made its first
 * renewal. The refresher renews every repo the moment it starts (apps/runner/internal/agent/
 * git_repo_token.go: a repo with no schedule yet is due at once), so this only has to cover pulling
 * the runner image, scheduling the pod and one `unauthorized` retry (300 s, app/api/gitops/
 * credentials/token/route.ts). Past it, "waiting" is no longer true: every request so far was refused
 * before authentication — which the token route deliberately never records — or never arrived.
 */
export const REFRESHER_FIRST_RENEWAL_GRACE_MS = 15 * 60 * 1000;

/**
 * How long a binding may lack the cluster's keys before that is a failure rather than a deploy still
 * in flight: the first registration call comes before the deploy stage and the keys after it, and a
 * deploy is stopped at two hours (apps/runner/internal/agent/runner.go).
 */
export const REFRESHER_KEYS_GRACE_MS = 3 * 60 * 60 * 1000;

/**
 * The credential line for one environment. A GitLab or Bitbucket apps repo is `expires` unless the
 * binding renews it (it does when one of the org's bot credentials covered it at the deploy, #9434);
 * otherwise a binding answers from its last refresh, and an environment with no binding has nothing to
 * show.
 */
export function gitopsCredentialStatus(
	mode: "gitops" | "direct",
	appsRepoProvider: string | null,
	binding: GitopsCredentialBindingFacts | null,
	now: Date = new Date(),
): GitopsCredentialStatus | null {
	if (mode !== "gitops") return null;
	// The apps repo decides first: a binding may exist for a GitHub chart repo alone, and must not hide
	// that the apps repo's own credential is not renewed.
	if ((appsRepoProvider === "gitlab" || appsRepoProvider === "bitbucket") && binding?.coversAppsRepo !== true) {
		return { state: "expires", lastRefreshAt: null, reason: null };
	}
	if (!binding) return null;
	const lastRefreshAt = binding.lastRefreshAt?.toISOString() ?? null;
	if (binding.lastRefreshError) {
		return { state: "needs_attention", lastRefreshAt, reason: binding.lastRefreshError };
	}
	if (lastRefreshAt) return { state: "refreshing", lastRefreshAt, reason: null };
	const silence = refresherSilence(binding, now);
	if (silence !== null) return { state: "needs_attention", lastRefreshAt: null, reason: silence };
	return { state: "pending", lastRefreshAt: null, reason: null };
}

/**
 * Why a binding that has never renewed is past waiting for, or null while it may still be on its way.
 * See {@link REFRESHER_FIRST_RENEWAL_GRACE_MS} and {@link REFRESHER_KEYS_GRACE_MS}.
 */
export function refresherSilence(
	binding: GitopsCredentialBindingFacts,
	now: Date,
): "refresher_silent" | "cluster_keys_missing" | null {
	if (binding.keysRecorded === undefined || !binding.registeredAt) return null;
	const waited = now.getTime() - binding.registeredAt.getTime();
	if (!binding.keysRecorded) return waited > REFRESHER_KEYS_GRACE_MS ? "cluster_keys_missing" : null;
	return waited > REFRESHER_FIRST_RENEWAL_GRACE_MS ? "refresher_silent" : null;
}

/** The empty read model — an environment that has never been deployed. */
export const EMPTY_GITOPS_DEPLOY_STATUS: GitopsDeployStatus = {
	mode: "direct",
	appsRepo: null,
	argocdApp: null,
	argocdUrl: null,
	revision: null,
	lastDeployAt: null,
	lastDeployFailed: false,
	failedStep: null,
	failureMessage: null,
	statusAvailable: false,
	services: [],
	addons: [],
	dataServices: [],
	warnings: [],
	addonDrift: [],
	byoAdmission: [],
	byoAdmissionReportAt: null,
	credential: null,
	delegation: null,
};

/** One GitOps add-on drift row on the Deploy tab (#6549). */
export interface AddonDriftRow {
	addonId: string;
	/** The manifest's path inside the apps repo. */
	file: string;
	chart: string;
	/** The file's `spec.source.targetRevision`, exactly as written. */
	seededVersion: string;
	/** The version the deploy would seed. */
	desiredVersion: string;
	/** The pull request Alethia opened to move the file to `desiredVersion`, or null (#6549). A pull
	 *  request for a different version is not this row's: the catalog has moved on since. */
	pull: { number: number; url: string; state: GitopsBumpRecord["state"] } | null;
}

/** The stored GitOps bump pull requests, keyed by add-on id. */
function bumpsByAddon(rows: GitopsAssemblyInputs["addonRows"]): Map<string, GitopsBumpRecord> {
	const out = new Map<string, GitopsBumpRecord>();
	for (const r of rows) if (r.gitopsBump) out.set(r.addonId, r.gitopsBump);
	return out;
}

/**
 * Splits a deploy's report into the plain warnings and the structured add-on drift rows (#6549).
 *
 * A runner that reports `addon_drift` ALSO puts each entry's sentence in `manifest_warnings`, so a
 * console that predates the structured form still shows the drift. This console renders the
 * structured row, so it drops exactly the `manifest_warnings` entries that a drift entry names as its
 * own `warning`. The pairing is by that exact string, never by the sentence's wording; any other
 * warning, including one that merely mentions an add-on, is kept. A runner that predates
 * `addon_drift` sends no entries, so all of its warnings are kept, its drift sentence among them.
 */
export function splitDeployWarnings(
	report: GitopsStatusReport | null | undefined,
	bumps: ReadonlyMap<string, GitopsBumpRecord> = new Map(),
): {
	warnings: string[];
	addonDrift: AddonDriftRow[];
} {
	const drift = report?.addon_drift ?? [];
	const pullFor = (addonId: string, version: string): AddonDriftRow["pull"] => {
		const b = bumps.get(addonId);
		return b && b.version === version ? { number: b.number, url: b.url, state: b.state } : null;
	};
	const paired = new Set(drift.map((d) => d.warning));
	return {
		warnings: (report?.manifest_warnings ?? []).filter((w) => !paired.has(w)),
		addonDrift: drift.map((d) => ({
			addonId: d.addon_id,
			file: d.file,
			chart: d.chart,
			seededVersion: d.seeded_version,
			desiredVersion: d.desired_version,
			pull: pullFor(d.addon_id, d.desired_version),
		})),
	};
}

/** A gitops-carrying job reduced to what assembly needs. */
export interface GitopsJobFacts {
	status: string;
	errorMessage: string | null;
	createdAt: Date;
	gitops: GitopsStatusReport | null;
	/** `execution_metadata.addon_status` — carries the in-cluster data-service keys. */
	addonStatus: Record<string, AddOnStatusEntry> | null;
}

/** Everything assembleGitopsDeployStatus needs — pure inputs, so the scenario matrix
 *  is unit-testable without a database. */
export interface GitopsAssemblyInputs {
	appsRepo: string | null;
	argocdUrl: string | null;
	lastDeployedAt: Date | null;
	/** Latest terminal DEPLOY job (any outcome); null = never deployed. */
	deployJob: GitopsJobFacts | null;
	/** Latest SUCCESS DETECT_DRIFT job — the day-2 snapshot channel. */
	driftJob: GitopsJobFacts | null;
	/** Designed service names (project_services) — skeleton rows even when unread. */
	designedServices: string[];
	/** Enabled add-on rows with their day-2-refreshed ArgoCD columns. */
	addonRows: {
		addonId: string;
		health: string | null;
		sync: string | null;
		message: string | null;
		/** The GitOps bump pull request on the row (#6549); absent = none. */
		gitopsBump?: GitopsBumpRecord | null;
	}[];
	/** The provider the apps repo's host resolves to (`github` | `gitlab` | `bitbucket`); absent = unknown. */
	appsRepoProvider?: string | null;
	/** The environment's GitOps credential binding (#9423); absent = none. */
	credentialBinding?: GitopsCredentialBindingFacts | null;
	/** The designed services that are public (#10685); absent = none known. */
	publicServices?: string[];
	/** The domain's delegation, checked by the caller (#10685); absent = not checked. */
	delegation?: DnsDelegationStatus | null;
}

const UNKNOWN = "Unknown";

/** The longest upstream reason kept, so one runaway error cannot fill the Deploy tab. */
const CERTIFICATE_REASON_MAX = 500;

/**
 * AWS Certificate Manager's failure, when a deploy's error names one: the aws provider reports a
 * certificate that never validated as "waiting for ACM Certificate (…) to be issued: …", and one ACM
 * refused as "requesting ACM Certificate …". Returns that diagnostic, or null when the error is about
 * something else. Matches the text both as plain lines and inside JSON diagnostics.
 */
export function acmFailureReason(errorMessage: string | null | undefined): string | null {
	const hit = errorMessage?.match(/[^\n"]*ACM Certificate[^\n"]*/);
	return hit ? hit[0].trim().slice(0, CERTIFICATE_REASON_MAX) : null;
}

/** cert-manager's Ready message, with the failing challenge's reason after it when there is one. */
function acmeReason(entry: { reason?: string; message?: string; challenge?: string }): string | null {
	const parts = [entry.message || entry.reason, entry.challenge].filter((p): p is string => !!p);
	return parts.length > 0 ? parts.join(" — ").slice(0, CERTIFICATE_REASON_MAX) : null;
}

/** In-cluster data services ride addon_status under these key prefixes (Go AllAddOnNames). */
const DATA_SERVICE_PREFIXES = ["addon-db-", "addon-cache-", "addon-queue-"] as const;

/**
 * Assemble the Deploy-tab read model from its raw inputs. Pure — the scenario matrix
 * (healthy / mixed / failed-wiring / direct / pre-#574) is locked by unit tests.
 */
export function assembleGitopsDeployStatus(inputs: GitopsAssemblyInputs): GitopsDeployStatus {
	const { deployJob, driftJob } = inputs;

	// The freshest health snapshot wins: a successful day-2 drift read is newer truth
	// than the last deploy's read. Wiring facts (mode / failure) always come from the
	// latest DEPLOY — drift never carries a failed_step.
	const driftIsFresher =
		driftJob?.gitops && (!deployJob || driftJob.createdAt > deployJob.createdAt);
	const snapshot = driftIsFresher ? driftJob.gitops : (deployJob?.gitops ?? null);

	const mode: "gitops" | "direct" =
		snapshot?.mode ?? (inputs.appsRepo ? "gitops" : "direct");
	const appsRepo = snapshot?.apps_repo ?? inputs.appsRepo;

	const lastDeployFailed = deployJob?.status === "FAILED";
	// The failure banner keys off the LATEST deploy only: an old wiring failure that a
	// later deploy fixed must not resurface.
	const failedStep = lastDeployFailed ? (deployJob?.gitops?.failed_step ?? null) : null;
	const failureMessage = failedStep
		? (deployJob?.gitops?.error ?? deployJob?.errorMessage ?? null)
		: null;

	// Fail-loud: a trustworthy service snapshot exists only when SOME gitops-carrying
	// job succeeded past the wiring. A failed wiring or a pre-#574 job ⇒ Unknown rows.
	const statusAvailable = !!snapshot && !snapshot.failed_step;

	// Services: union of the designed set and the snapshot's workloads, so a designed
	// service that never reached the repo still gets an honest Unknown row.
	const services: GitopsComponentRow[] = [];
	// A certificate reason is read from the same snapshot as health (cert-manager) or from the latest
	// deploy's failure (ACM). A reason from the ACM failure goes on every public service: the
	// environment's one certificate covers them all.
	const certificates = statusAvailable ? (snapshot?.certificates ?? {}) : {};
	const acm = lastDeployFailed ? acmFailureReason(deployJob?.errorMessage) : null;
	const publicServices = new Set(inputs.publicServices ?? []);
	const certificateFor = (name: string): ServiceCertificateReason | null => {
		const entry = certificates[name];
		const acme = entry ? acmeReason(entry) : null;
		if (acme) return { source: "acme", reason: acme };
		return acm && publicServices.has(name) ? { source: "acm", reason: acm } : null;
	};
	if (mode === "gitops") {
		const snapshotServices = statusAvailable ? (snapshot?.services ?? {}) : {};
		const names = new Set<string>([
			...inputs.designedServices,
			...Object.keys(snapshotServices),
		]);
		for (const name of [...names].sort()) {
			const entry = snapshotServices[name];
			services.push({
				name,
				health: entry?.health ?? UNKNOWN,
				sync: entry?.sync ?? UNKNOWN,
				message: entry?.message || null,
				certificate: certificateFor(name),
			});
		}
	}

	const addons: GitopsComponentRow[] = inputs.addonRows
		.map((row) => ({
			name: row.addonId,
			health: row.health ?? UNKNOWN,
			sync: row.sync ?? UNKNOWN,
			message: row.message,
		}))
		.sort((a, b) => a.name.localeCompare(b.name));

	// In-cluster data services: present only in addon_status metadata (their synthesized
	// specs have no project_addons rows). Freshest metadata wins, same rule as above.
	const addonStatus =
		(driftIsFresher ? driftJob?.addonStatus : deployJob?.addonStatus) ??
		deployJob?.addonStatus ??
		null;
	const dataServices: GitopsComponentRow[] = Object.entries(addonStatus ?? {})
		.filter(([key]) => DATA_SERVICE_PREFIXES.some((p) => key.startsWith(p)))
		.map(([key, entry]) => ({
			name: key.replace(/^addon-/, ""),
			health: entry.health || UNKNOWN,
			sync: entry.sync || UNKNOWN,
			message: null,
		}))
		.sort((a, b) => a.name.localeCompare(b.name));

	return {
		mode,
		appsRepo: mode === "gitops" ? appsRepo : null,
		argocdApp: mode === "gitops" ? (snapshot?.argocd_app ?? "apps") : null,
		argocdUrl: inputs.argocdUrl,
		revision: statusAvailable ? (snapshot?.revision || null) : null,
		lastDeployAt: inputs.lastDeployedAt?.toISOString() ?? null,
		lastDeployFailed,
		failedStep,
		failureMessage,
		statusAvailable,
		services,
		addons,
		dataServices,
		// Manifest-generation warnings are a DEPLOY-time artifact (drift never regenerates), so they
		// come from the latest deploy's snapshot — valid until the next deploy re-renders. So does the
		// GitOps add-on drift, which is read from the apps repo during that deploy's GitOps write.
		...splitDeployWarnings(deployJob?.gitops, bumpsByAddon(inputs.addonRows)),
		// Like the warnings, a DEPLOY-time artifact: drift never re-decides a namespace's mode.
		byoAdmission: deployJob?.gitops?.byo_admission ?? [],
		byoAdmissionReportAt: deployJob?.gitops?.byo_admission ? deployJob.createdAt.toISOString() : null,
		credential: gitopsCredentialStatus(mode, inputs.appsRepoProvider ?? null, inputs.credentialBinding ?? null),
		delegation: inputs.delegation ?? null,
	};
}

/** The tofu outputs a successful deploy's execution_metadata carries; anything else reads as none. */
const deployOutputsSchema = z.object({ outputs: z.record(z.string(), z.unknown()).optional() });

/** Parse a job row's metadata into GitopsJobFacts; malformed payloads degrade to null. */
function jobFacts(row: {
	status: string;
	error_message: string | null;
	created_at: Date;
	execution_metadata: ExecutionMetadata | null;
}): GitopsJobFacts {
	const meta = row.execution_metadata;
	const gitops = gitopsStatusReportSchema.safeParse(meta?.gitops_status);
	const addonStatus = addonStatusSchema.safeParse(meta?.addon_status);
	return {
		status: row.status,
		errorMessage: row.error_message,
		createdAt: row.created_at,
		gitops: gitops.success ? gitops.data : null,
		addonStatus: addonStatus.success ? addonStatus.data : null,
	};
}

/**
 * Read + assemble the Deploy-tab model for one environment. TENANCY: callers must have
 * verified env ∈ project ∈ caller's org (the server actions do the projects join) —
 * this helper only scopes by project/environment ids, like getIacEnvironment.
 */
export async function readGitopsDeployStatus(
	projectId: string,
	environmentId: string,
): Promise<GitopsDeployStatus> {
	const db = getServiceDb();

	const [repoRow, clusterRow, envRow, deployRow, driftRow, serviceRows, addonRows, bindingRow, dnsRow, outputsRow] =
		await Promise.all([
			db
				.select({ apps_destination_repo: projectRepositories.apps_destination_repo })
				.from(projectRepositories)
				.where(
					and(
						eq(projectRepositories.project_id, projectId),
						eq(projectRepositories.environment_id, environmentId),
					),
				)
				.limit(1)
				.then((r) => r[0]),
			db
				.select({ argocd_url: projectCluster.argocd_url })
				.from(projectCluster)
				.where(
					and(
						eq(projectCluster.project_id, projectId),
						eq(projectCluster.environment_id, environmentId),
					),
				)
				.limit(1)
				.then((r) => r[0]),
			db
				.select({ last_deployed_at: projectEnvironments.last_deployed_at })
				.from(projectEnvironments)
				.where(eq(projectEnvironments.id, environmentId))
				.limit(1)
				.then((r) => r[0]),
			db
				.select({
					status: jobs.status,
					error_message: jobs.error_message,
					created_at: jobs.created_at,
					execution_metadata: jobs.execution_metadata,
				})
				.from(jobs)
				.where(
					and(
						eq(jobs.project_id, projectId),
						eq(jobs.environment_id, environmentId),
						eq(jobs.job_type, "DEPLOY"),
						inArray(jobs.status, ["SUCCESS", "FAILED", "CANCELLED"]),
					),
				)
				.orderBy(desc(jobs.created_at))
				.limit(1)
				.then((r) => r[0]),
			db
				.select({
					status: jobs.status,
					error_message: jobs.error_message,
					created_at: jobs.created_at,
					execution_metadata: jobs.execution_metadata,
				})
				.from(jobs)
				.where(
					and(
						eq(jobs.project_id, projectId),
						eq(jobs.environment_id, environmentId),
						eq(jobs.job_type, "DETECT_DRIFT"),
						eq(jobs.status, "SUCCESS"),
					),
				)
				.orderBy(desc(jobs.created_at))
				.limit(1)
				.then((r) => r[0]),
			db
				.select({ name: projectServices.name, public: projectServices.public })
				.from(projectServices)
				.where(
					and(
						eq(projectServices.project_id, projectId),
						eq(projectServices.environment_id, environmentId),
					),
				),
			db
				.select({
					addon_id: projectAddons.addon_id,
					health: projectAddons.health,
					sync_status: projectAddons.sync_status,
					status_message: projectAddons.status_message,
					gitops_bump: projectAddons.gitops_bump,
				})
				.from(projectAddons)
				.where(
					and(
						eq(projectAddons.project_id, projectId),
						eq(projectAddons.environment_id, environmentId),
						eq(projectAddons.enabled, true),
					),
				),
			db
				.select({
					last_refresh_at: gitopsCredentialBindings.last_refresh_at,
					last_refresh_error: gitopsCredentialBindings.last_refresh_error,
					repos: gitopsCredentialBindings.repos,
					issuer: gitopsCredentialBindings.issuer,
					updated_at: gitopsCredentialBindings.updated_at,
				})
				.from(gitopsCredentialBindings)
				.where(eq(gitopsCredentialBindings.environment_id, environmentId))
				.limit(1)
				.then((r) => r[0]),
			db
				.select({ domain_name: projectDns.domain_name })
				.from(projectDns)
				.where(and(eq(projectDns.project_id, projectId), eq(projectDns.environment_id, environmentId)))
				.limit(1)
				.then((r) => r[0]),
			// The zone's name servers come from the latest SUCCESSFUL deploy: a failed one carries no
			// tofu outputs, and it is exactly when a certificate waits on delegation that it fails.
			db
				.select({ execution_metadata: jobs.execution_metadata })
				.from(jobs)
				.where(
					and(
						eq(jobs.project_id, projectId),
						eq(jobs.environment_id, environmentId),
						eq(jobs.job_type, "DEPLOY"),
						eq(jobs.status, "SUCCESS"),
					),
				)
				.orderBy(desc(jobs.created_at))
				.limit(1)
				.then((r) => r[0]),
		]);

	const appsRepo = repoRow?.apps_destination_repo ?? null;
	// Re-checked on every read of this model and never on a timer of our own (#10685).
	const outputs = deployOutputsSchema.safeParse(outputsRow?.execution_metadata);
	const delegation = await checkDnsDelegation(dnsRow?.domain_name, outputs.success ? outputs.data.outputs : null);
	const provider = appsRepo ? resolveGitProvider(appsRepo, configuredGitProviderHosts()) : null;

	return assembleGitopsDeployStatus({
		appsRepo,
		appsRepoProvider: provider?.ok ? provider.provider : null,
		credentialBinding: bindingRow
			? {
					lastRefreshAt: bindingRow.last_refresh_at,
					lastRefreshError: bindingRow.last_refresh_error,
					coversAppsRepo: appsRepo !== null && bindingRow.repos.includes(appsRepo),
					keysRecorded: bindingRow.issuer !== null,
					registeredAt: bindingRow.updated_at,
				}
			: null,
		argocdUrl: clusterRow?.argocd_url ?? null,
		lastDeployedAt: envRow?.last_deployed_at ?? null,
		deployJob: deployRow ? jobFacts(deployRow) : null,
		driftJob: driftRow ? jobFacts(driftRow) : null,
		designedServices: serviceRows.map((r) => r.name),
		publicServices: serviceRows.filter((r) => r.public).map((r) => r.name),
		delegation,
		addonRows: addonRows.map((r) => ({
			addonId: r.addon_id,
			health: r.health,
			sync: r.sync_status,
			message: r.status_message,
			gitopsBump: r.gitops_bump,
		})),
	});
}
