// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Which config_snapshot keys a runner can decode, and the snapshot served to one that cannot.
//
// The runner decodes `config_snapshot` STRICTLY (apps/runner assertNoUnknownSnapshotKeys, #1973) —
// down into `addons[]` — so a key it has no field for fails the job outright. A runner built before a
// key existed must therefore never be served it. Each new key is tied to a capability the runner names
// on every request in the `X-Runner-Capabilities` header (Go: types.RunnerCapabilitiesHeader /
// RunnerSnapshotCapabilities); a runner that names none — every runner built before the header — is
// served the snapshot exactly as it was before the key.
//
// Four cases are refused instead of stripped — a DEPLOY holding an OCI BYO chart, and any job
// carrying `iac_engine`, `resource_name` or a service's `public`/`hostname` — see refusalForRunner.
//
// Applied at CLAIM, to the copy in the response: the stored snapshot, and the signature verified over
// it, are unchanged. The two halves are pinned by the shared fixtures in
// packages/core/types/testdata/snapshot-capabilities (this side's test, and the runner's
// snapshot_capabilities_test.go, which decodes the stripped one the way an old runner does).

/** The request header a runner lists its capabilities in. Mirrors Go `types.RunnerCapabilitiesHeader`. */
export const RUNNER_CAPABILITIES_HEADER = "X-Runner-Capabilities";

/** The runner reads `addons[].byo` (#6445). Mirrors Go `types.RunnerCapabilityAddonByoMarker`. */
export const RUNNER_CAPABILITY_ADDON_BYO_MARKER = "addon-byo-marker";

/**
 * The runner reads the top-level `preview_namespace_prefix` (#6494). Mirrors Go
 * `types.RunnerCapabilityPreviewNamespacePrefix`. Stripped, never refused: the key only feeds a
 * Deploy-tab warning, so an older runner deploys exactly as before, minus that warning.
 */
export const RUNNER_CAPABILITY_PREVIEW_NAMESPACE_PREFIX = "preview-namespace-prefix";

/** The top-level snapshot key {@link RUNNER_CAPABILITY_PREVIEW_NAMESPACE_PREFIX} gates. */
const PREVIEW_NAMESPACE_PREFIX_KEY = "preview_namespace_prefix";

/**
 * The runner reads the top-level `placement_host_namespaces` (#6551). Mirrors Go
 * `types.RunnerCapabilityPlacementHostNamespaces`. Stripped, never refused: a runner that reads it
 * refuses a namespace deploy WITHOUT it, while an older runner never checked a placement namespace
 * against the host, so it deploys exactly as it did. The attach-time check in the console
 * (lib/validations/placement-namespace.ts) applies whichever runner claims the job.
 */
export const RUNNER_CAPABILITY_PLACEMENT_HOST_NAMESPACES = "placement-host-namespaces";

/** The top-level snapshot key {@link RUNNER_CAPABILITY_PLACEMENT_HOST_NAMESPACES} gates. */
const PLACEMENT_HOST_NAMESPACES_KEY = "placement_host_namespaces";

/**
 * The runner reads the top-level `byo_admission` (#6541). Mirrors Go
 * `types.RunnerCapabilityByoAdmission`. Stripped, never refused: an older runner decides a BYO
 * namespace's admission mode from whether the namespace exists, as it always did, and does not apply
 * the environment's enforce setting. The setting's dialog says so, and the Deploy tab shows the mode
 * each namespace actually got.
 */
export const RUNNER_CAPABILITY_BYO_ADMISSION = "byo-admission";

/** The top-level snapshot key {@link RUNNER_CAPABILITY_BYO_ADMISSION} gates. */
const BYO_ADMISSION_KEY = "byo_admission";

/**
 * The runner reads the top-level `iac_engine` and resolves the OpenTofu engine per environment
 * (IAC-P2, docs/design/iac-engine-selection.md §2.1). Mirrors Go `types.RunnerCapabilityIacEngineSelect`.
 *
 * REFUSED, never stripped. A runner without it runs the engine baked into its image, which can be
 * older than the engine that last applied the environment: that is the downgrade the ratchet forbids,
 * because OpenTofu does not promise that an older release can read state a newer one wrote. So a job
 * whose snapshot carries the key needs this capability, in SQL (`job_required_capabilities`) and here
 * ({@link refusalForRunner}).
 */
export const RUNNER_CAPABILITY_IAC_ENGINE_SELECT = "iac-engine-select";

/** The top-level snapshot key {@link RUNNER_CAPABILITY_IAC_ENGINE_SELECT} gates. */
const IAC_ENGINE_KEY = "iac_engine";

/**
 * The runner reads the top-level `resource_name` and names a project's cloud and cluster objects from
 * it (projects.resource_name). Mirrors Go `types.RunnerCapabilityProjectResourceName`.
 *
 * REFUSED, never stripped. A runner without it decodes the snapshot strictly, so the key fails the job;
 * and served without the key it would name the project's objects from the display name, which a
 * runner that has it would then rename (a replacement, for a cluster). The key is on the snapshot only
 * for a project created since the column existed, so every older project's jobs are served to any
 * runner exactly as before. SQL half: `job_required_capabilities` in lib/db/programmables.sql.
 */
export const RUNNER_CAPABILITY_PROJECT_RESOURCE_NAME = "project-resource-name";

/** The top-level snapshot key {@link RUNNER_CAPABILITY_PROJECT_RESOURCE_NAME} gates. */
const RESOURCE_NAME_KEY = "resource_name";

/**
 * The runner reads `services[].public` and `services[].hostname` (#10685) and renders an Ingress only
 * for a public service, at its own hostname. Mirrors Go `types.RunnerCapabilityServiceExposure`.
 *
 * REFUSED, never stripped. The console writes either key only where it differs from what an older
 * runner does anyway (public exactly when the environment has a domain), so every snapshot WITHOUT them
 * is served to any runner as before. A snapshot WITH them says something an older runner would not do:
 * stripping `public: false` would put a private service on the internet, and stripping `hostname`
 * would publish it under another name. SQL half: `job_required_capabilities` in lib/db/programmables.sql.
 */
export const RUNNER_CAPABILITY_SERVICE_EXPOSURE = "service-exposure";

/** The per-service snapshot keys {@link RUNNER_CAPABILITY_SERVICE_EXPOSURE} gates. */
const SERVICE_EXPOSURE_KEYS: readonly string[] = ["public", "hostname"];

/** Whether any service on `snapshot` carries `public` or `hostname`. */
export function snapshotCarriesServiceExposure(snapshot: Record<string, unknown>): boolean {
	const services = snapshot.services;
	if (!Array.isArray(services)) return false;
	return services.some(
		(s: unknown) =>
			s !== null && typeof s === "object" && !Array.isArray(s) && SERVICE_EXPOSURE_KEYS.some((k) => k in s),
	);
}

/**
 * The runner reads the top-level `environment_tier` (#10725), and a Hetzner production environment then
 * gets three control-plane nodes behind an API load balancer. Mirrors Go
 * `types.RunnerCapabilityEnvironmentTier`.
 *
 * REFUSED, never stripped. A runner without it decodes the snapshot strictly, so the key fails the job;
 * and served without the key it would build a new production cluster with ONE node, which then stays
 * at one (an existing cluster keeps the size it runs). The key is on the snapshot only for a plan or a
 * deploy of a Hetzner production environment that has never been deployed
 * ({@link environmentTierSnapshot}), so every existing cluster's jobs are served to any runner exactly
 * as before. Such a plan or deploy is refused BEFORE it is queued when the job's live runners all lack
 * the capability ({@link environmentTierQueueRefusal}); the claim-time refusal below and the SQL half
 * (`job_required_capabilities` in lib/db/programmables.sql) cover a runner that comes up later.
 */
export const RUNNER_CAPABILITY_ENVIRONMENT_TIER = "environment-tier";

/** The top-level snapshot key {@link RUNNER_CAPABILITY_ENVIRONMENT_TIER} gates. */
const ENVIRONMENT_TIER_KEY = "environment_tier";

/** What a self-operated runner's person is told when it cannot build a new Hetzner production cluster. */
export const ENVIRONMENT_TIER_RUNNER_REFUSAL = `A new production environment on Hetzner gets three control-plane nodes behind a load balancer, and that needs a newer runner (one that sends the ${RUNNER_CAPABILITY_ENVIRONMENT_TIER} capability). Update the runner, then run the job again.`;

/** The environment fields {@link environmentTierSnapshot} decides from. */
export interface EnvironmentTierInput {
	/** The cloud the job runs on (`cloud_identities.provider`). */
	provider: string;
	/** `project_environments.stage`: the tier enum. */
	stage: string;
	/** `project_environments.status`. */
	status: string;
	/** `project_environments.last_deployed_at`: null when never deployed successfully. */
	lastDeployedAt: Date | string | null;
	/** The job being built. */
	jobKind: "plan" | "deploy" | "destroy" | "drift";
}

/**
 * The snapshot's `environment_tier`, or `null` to leave the key off (#10725). Set ONLY for a plan or a
 * deploy of a Hetzner production environment with no cluster to keep: never deployed, or destroyed
 * since. Everywhere else the template's answer without the key is the same — an existing cluster keeps
 * the size it runs, and every other cloud and tier is unaffected — so those jobs freeze the same
 * snapshot bytes as before and any runner decodes them.
 */
export function environmentTierSnapshot(input: EnvironmentTierInput): "production" | null {
	if (input.provider !== "hetzner" || input.stage !== "production") return null;
	if (input.jobKind !== "plan" && input.jobKind !== "deploy") return null;
	const noClusterToKeep = input.lastDeployedAt === null || input.status === "DESTROYED";
	return noClusterToKeep ? "production" : null;
}

/** The live runners that could claim a job, split by who runs them and whether they read the tier. */
export interface LiveRunnerPool {
	/** Live self-operated runners of the org that advertise {@link RUNNER_CAPABILITY_ENVIRONMENT_TIER}. */
	selfCapable: number;
	/** Live self-operated runners of the org that do not. */
	selfIncapable: number;
	/** Live managed runners that advertise it. */
	managedCapable: number;
	/** Live managed runners that do not. */
	managedIncapable: number;
}

/**
 * Why a plan or deploy whose snapshot carries `environment_tier` must not be QUEUED, or `null` when it
 * may be: refused when runners that could claim it are live and none of them reads the key, so the
 * person is told before anything is queued rather than shown a failed job. When no runner is live at
 * all the job is queued like every other job (it waits, and "Waiting for a runner" fires); whichever runner
 * then claims it is held to the same rule by {@link refusalForRunner}.
 */
export function environmentTierQueueRefusal(pool: LiveRunnerPool): string | null {
	if (pool.selfCapable + pool.managedCapable > 0) return null;
	if (pool.selfIncapable > 0) return ENVIRONMENT_TIER_RUNNER_REFUSAL;
	if (pool.managedIncapable > 0) return MANAGED_RUNNER_UPDATING;
	return null;
}

/**
 * Whether {@link iacEngineSnapshot} writes `iac_engine` onto new snapshots. TRUE since runner 0.20.0,
 * the first release that models the key and advertises {@link RUNNER_CAPABILITY_IAC_ENGINE_SELECT}
 * (#9207). The spec's ordering rule (§9): the console's snapshot change was merged dark and turned on
 * once that runner shipped, after a release note told self-host operators to update.
 *
 * What being live means: every job for an environment with a pin or a last-applied engine carries the
 * key, so a runner older than 0.20.0 is refused it with "update the runner" ({@link refusalForRunner})
 * rather than run on its baked engine. There is no grace period (maintainer ruling 2026-12-10).
 */
export const IAC_ENGINE_SNAPSHOT_LIVE = true;

/** The environment's engine selection input, the snapshot's `iac_engine`. Mirrors Go `types.EngineSelection`. */
interface IacEngineSelection {
	/** `project_environments.engine_pin`: the owner's exact OpenTofu version, or null. */
	pin: string | null;
	/** `project_environments.engine_last_applied`: the ratchet, or null when never applied. */
	last_applied: string | null;
}

/**
 * The `iac_engine` value for an environment, or `null` to leave the key off the snapshot: when `live`
 * is false (a caller's override; the default is {@link IAC_ENGINE_SNAPSHOT_LIVE}), and when the
 * environment has neither a pin nor a last-applied engine.
 * The second is what the resolver reads from an absent key anyway ("no pin, never applied", §2.5),
 * so such an environment freezes the same snapshot bytes as before and needs no new runner.
 */
export function iacEngineSnapshot(
	environment: { engine_pin: string | null; engine_last_applied: string | null },
	live = IAC_ENGINE_SNAPSHOT_LIVE,
): IacEngineSelection | null {
	if (!live) return null;
	if (environment.engine_pin === null && environment.engine_last_applied === null) return null;
	return { pin: environment.engine_pin, last_applied: environment.engine_last_applied };
}

/** The capabilities a runner advertised, from its header value (`null` when it sent none). */
export function parseRunnerCapabilities(header: string | null): ReadonlySet<string> {
	if (!header) return new Set();
	return new Set(
		header
			.split(",")
			.map((c) => c.trim())
			.filter(Boolean),
	);
}

/** The ids of the add-ons in `snapshot` that are OCI bring-your-own charts: marked `byo`, not git. */
export function ociByoAddOnIds(snapshot: Record<string, unknown>): string[] {
	const addons = snapshot.addons;
	if (!Array.isArray(addons)) return [];
	const out: string[] = [];
	for (const a of addons) {
		if (a === null || typeof a !== "object") continue;
		const entries = new Map(Object.entries(a));
		if (entries.get("byo") === true && entries.get("source") !== "git") {
			const id = entries.get("id");
			out.push(typeof id === "string" ? id : "");
		}
	}
	return out;
}

/** The job types whose runner deploys add-ons from the snapshot — the ones the BYO marker matters to. */
const ADDON_DEPLOYING_JOB_TYPES: ReadonlySet<string> = new Set(["DEPLOY"]);

/**
 * Why this job must NOT be served to a runner with `capabilities`, or `null` when it may be.
 *
 * FAIL CLOSED, for five cases. A job whose snapshot carries `environment_tier` (#10725) on a runner
 * without {@link RUNNER_CAPABILITY_ENVIRONMENT_TIER} is refused like `resource_name`. The first is any job whose snapshot carries `iac_engine` (IAC-P2) on a
 * runner without {@link RUNNER_CAPABILITY_IAC_ENGINE_SELECT}: see `iacEngineRefusal`. The second is any
 * job whose snapshot carries `resource_name` on a runner without
 * {@link RUNNER_CAPABILITY_PROJECT_RESOURCE_NAME}: see `resourceNameRefusal`. The third is any job
 * whose snapshot carries a service's `public` or `hostname` on a runner without
 * {@link RUNNER_CAPABILITY_SERVICE_EXPOSURE}: see `serviceExposureRefusal`.
 *
 * The last is an OCI BYO chart. Stripping `byo` is safe when every BYO chart in the snapshot is a git
 * source: a runner without the capability still recognises those as BYO by their source and pins
 * them to the hardened project. An OCI BYO chart has no such signal — to that runner it is a plain
 * Helm add-on, rendered under the catalogue's project with no namespace check — and on a cluster a
 * newer runner already migrated, its re-apply would move the Application back. So a DEPLOY whose
 * snapshot holds an OCI BYO chart is refused to such a runner, with the fix in the reason, rather
 * than served stripped.
 *
 * Most such jobs never reach this check (#6458). The claim route passes the runner's capabilities into
 * claim_next_job, which stamps them on runners.capabilities and leaves a job needing one the runner
 * lacks QUEUED while a LIVE (heartbeating and claiming) runner in the job's pool advertises it — so
 * in a MIXED pool during a rollout the newer runner takes it, however long other gates hold the job.
 * The SQL half of this rule is `job_required_capabilities` in lib/db/programmables.sql (stored on jobs.required_capabilities by a
 * trigger), pinned to this one over the shared fixtures by
 * tests/integration/claim-capability-skip.test.ts. When NO live runner in the pool has the capability,
 * nobody else could run the job, so the incapable runner is handed it and this check fails it: a job
 * no runner can run does not wait forever, saying nothing. This check also still fails an ASSIGNED
 * job at once (no other runner may claim it), and stays as the defence should the SQL reading ever
 * disagree with this one. The claim route fails the job through
 * recordJobFailed, so the environment, the promotion and the alert follow as for any failure.
 *
 * `operator` says who runs the runner. Where the advice differs, the sentence addresses who can act: a
 * self-operated runner's operator updates it; on Alethia's managed pool only Alethia can, so the person
 * is told to run the job again shortly (the claim route also raises a platform alert).
 */
export function refusalForRunner(
	jobType: string,
	snapshot: Record<string, unknown>,
	capabilities: ReadonlySet<string>,
	operator: RunnerOperator = "self",
): string | null {
	const engine = iacEngineRefusal(snapshot, capabilities);
	if (engine) return engine;
	const resourceName = resourceNameRefusal(snapshot, capabilities, operator);
	if (resourceName) return resourceName;
	const exposure = serviceExposureRefusal(snapshot, capabilities, operator);
	if (exposure) return exposure;
	if (!capabilities.has(RUNNER_CAPABILITY_ENVIRONMENT_TIER) && ENVIRONMENT_TIER_KEY in snapshot) {
		return operator === "managed" ? MANAGED_RUNNER_UPDATING : ENVIRONMENT_TIER_RUNNER_REFUSAL;
	}
	if (capabilities.has(RUNNER_CAPABILITY_ADDON_BYO_MARKER) || !ADDON_DEPLOYING_JOB_TYPES.has(jobType)) {
		return null;
	}
	const oci = ociByoAddOnIds(snapshot);
	if (oci.length === 0) return null;
	const named = oci.filter(Boolean).map((id) => `“${id}”`).join(", ");
	return `This project deploys a bring-your-own OCI chart${named ? ` (${named})` : ""}, which needs a runner newer than runner-v0.8.0 — one that reads the BYO chart marker (it sends the ${RUNNER_CAPABILITY_ADDON_BYO_MARKER} capability). Update the runner, then deploy again.`;
}

/**
 * Why a job whose snapshot carries `iac_engine` must not be served to a runner with `capabilities`,
 * or `null` when it may be. Any job type: the runner decodes the snapshot strictly whatever the job,
 * and every job that runs `tofu` for the environment must run the engine the console chose for it.
 */
function iacEngineRefusal(snapshot: Record<string, unknown>, capabilities: ReadonlySet<string>): string | null {
	if (capabilities.has(RUNNER_CAPABILITY_IAC_ENGINE_SELECT) || !(IAC_ENGINE_KEY in snapshot)) return null;
	return `This environment needs a runner that chooses its OpenTofu engine (it sends the ${RUNNER_CAPABILITY_IAC_ENGINE_SELECT} capability). An older runner would run the engine baked into its image, which can be older than the one that last applied this environment, and Alethia never applies an environment with an older engine. Update the runner, then run the job again.`;
}

/**
 * Why a job whose snapshot carries `resource_name` must not be served to a runner with `capabilities`,
 * or `null` when it may be. Any job type, for the same reason as {@link iacEngineRefusal}.
 */
function resourceNameRefusal(
	snapshot: Record<string, unknown>,
	capabilities: ReadonlySet<string>,
	operator: RunnerOperator,
): string | null {
	if (capabilities.has(RUNNER_CAPABILITY_PROJECT_RESOURCE_NAME) || !(RESOURCE_NAME_KEY in snapshot)) return null;
	if (operator === "managed") return MANAGED_RUNNER_UPDATING;
	return `This project needs a newer runner: one that names cloud and cluster objects from the project's address (it sends the ${RUNNER_CAPABILITY_PROJECT_RESOURCE_NAME} capability). Update the runner, then run the job again.`;
}

/**
 * Why a job whose snapshot carries `services[].public` or `services[].hostname` must not be served to
 * a runner with `capabilities`, or `null` when it may be. Any job type, for the same reason as
 * {@link iacEngineRefusal}, and so the SQL half can read the snapshot alone.
 */
function serviceExposureRefusal(
	snapshot: Record<string, unknown>,
	capabilities: ReadonlySet<string>,
	operator: RunnerOperator,
): string | null {
	if (capabilities.has(RUNNER_CAPABILITY_SERVICE_EXPOSURE) || !snapshotCarriesServiceExposure(snapshot)) return null;
	if (operator === "managed") return MANAGED_RUNNER_UPDATING;
	return `This environment sets which services are public, or a service's hostname, and needs a newer runner: one that publishes only public services, each at its own hostname (it sends the ${RUNNER_CAPABILITY_SERVICE_EXPOSURE} capability). An older runner would publish every service once the environment has a domain. Update the runner, then run the job again.`;
}

/** What a person is told when Alethia's own runner cannot run their job yet: nothing for them to update. */
export const MANAGED_RUNNER_UPDATING = "Alethia's runners are updating. Run the job again in a few minutes.";

/** Who runs a runner (runners.operator): Alethia's managed pool, or the customer. */
export type RunnerOperator = "managed" | "self";

/** Each gated top-level snapshot key and the capability a runner names to be served it. */
const TOP_LEVEL_GATES: ReadonlyArray<{ capability: string; key: string }> = [
	{ capability: RUNNER_CAPABILITY_PREVIEW_NAMESPACE_PREFIX, key: PREVIEW_NAMESPACE_PREFIX_KEY },
	{ capability: RUNNER_CAPABILITY_PLACEMENT_HOST_NAMESPACES, key: PLACEMENT_HOST_NAMESPACES_KEY },
	{ capability: RUNNER_CAPABILITY_BYO_ADMISSION, key: BYO_ADMISSION_KEY },
];

/**
 * The snapshot to serve a runner with `capabilities`: `snapshot` itself when it can read every key,
 * otherwise a copy without the keys it cannot — `addons[].byo` and the top-level
 * `preview_namespace_prefix`, `placement_host_namespaces` and `byo_admission`, each gated by its own
 * capability. Never mutates the input.
 */
export function snapshotForRunner(
	snapshot: Record<string, unknown>,
	capabilities: ReadonlySet<string>,
): Record<string, unknown> {
	let served = snapshot;
	for (const gate of TOP_LEVEL_GATES) {
		served = withoutTopLevelKey(served, capabilities, gate.capability, gate.key);
	}
	return withoutByoMarker(served, capabilities);
}

/** `snapshot` without the top-level `key` unless the runner advertises `capability` (#6494, #6551, #6541). */
function withoutTopLevelKey(
	snapshot: Record<string, unknown>,
	capabilities: ReadonlySet<string>,
	capability: string,
	key: string,
): Record<string, unknown> {
	if (capabilities.has(capability)) return snapshot;
	if (!(key in snapshot)) return snapshot;
	return Object.fromEntries(Object.entries(snapshot).filter(([k]) => k !== key));
}

/** `snapshot` without `addons[].byo` unless the runner reads it (#6445). */
function withoutByoMarker(
	snapshot: Record<string, unknown>,
	capabilities: ReadonlySet<string>,
): Record<string, unknown> {
	if (capabilities.has(RUNNER_CAPABILITY_ADDON_BYO_MARKER)) return snapshot;
	const addons = snapshot.addons;
	if (!Array.isArray(addons)) return snapshot;
	if (!addons.some((a) => a !== null && typeof a === "object" && "byo" in a)) return snapshot;
	return {
		...snapshot,
		addons: addons.map((a: unknown) => {
			if (a === null || typeof a !== "object" || !("byo" in a)) return a;
			return Object.fromEntries(Object.entries(a).filter(([key]) => key !== "byo"));
		}),
	};
}
