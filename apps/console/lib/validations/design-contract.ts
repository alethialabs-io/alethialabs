// SPDX-FileCopyrightText: 2027 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The wave-1 design contract (#10680): every service and cluster field the wave-1 lanes read and
// write, defined ONCE — here for TypeScript, and in packages/core/types/project_config.go
// (`DesignContractFields` plus the struct fields tagged `contract:"design"`) for Go.
//
// A CONTRACT, NOT A FEATURE. Nothing here renders a control, writes a column or changes a manifest.
// Each field carries:
//   - its zod schema (the JSON Schema `get_design_schema` serves is generated from it,
//     `designContractJsonSchema`);
//   - its default for a NEW design;
//   - its GATE (`offered`): false until the lane named as its `owner` lands. An un-offered field is
//     hidden by the console and REFUSED by the design validator with a sentence — never accepted and
//     silently dropped, which is what an unknown key on a service used to get;
//   - its per-cloud availability: a cloud that cannot honour it states why, in the sentence the
//     console shows. A cloud absent from `unavailable` honours it.
//
// Both halves render the same fixture, apps/console/tests/fixtures/design-contract/contract.json
// (Go: TestDesignContractFixture; TS: tests/validations/design-contract.test.ts). A field on one side
// only, or a different shape, default, gate or availability, fails one of them.
//
// ZOD ONLY, ON PURPOSE. This module is imported by `project-form.schema.ts`, which ships in several
// routes' first-load bundles, so it pulls in no drizzle, no catalog data and no component code.

import { z } from "zod";
import { PROVISIONABLE_CLOUDS, type CloudSlug } from "@repo/cloud-catalog";

/**
 * The clouds every contract field states its availability on: the provisionable clouds, from the
 * catalog. A cloud that becomes provisionable changes the fixture, so the Go half
 * (`DesignContractClouds`) has to state it too.
 */
export const DESIGN_CONTRACT_CLOUDS: readonly CloudSlug[] = PROVISIONABLE_CLOUDS;

/** One contract cloud. */
export type DesignContractCloud = CloudSlug;

/** The design kinds the contract adds fields to. */
export type DesignContractKind = "service" | "cluster";

/** A JSON value, as a contract default is written. */
type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

/** One field of the contract. Mirrors Go's `DesignContractField`. */
export interface DesignContractField {
	kind: DesignContractKind;
	/** The JSON key on the design and on the config snapshot. */
	key: string;
	/** What a person reads; the gate's refusal names it. */
	label: string;
	/** What a NEW design gets when it says nothing. null: absent — the field's doc says what that means. */
	default: JsonValue;
	/** The gate: false until the owning lane renders the field. */
	offered: boolean;
	/** The issue that builds the field. */
	owner: number;
	/** Each cloud that CANNOT honour the field, with the sentence the console shows. */
	unavailable: Partial<Record<DesignContractCloud, string>>;
}

// ── Reasons both languages show, word for word (Go: the *Reason constants) ──────────────────────

/** Refuses `control_plane_nodes: 2`. */
export const CONTROL_PLANE_QUORUM_REASON =
	"Choose 1 or 3 control-plane nodes. etcd needs a majority of nodes to agree, so 2 nodes survive no failure that 1 node does not — and add a second node that can fail.";
/** Refuses a hostname on a service that is not public. */
export const HOSTNAME_REQUIRES_PUBLIC_REASON =
	"A hostname applies only to a public service. Make the service public, or clear the hostname.";
/** Refuses `disruption_budget.max_unavailable: 0`. */
export const DISRUPTION_BUDGET_ZERO_REASON =
	"Allow at least 1 pod to be unavailable. A budget of 0 blocks every node drain, so a cluster upgrade would never finish.";
/** Refuses a cron job with no schedule. */
export const SCHEDULE_REQUIRED_REASON = "A cron job needs a schedule";
/** Refuses a schedule on anything but a cron job. */
export const SCHEDULE_ONLY_CRONJOB_REASON = "A schedule applies only to a cron job";
/** Refuses a schedule that is not five cron fields or a macro. */
export const SCHEDULE_FORMAT_REASON = "Use five cron fields (e.g. */5 * * * *) or @hourly, @daily, @weekly, @monthly";
/** Refuses `retries` on a deployment. */
export const RETRIES_ONLY_JOBS_REASON = "Retries apply only to a job or a cron job";
/** Refuses a probe, a disruption budget or an autoscaler on a job or cron job. */
export const KEEPS_RUNNING_ONLY_REASON = "This applies only to a service that keeps running, not to a job";
/** Refuses an autoscaler whose maximum is below its minimum. */
export const AUTOSCALE_RANGE_REASON = "Maximum pods must be at least minimum pods";
/** Refuses an HTTP check without a URL path. */
export const PROBE_HTTP_PATH_REASON = "An HTTP check needs a path starting with /";
/** Refuses the same port number and protocol twice. */
export const PORT_DUPLICATE_REASON = "This port is listed twice. List each port and protocol once.";
/** Refuses two ports with one name. */
export const PORT_NAME_DUPLICATE_REASON = "Two ports have this name. Give each port its own name.";
/** Refuses port 80 anywhere but first. */
export const PORT_EIGHTY_FIRST_REASON =
	"Port 80 can only be the first port: the service already answers on port 80 for its first port.";
/** Refuses a `value` on a secret environment variable. */
export const SECRET_VALUE_NOT_IN_DESIGN_REASON =
	"A secret's value is never part of the design. Set it with the write-only secret input, or from stdin with the CLI; the design keeps only its reference.";

// ── Defaults (Go: DefaultServiceRetries, DefaultServiceMaxUnavailable, DefaultControlPlaneNodes) ─

/** Kubernetes' own Job backoffLimit — what `retries` means when absent. */
export const DEFAULT_SERVICE_RETRIES = 6;
/** The disruption budget a deployment gets when it names none. */
export const DEFAULT_SERVICE_MAX_UNAVAILABLE = 1;
/** A new service is private (DECISIONS SL-D19). See `public` in the field table for existing ones. */
export const DEFAULT_SERVICE_PUBLIC = false;

/**
 * The control-plane size a cluster gets when the design says nothing (BETA-SPEC GP-D1-12): 3 for a
 * production environment on Hetzner, 1 for any other Hetzner environment, and null — not applicable —
 * on a cloud that runs its own control plane.
 */
export function defaultControlPlaneNodes(
	cloud: DesignContractCloud,
	stage: "development" | "staging" | "production",
): number | null {
	if (cloud !== "hetzner") return null;
	return stage === "production" ? 3 : 1;
}

// ── Field schemas ──────────────────────────────────────────────────────────────────────────────

/** An environment variable name as a pod accepts it. */
const envNameSchema = z
	.string()
	.min(1, "Env var name is required")
	.regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "Use letters, digits and underscores, not starting with a digit");

/** A container port. Shared with the form's `ports` (project-form.schema.ts re-exports it). */
export const designContractPortSchema = z.object({
	name: z.string().optional(),
	container_port: z.number().int().min(1).max(65535),
	protocol: z.enum(["TCP", "UDP"]).optional(),
});

/** A cron schedule: five fields, or one macro. Go: manifests.cronScheduleRe, character for character. */
const CRON_RE =
	/^(@(yearly|annually|monthly|weekly|daily|hourly)|[0-9A-Za-z*?,/-]+( [0-9A-Za-z*?,/-]+){4})$/;

/**
 * An HTTP probe path: a leading slash, then URL path and query characters only (Go:
 * manifests.probePathRe). There is no host field — a probe reaches only the pod.
 */
const PROBE_PATH_RE = /^\/[A-Za-z0-9._~!$&'()*+,;=:@%/?-]{0,1000}$/;

/** A split readiness or liveness probe, with its timing. Mirrors Go's `ServiceProbe`. */
const designContractProbeSchema = z
	.object({
		type: z.enum(["http", "tcp"]),
		path: z.string().optional(),
		port: z.number().int().min(1).max(65535),
		initial_delay_seconds: z.number().int().min(0).max(3600).optional(),
		period_seconds: z.number().int().min(1).max(3600).optional(),
		failure_threshold: z.number().int().min(1).max(100).optional(),
	})
	.superRefine((probe, ctx) => {
		if (probe.type === "http" && !PROBE_PATH_RE.test(probe.path ?? "")) {
			ctx.addIssue({ code: "custom", path: ["path"], message: PROBE_HTTP_PATH_REASON });
		}
	});

/** A deployment's PodDisruptionBudget. Mirrors Go's `ServiceDisruptionBudget`. */
const disruptionBudgetSchema = z.object({
	max_unavailable: z
		.number()
		.int()
		.min(0)
		.max(100)
		.superRefine((n, ctx) => {
			if (n === 0) ctx.addIssue({ code: "custom", message: DISRUPTION_BUDGET_ZERO_REASON });
		}),
});

/** A deployment's HorizontalPodAutoscaler on CPU. Mirrors Go's `ServiceAutoscale`. */
const autoscaleSchema = z
	.object({
		min_replicas: z.number().int().min(1).max(100),
		max_replicas: z.number().int().min(1).max(100),
		cpu_target_percent: z.number().int().min(10).max(95),
	})
	.superRefine((a, ctx) => {
		if (a.max_replicas < a.min_replicas) {
			ctx.addIssue({ code: "custom", path: ["max_replicas"], message: AUTOSCALE_RANGE_REASON });
		}
	});

/**
 * A secret environment variable: its name in the pod and the reference to its value in the cloud's
 * secret store, which the write-only secret action (#10684) writes. STRICT, and a `value` key is
 * refused with the reason: the design must not be able to carry one even by mistake.
 */
const secretEnvSchema = z.strictObject(
	{
		name: envNameSchema,
		ref: z
			.string()
			.min(1, "A secret reference is required")
			.max(512)
			.regex(/^[A-Za-z0-9/_.:-]+$/, "A secret reference is a store path, not a value"),
	},
	{
		error: (issue) =>
			issue.code === "unrecognized_keys" && issue.keys.some((key) => key === "value")
				? SECRET_VALUE_NOT_IN_DESIGN_REASON
				: undefined,
	},
);

/** The DNS label a public service answers on under the project's domain. */
const hostnameSchema = z
	.string()
	.regex(
		/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/,
		"Use one DNS label: lowercase letters, digits and hyphens, at most 63, not starting or ending with a hyphen",
	);

/** Control-plane nodes: 1, or 3 behind an API load balancer. */
const controlPlaneNodesSchema = z
	.number()
	.int()
	.min(1, CONTROL_PLANE_QUORUM_REASON)
	.max(3, CONTROL_PLANE_QUORUM_REASON)
	.superRefine((n, ctx) => {
		if (n === 2) ctx.addIssue({ code: "custom", message: CONTROL_PLANE_QUORUM_REASON });
	});

/**
 * The service fields of the contract. `ports` already exists on every service; the rest are new and
 * optional. Mirrors the `contract:"design"` fields of Go's `ProjectServiceConfig`.
 */
export const serviceContractSchema = z.object({
	ports: z.array(designContractPortSchema),
	schedule: z.string().regex(CRON_RE, SCHEDULE_FORMAT_REASON).optional(),
	retries: z.number().int().min(0).max(10).optional(),
	readiness_probe: designContractProbeSchema.optional(),
	liveness_probe: designContractProbeSchema.optional(),
	disruption_budget: disruptionBudgetSchema.optional(),
	autoscale: autoscaleSchema.optional(),
	public: z.boolean().optional(),
	hostname: hostnameSchema.optional(),
	secret_env: z.array(secretEnvSchema).optional(),
});

/** The cluster fields of the contract. Mirrors the `contract:"design"` fields of Go's `ProjectClusterConfig`. */
export const clusterContractSchema = z.object({
	control_plane_nodes: controlPlaneNodesSchema.optional(),
});

// ── The table ─────────────────────────────────────────────────────────────────────────────────

const PUBLIC_HOSTNAME_UNBUILT = "Public hostnames are built for AWS, Azure and Hetzner. On this cloud a service stays private.";
const SECRET_ENV_UNBUILT =
	"Secret environment variables need a secret store Alethia writes to, read by each service with its own identity. That is built for AWS Secrets Manager and Azure Key Vault, not for this cloud yet.";
const SECRET_ENV_HETZNER =
	"Secret environment variables need a secret store each service reads with its own identity. On Hetzner the in-cluster Vault has no per-service access and no keyless way to write a value, so this is not built there yet.";

/**
 * Every contract field, in the order Go's `DesignContractFields` lists it.
 *
 * `public` — THE MIGRATION RULE for the lane that adds the column (#10685): a NEW service is created
 * `public: false`; an EXISTING service in a project that has a domain today is backfilled `true`, so
 * no hostname that answers today is taken away; an existing service in a project with no domain is
 * backfilled `false`. Until then the field is absent and the renderer keeps today's behaviour.
 *
 * `hostname` — null means the service's name; only meaningful while `public` is true.
 * `readiness_probe` / `liveness_probe` — null falls back to the service's single `probe`.
 * `control_plane_nodes` — null means `defaultControlPlaneNodes(cloud, stage)`.
 */
export const DESIGN_CONTRACT_FIELDS: readonly DesignContractField[] = [
	{ kind: "service", key: "ports", label: "Ports", default: [], offered: true, owner: 10681, unavailable: {} },
	{ kind: "service", key: "schedule", label: "Schedule", default: null, offered: true, owner: 10681, unavailable: {} },
	{ kind: "service", key: "retries", label: "Retries", default: DEFAULT_SERVICE_RETRIES, offered: true, owner: 10681, unavailable: {} },
	{ kind: "service", key: "readiness_probe", label: "Ready when", default: null, offered: true, owner: 10681, unavailable: {} },
	{ kind: "service", key: "liveness_probe", label: "Restart when", default: null, offered: true, owner: 10681, unavailable: {} },
	{
		kind: "service",
		key: "disruption_budget",
		label: "Disruption budget",
		default: { max_unavailable: DEFAULT_SERVICE_MAX_UNAVAILABLE },
		offered: true,
		owner: 10681,
		unavailable: {},
	},
	{ kind: "service", key: "autoscale", label: "Autoscaling", default: null, offered: true, owner: 10681, unavailable: {} },
	{
		kind: "service",
		key: "public",
		label: "Reachable from the internet",
		default: DEFAULT_SERVICE_PUBLIC,
		offered: true,
		owner: 10685,
		unavailable: { gcp: PUBLIC_HOSTNAME_UNBUILT, alibaba: PUBLIC_HOSTNAME_UNBUILT },
	},
	{
		kind: "service",
		key: "hostname",
		label: "Hostname",
		default: null,
		offered: true,
		owner: 10685,
		unavailable: { gcp: PUBLIC_HOSTNAME_UNBUILT, alibaba: PUBLIC_HOSTNAME_UNBUILT },
	},
	{
		kind: "service",
		key: "secret_env",
		label: "Secret environment variables",
		default: [],
		offered: false,
		owner: 10684,
		unavailable: { gcp: SECRET_ENV_UNBUILT, alibaba: SECRET_ENV_UNBUILT, hetzner: SECRET_ENV_HETZNER },
	},
	{
		kind: "cluster",
		key: "control_plane_nodes",
		label: "Control-plane nodes",
		default: null,
		offered: false,
		owner: 10725,
		unavailable: {
			aws: "EKS runs the Kubernetes control plane for you across three availability zones. There is no node count to choose.",
			azure: "AKS runs the Kubernetes control plane for you. Its availability is set by the AKS tier, not by a node count.",
			gcp: "GKE runs the Kubernetes control plane for you. A regional cluster replicates it; there is no node count to choose.",
			alibaba: "ACK runs the Kubernetes control plane for you. There is no node count to choose.",
		},
	},
];

/** A binding-target kind the contract adds. Mirrors Go's `DesignContractBindingTarget`. */
export interface DesignContractBindingTarget {
	kind: string;
	facets: readonly string[];
	offered: boolean;
	owner: number;
	unavailable: Partial<Record<DesignContractCloud, string>>;
}

/**
 * Binding targets the contract gates. `bucket` injects its endpoint (the bucket's name or URL, e.g.
 * `RECEIPTS_BUCKET`); access is the service's cloud identity, so it has no credential facets. The
 * kind is stored in the `service_binding_kind` enum (migration 0244); `offered` decides whether a
 * design may hold one, and the binding editor offers it only then.
 */
export const DESIGN_CONTRACT_BINDING_TARGETS: readonly DesignContractBindingTarget[] = [
	{
		kind: "bucket",
		facets: ["endpoint"],
		offered: false,
		owner: 10683,
		unavailable: {
			gcp: "Binding a bucket is built for AWS and Azure, not for GCP yet.",
			alibaba: "Binding a bucket is built for AWS and Azure, not for Alibaba Cloud yet.",
			hetzner:
				"Binding a bucket on Hetzner needs an Object Storage key limited to that bucket. Hetzner can limit a key to one bucket with a bucket policy, but a key can only be created by hand in the Hetzner Console, so Alethia cannot create one per service. Remove the binding to deploy now; Alethia never hands a service the project's own storage key",
		},
	},
];

// ── Lookups ───────────────────────────────────────────────────────────────────────────────────

/** The contract entry for kind/key, or undefined. */
export function designContractField(kind: DesignContractKind, key: string): DesignContractField | undefined {
	return DESIGN_CONTRACT_FIELDS.find((f) => f.kind === kind && f.key === key);
}

/** Whether a contract field is offered (its lane has landed). A key outside the contract is. */
export function designFieldOffered(kind: DesignContractKind, key: string): boolean {
	return designContractField(kind, key)?.offered ?? true;
}

/** Why `cloud` cannot honour kind/key, or null when it can. The console shows this sentence. */
export function designFieldUnavailableReason(
	kind: DesignContractKind,
	key: string,
	cloud: string | null | undefined,
): string | null {
	const field = designContractField(kind, key);
	if (!field || !cloud) return null;
	const hit = Object.entries(field.unavailable).find(([c]) => c === cloud);
	return hit?.[1] ?? null;
}

/** The refusal for a design that sets an un-offered field, or null when the field is offered. */
export function designFieldGateReason(kind: DesignContractKind, key: string): string | null {
	const field = designContractField(kind, key);
	if (!field || field.offered) return null;
	return `${field.label} is not built yet, so a design cannot hold it. Remove "${key}".`;
}

/** The refusal for a binding to a target kind the contract declares but has not offered, or null. */
export function bindingTargetGateReason(kind: unknown): string | null {
	const target = DESIGN_CONTRACT_BINDING_TARGETS.find((t) => t.kind === kind);
	if (!target || target.offered) return null;
	return `Binding a service to a ${target.kind} is not built yet. Inject its name as a plain environment variable for now.`;
}

// ── Refinements the design validator runs ─────────────────────────────────────────────────────

/** The parts of a service the contract's cross-field rules read. */
export interface ServiceContractSubject {
	type?: string;
	env?: ReadonlyArray<{ name: string }>;
	ports?: ReadonlyArray<{ container_port: number; protocol?: string | null; name?: string | null }> | null;
	schedule?: string;
	retries?: number;
	readiness_probe?: unknown;
	liveness_probe?: unknown;
	disruption_budget?: unknown;
	autoscale?: unknown;
	public?: boolean;
	hostname?: string;
	secret_env?: ReadonlyArray<{ name: string }>;
}

/** The gate lookup, injectable so a test can exercise the cross-field rules of un-offered fields. */
type OfferedLookup = (kind: DesignContractKind, key: string) => boolean;

/** Present-ness of a key on the subject, without an index signature. */
function present(value: unknown): boolean {
	return value !== undefined;
}

/**
 * The service half of the contract's design validation: an un-offered field that is set is refused
 * with the gate's reason; an offered one is checked against the service's type and its other fields.
 */
export function refineServiceContract(
	service: ServiceContractSubject,
	ctx: z.RefinementCtx,
	offered: OfferedLookup = designFieldOffered,
): void {
	const set: Record<string, boolean> = {
		schedule: present(service.schedule),
		retries: present(service.retries),
		readiness_probe: present(service.readiness_probe),
		liveness_probe: present(service.liveness_probe),
		disruption_budget: present(service.disruption_budget),
		autoscale: present(service.autoscale),
		public: present(service.public),
		hostname: present(service.hostname),
		secret_env: present(service.secret_env),
	};
	for (const [key, isSet] of Object.entries(set)) {
		if (isSet && !offered("service", key)) {
			const reason = designFieldGateReason("service", key);
			if (reason) ctx.addIssue({ code: "custom", path: [key], message: reason });
		}
	}

	const type = service.type ?? "deployment";
	const scheduled = type === "cronjob";
	const runToCompletion = type === "job" || type === "cronjob";

	if (offered("service", "schedule")) {
		if (scheduled && !service.schedule) {
			ctx.addIssue({ code: "custom", path: ["schedule"], message: SCHEDULE_REQUIRED_REASON });
		}
		if (!scheduled && set.schedule) {
			ctx.addIssue({ code: "custom", path: ["schedule"], message: SCHEDULE_ONLY_CRONJOB_REASON });
		}
	}
	if (offered("service", "retries") && set.retries && !runToCompletion) {
		ctx.addIssue({ code: "custom", path: ["retries"], message: RETRIES_ONLY_JOBS_REASON });
	}
	for (const key of ["readiness_probe", "liveness_probe", "disruption_budget", "autoscale"] as const) {
		if (offered("service", key) && set[key] && runToCompletion) {
			ctx.addIssue({ code: "custom", path: [key], message: KEEPS_RUNNING_ONLY_REASON });
		}
	}
	refineServicePorts(service.ports ?? [], ctx);
	if (offered("service", "hostname") && set.hostname && service.public !== true) {
		ctx.addIssue({ code: "custom", path: ["hostname"], message: HOSTNAME_REQUIRES_PUBLIC_REASON });
	}
	if (offered("service", "secret_env") && service.secret_env) {
		const plain = new Set((service.env ?? []).map((e) => e.name));
		const seen = new Set<string>();
		service.secret_env.forEach((s, i) => {
			if (plain.has(s.name)) {
				ctx.addIssue({ code: "custom", path: ["secret_env", i, "name"], message: `${s.name} is already a plain environment variable` });
			} else if (seen.has(s.name)) {
				ctx.addIssue({ code: "custom", path: ["secret_env", i, "name"], message: `${s.name} is set twice` });
			}
			seen.add(s.name);
		});
	}
}

/**
 * The port rules the renderer needs (Go: cloud.validateServicePorts): each number and protocol once,
 * each name once, and port 80 only first — the Service answers on 80 for the first port.
 */
function refineServicePorts(
	ports: ReadonlyArray<{ container_port: number; protocol?: string | null; name?: string | null }>,
	ctx: z.RefinementCtx,
): void {
	const seen = new Set<string>();
	const names = new Set<string>();
	ports.forEach((p, i) => {
		const key = `${p.container_port}/${p.protocol === "UDP" ? "UDP" : "TCP"}`;
		if (seen.has(key)) {
			ctx.addIssue({ code: "custom", path: ["ports", i, "container_port"], message: PORT_DUPLICATE_REASON });
			return;
		}
		seen.add(key);
		if (p.name) {
			if (names.has(p.name)) {
				ctx.addIssue({ code: "custom", path: ["ports", i, "name"], message: PORT_NAME_DUPLICATE_REASON });
				return;
			}
			names.add(p.name);
		}
		if (i > 0 && p.container_port === 80) {
			ctx.addIssue({ code: "custom", path: ["ports", i, "container_port"], message: PORT_EIGHTY_FIRST_REASON });
		}
	});
}

/** The cluster half: an un-offered field that is set is refused with the gate's reason. */
export function refineClusterContract(
	cluster: { control_plane_nodes?: number | null },
	ctx: z.RefinementCtx,
	offered: OfferedLookup = designFieldOffered,
): void {
	if (cluster.control_plane_nodes != null && !offered("cluster", "control_plane_nodes")) {
		const reason = designFieldGateReason("cluster", "control_plane_nodes");
		if (reason) ctx.addIssue({ code: "custom", path: ["control_plane_nodes"], message: reason });
	}
}

/**
 * The JSON Schema of the contract's fields, per kind — the source `get_design_schema` (GP-D0-08)
 * serves for these fields, generated from the same zod schemas the validator runs.
 */
export function designContractJsonSchema() {
	return {
		service: z.toJSONSchema(serviceContractSchema),
		cluster: z.toJSONSchema(clusterContractSchema),
	};
}
