// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// THE DEMO ORG'S EVIDENCE. Every environment's plans, deploys and drift checks, built from its
// `EvidenceSpec` (lib/seed/catalog.ts) so the Evidence page can be judged on the demo: most
// environments in line, plus one of each situation the approved design draws — an exception ending
// soon, a deploy a check stopped, drift with the changed attributes named, a receipt the organization's
// own runner could not sign, a check that could only be judged after the apply, an environment never
// deployed, and earlier applies for History.
//
// The rows have the shapes the runner writes, so the page reads them through its real readers:
//   · a PLAN job with `plan_result` as `tofu show -json` writes it (resource_changes with before/after),
//     the plan-time `verify_result` and a receipt;
//   · the DEPLOY that applied it (`plan_job_id`), whose `verify_result` is the report judged against
//     the applied state (`phase: "applied"`) and whose receipt seals the plan-time report, the
//     post-apply verdict and any exception — signed with the demo platform key (receipt-sign.ts);
//   · a stopped deploy: a FAILED DEPLOY whose plan-time report failed, with no receipt;
//   · one DETECT_DRIFT job per check since the apply, at the environment's cadence
//     (lib/drift/schedule.ts), the newest within its cadence so the scheduler does not add one, and
//     the `environment_drift` row the last one wrote.
//
// Times are minutes before the seed's `now`; nothing here is random, so every seed looks the same.

import type { DriftDetail, ExecutionMetadata } from "@/types/jsonb.types";
import { DRIFT_CADENCE_MS, tierForStage } from "@/lib/drift/schedule";
import { type CloudProvider, type ControlOutcome, type EnvSpec, type ProjectSpec, planSha, receipt, verifyReport } from "./catalog";

/** One resource change in a stored plan, in the shape `tofu show -json` writes. */
export interface ResourceChange {
	address: string;
	type: string;
	name: string;
	change: { actions: string[]; before: Record<string, unknown> | null; after: Record<string, unknown> | null };
}

/** A resource change of `type`.`name` with `actions`, carrying small before/after bodies for the diff. */
export function rc(
	type: string,
	name: string,
	actions: string[],
	before: Record<string, unknown> | null,
	after: Record<string, unknown> | null,
): ResourceChange {
	return { address: `${type}.${name}`, type, name, change: { actions, before, after } };
}

/** The resource changes of an environment's plan in force: what its last apply changed. */
export function planChanges(provider: CloudProvider, env: EnvSpec): ResourceChange[] {
	const out: ResourceChange[] = [];
	if (provider === "aws") {
		out.push(
			rc("aws_eks_node_group", "default", ["update"], { desired_size: 3, max_size: 6 }, { desired_size: 4, max_size: 8 }),
			rc("aws_security_group_rule", "orders_ingress", ["create"], null, { from_port: 5432, to_port: 5432, type: "ingress" }),
			rc("aws_cloudwatch_metric_alarm", "api_5xx", ["create"], null, { threshold: 25, period: 60 }),
			rc("aws_elasticache_replication_group", "sessions", ["update"], { num_cache_clusters: 2 }, { num_cache_clusters: 3 }),
		);
	} else if (provider === "gcp") {
		out.push(
			rc("google_container_node_pool", "default", ["update"], { node_count: 2 }, { node_count: 3 }),
			rc("google_compute_ssl_policy", "storefront", ["update"], { min_tls_version: "TLS_1_0" }, { min_tls_version: "TLS_1_2" }),
			rc("google_monitoring_alert_policy", "checkout_latency", ["create"], null, { display_name: "Checkout p95 latency" }),
		);
	} else {
		out.push(
			rc("hcloud_server", "worker[2]", ["create"], null, { server_type: "cpx31", location: "nbg1" }),
			rc("hcloud_firewall", "cluster", ["update"], { rule: 4 }, { rule: 5 }),
			rc("hcloud_load_balancer_target", "ingress_worker_2", ["create"], null, { type: "server" }),
		);
	}
	const exception = env.evidence.exception;
	if (exception) {
		const [type, ...rest] = exception.address.split(".");
		out.push(rc(type, rest.join("."), ["create"], null, { policy_arn: "arn:aws:iam::aws:policy/PowerUserAccess" }));
	}
	return out;
}

/** A small plan for an earlier apply: one node count changed. */
function earlierChanges(provider: CloudProvider): ResourceChange[] {
	if (provider === "aws") return [rc("aws_eks_node_group", "default", ["update"], { desired_size: 2 }, { desired_size: 3 })];
	if (provider === "gcp") return [rc("google_container_node_pool", "default", ["update"], { node_count: 1 }, { node_count: 2 })];
	return [rc("hcloud_server", "worker[1]", ["update"], { server_type: "cpx21" }, { server_type: "cpx31" })];
}

/** The plan-time outcomes of an environment's apply in force: the exception's failure, or the gap. */
function planOutcomes(env: EnvSpec): Record<string, ControlOutcome> {
	const e = env.evidence;
	if (e.exception) {
		return { [e.exception.control]: { status: "fail", findings: [{ address: e.exception.address, message: e.exception.message }] } };
	}
	if (e.gap) {
		return {
			[e.gap]: {
				status: "not_evaluable",
				coverage: "The trust policy is computed until the apply creates the cluster's OIDC provider; judged again after the apply.",
			},
		};
	}
	return {};
}

/** The post-apply outcomes: the exception's control still fails (the waiver does not fix it); a gap passes. */
function appliedOutcomes(env: EnvSpec): Record<string, ControlOutcome> {
	const e = env.evidence;
	if (e.exception) {
		return { [e.exception.control]: { status: "fail", findings: [{ address: e.exception.address, message: e.exception.message }] } };
	}
	return {};
}

/** The minutes-before-now of every event of an environment's apply in force. */
export interface ApplyTimes {
	/** When the plan was queued. */
	plan: number;
	/** When the plan finished. */
	planDone: number;
	/** When an approval, if one was needed, was decided. */
	decided: number;
	/** When the deploy was queued. */
	deploy: number;
	/** When the deploy finished: the apply. */
	applied: number;
}

/** The times of the apply in force of `env`, or null when it was never deployed. */
export function applyTimes(env: EnvSpec): ApplyTimes | null {
	const h = env.evidence.appliedHoursAgo;
	if (h === null) return null;
	const applied = Math.round(h * 60);
	return { plan: applied + 26, planDone: applied + 24, decided: applied + 18, deploy: applied + 14, applied };
}

/** One drift check the seed writes: when it ran, and what it found. */
export interface SeedDriftCheck {
	minutesAgo: number;
	inSync: boolean;
	details: DriftDetail[];
}

/**
 * The drift checks since the apply in force, oldest first: one per cadence of the environment's tier,
 * at least two, the newest inside its cadence. When the spec names changes, the last third of the
 * checks (at least one) found them.
 */
export function driftChecks(env: EnvSpec): SeedDriftCheck[] {
	const times = applyTimes(env);
	const drift = env.evidence.drift;
	if (!times || drift === "never") return [];
	const cadence = DRIFT_CADENCE_MS[tierForStage(env.stage)] / 60_000;
	const interval = Math.min(cadence, Math.floor(times.applied / 2));
	const count = Math.max(1, Math.floor((times.applied - 5) / interval));
	const changedFrom = drift.changed.length > 0 ? count - Math.max(1, Math.floor(count / 3)) : count;
	const details: DriftDetail[] = drift.changed.map((c) => ({ address: c.address, type: c.type, kind: c.kind, ...(c.attributes ? { attributes: c.attributes } : {}) }));
	return Array.from({ length: count }, (_, i) => {
		const changed = i >= changedFrom;
		return { minutesAgo: times.applied - (i + 1) * interval, inSync: !changed, details: changed ? details : [] };
	});
}

/** The job rows and posture of one environment's evidence, built from its spec (no database). */
export interface EnvEvidenceRows {
	plan: { id: string; minutesAgo: number; done: number; by: string; meta: ExecutionMetadata; sha: string } | null;
	deploy: {
		id: string;
		minutesAgo: number;
		done: number;
		by: string;
		runner: "managed" | "self";
		meta: ExecutionMetadata;
		sha: string;
		override: { controls: string[]; reason: string; by: string; expiry: string } | null;
	} | null;
	earlier: { planId: string; deployId: string; minutesAgo: number; by: string; planMeta: ExecutionMetadata; deployMeta: ExecutionMetadata; sha: string }[];
	stopped: { id: string; minutesAgo: number; by: string; sha: string; meta: ExecutionMetadata; error: string } | null;
	drift: SeedDriftCheck[];
}

/** What building one environment's rows needs to know besides its spec. */
export interface EnvEvidenceInput {
	project: ProjectSpec;
	env: EnvSpec;
	now: Date;
	id: (name: string) => string;
	/** The user id of a DEMO member's email, or the owner's when it is undefined. */
	userOf: (email: string | undefined) => string;
	ownerId: string;
}

/** Builds one environment's evidence rows from its spec. Pure: the caller inserts them. */
export function envEvidenceRows(input: EnvEvidenceInput): EnvEvidenceRows {
	const { project: p, env, now, id } = input;
	const e = env.evidence;
	const key = `${p.key}/${env.stage}`;
	const provider = p.provider;
	const at = (minutesAgo: number) => new Date(now.getTime() - minutesAgo * 60_000).toISOString();
	const times = applyTimes(env);
	const by = input.userOf(e.by);
	const runnerName = e.unsigned ? "demo-runner-hetzner-1" : "demo-runner-eu-1";

	let plan: EnvEvidenceRows["plan"] = null;
	let deploy: EnvEvidenceRows["deploy"] = null;
	if (times) {
		const changes = planChanges(provider, env);
		const before = verifyReport(provider, planOutcomes(env));
		const after = verifyReport(provider, appliedOutcomes(env), "applied");
		const sha = planSha(key);
		const exception = e.exception
			? { controls: [e.exception.control], reason: e.exception.reason, by: input.ownerId, expiry: at(-e.exception.endsInHours * 60) }
			: null;
		plan = {
			id: id(`job:${key}/plan`),
			minutesAgo: times.plan,
			done: times.planDone,
			by,
			sha,
			meta: {
				plan_result: { resource_changes: changes },
				cost_breakdown: costBreakdown(env.monthlyCost, changes),
				verify_result: before,
				verify_receipt: receipt(before, provider, key, at(times.planDone), { runner: runnerName, unsigned: e.unsigned }),
			},
		};
		deploy = {
			id: id(`job:${key}/deploy`),
			minutesAgo: times.deploy,
			done: times.applied,
			by,
			runner: e.unsigned ? "self" : "managed",
			sha,
			override: exception,
			meta: {
				plan_result: { resource_changes: changes },
				verify_result: after,
				verify_receipt: receipt(before, provider, key, at(times.planDone), {
					runner: runnerName,
					unsigned: e.unsigned,
					exception: exception ? { controls: exception.controls, reason: exception.reason, by: exception.by, expiry: exception.expiry } : undefined,
					postApply: { state_sha256: planSha(`${key}/state`), verdict: after.verdict, report: after, evaluated_at: at(times.applied) },
				}),
			},
		};
	}

	const earlier = (e.earlierDaysAgo ?? []).map((days) => {
		const minutesAgo = days * 24 * 60;
		const ekey = `${key}@${days}d`;
		const report = verifyReport(provider);
		const applied = verifyReport(provider, {}, "applied");
		const changes = earlierChanges(provider);
		return {
			planId: id(`job:${ekey}/plan`),
			deployId: id(`job:${ekey}/deploy`),
			minutesAgo,
			by,
			sha: planSha(ekey),
			planMeta: { plan_result: { resource_changes: changes }, verify_result: report, verify_receipt: receipt(report, provider, ekey, at(minutesAgo + 10)) },
			deployMeta: {
				plan_result: { resource_changes: changes },
				verify_result: applied,
				verify_receipt: receipt(report, provider, ekey, at(minutesAgo + 10), {
					postApply: { state_sha256: planSha(`${ekey}/state`), verdict: applied.verdict, report: applied, evaluated_at: at(minutesAgo - 8) },
				}),
			},
		};
	});

	let stopped: EnvEvidenceRows["stopped"] = null;
	if (e.stopped) {
		const s = e.stopped;
		const report = verifyReport(provider, { [s.control]: { status: "fail", findings: [{ address: s.address, message: s.message }] } });
		const [type, ...rest] = s.address.split(".");
		stopped = {
			id: id(`job:${key}/deploy-stopped`),
			minutesAgo: s.hoursAgo * 60,
			by: input.ownerId,
			sha: planSha(`${key}/stopped`),
			error: `verify: ${s.control} failed: ${s.address} ${s.message}. Checks are fail-closed, so nothing was applied.`,
			meta: {
				plan_result: {
					resource_changes: [
						rc(type, rest.join("."), ["create"], null, { policy: "{\"Statement\":[{\"Action\":\"*\",\"Resource\":\"*\"}]}" }),
						rc("aws_eks_node_group", "default", ["update"], { desired_size: 2 }, { desired_size: 3 }),
					],
				},
				verify_result: report,
			},
		};
	}

	return { plan, deploy, earlier, stopped, drift: driftChecks(env) };
}

/** Rounds to cents without printing through `toFixed` (amounts are rendered by @repo/format). */
function cents(n: number): number {
	return Math.round(n * 100) / 100;
}

/** Resource types whose change moves the monthly bill (compute, databases, caches, addresses). */
const COST_BEARING = new Set([
	"aws_eks_node_group",
	"aws_elasticache_replication_group",
	"aws_rds_cluster_instance",
	"google_container_node_pool",
	"google_compute_global_address",
	"hcloud_server",
]);

/**
 * A plan's monthly cost in the shape Infracost stores it (decimal strings; lib/plan/parse-cost.ts):
 * the total, the change against the last apply (`delta`), and one breakdown line per resource, named
 * by its address, so the Jobs page's Changes tab prices each row.
 *
 * Each line is what that resource costs a month, as Infracost writes it, and the lines sum to the
 * total. What the plan CREATES is all new money, so the creates share the delta (the page shows those
 * as "+$X/mo", and they add up to the plan's change). A cost-bearing resource the plan updates or
 * replaces carries its existing monthly cost; a firewall rule or an alarm costs nothing and carries no
 * line. One line for everything the plan leaves alone carries the rest.
 */
export function costBreakdown(monthly: number, changes: readonly ResourceChange[] = [], delta = 18): Record<string, unknown> {
	const isCreate = (c: ResourceChange) => c.change.actions.length === 1 && c.change.actions[0] === "create";
	const creates = changes.filter(isCreate);
	const bearingCreates = creates.filter((c) => COST_BEARING.has(c.type));
	const newMoney = delta > 0 ? (bearingCreates.length > 0 ? bearingCreates : creates) : [];
	const share = newMoney.length > 0 ? cents(delta / newMoney.length) : 0;
	/** A breakdown line of `amount` a month. */
	const line = (name: string, resourceType: string, amount: number) => ({
		name,
		resourceType,
		monthlyCost: String(amount),
		hourlyCost: String(cents(amount / 730)),
		subresources: [],
	});
	const resources = newMoney.map((c, i) => line(c.address, c.type, i === newMoney.length - 1 ? cents(delta - share * (newMoney.length - 1)) : share));
	// What the environment cost before this plan's creates, shared out: a quarter of it to each
	// cost-bearing resource the plan changes (at most half in all), the rest to the unchanged line.
	let rest = cents(monthly - (newMoney.length > 0 ? delta : 0));
	const changed = changes.filter((c) => !isCreate(c) && !(c.change.actions.length === 1 && c.change.actions[0] === "delete") && COST_BEARING.has(c.type));
	const each = changed.length > 0 ? cents(Math.min(rest / 4, rest / 2 / changed.length)) : 0;
	for (const c of changed) {
		if (each <= 0) break;
		resources.push(line(c.address, c.type, each));
		rest = cents(rest - each);
	}
	if (rest > 0) resources.push(line("(resources this plan does not change)", "unchanged", rest));
	return {
		currency: "USD",
		totalMonthlyCost: String(monthly),
		totalHourlyCost: String(cents(monthly / 730)),
		pastTotalMonthlyCost: String(Math.max(0, cents(monthly - delta))),
		diffTotalMonthlyCost: delta >= 0 ? `+${delta}` : String(delta),
		projects: [{ name: "main", breakdown: { resources } }],
	};
}
