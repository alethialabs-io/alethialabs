"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Per-node status for the Architecture canvas. Status is a DERIVED value — never stored on the
// node (that would corrupt graphToForm / structuralHash / the staged-change diff).
//
// Two layers, merged by `resolveNodeStatus`'s precedence ladder:
//   • DESIGN readiness (client) — needs-setup / gated / ready, from the exact validation the deploy
//     uses, so "ready" always means "deployable".
//   • SERVER truth (component_status, the env's in-flight job, drift, the cluster probe) — every one
//     of which already existed in the database and, until now, reached nothing.

import { useMemo } from "react";
import type { StatusTier } from "@repo/ui/status-badge";
import { graphToForm } from "@/components/design-project/canvas/graph/graph-to-form";
import { NODE_REGISTRY } from "@/components/design-project/canvas/graph/node-registry";
import { configName } from "@/components/design-project/canvas/graph/node-config";
import type {
	CanvasNode,
	NodeKind,
} from "@/components/design-project/canvas/graph/types";
import { boardDataServiceLimitIssues } from "@/lib/cloud-providers/data-service-limits";
import { coreIdentity, isDesignNode } from "@/lib/canvas/store/derive";
import { useAnyNode, useDesignNodes } from "@/lib/canvas/store/use-board";
import { projectFormSchema } from "@/lib/validations/project-form.schema";
import type { DriftDetail } from "@/types/jsonb.types";
import {
	externalStatusKey,
	type ComponentServerStatus,
	type EnvironmentStatus,
	type IacEnvironment,
} from "./component-status";
import { useEnvironmentStatus } from "./environment-status-context";

/**
 * Every state a node can be in — the DESIGN states (resolved client-side, from the same validation
 * the deploy uses) and the SERVER states (resolved from the component row, the environment's
 * in-flight job, and the cluster probe).
 *
 * Drift is deliberately NOT a state here. It's an OVERLAY that rides on top of whatever the node
 * already is — a drifted node is still `live` — which is what stops this from degenerating into one
 * state per combination.
 */
export type NodeStatusState =
	// design (client)
	| "needs-setup"
	| "ready"
	| "gated"
	// provisioning lifecycle (server)
	| "not-deployed"
	| "queued"
	| "applying"
	| "updating"
	| "update-pending"
	| "live"
	| "destroying"
	| "destroyed"
	| "failed"
	// keep-proving-it (server)
	| "unreachable";

/** A grayscale `vx-status` modifier (dot fill/shape, never hue) + a terse mono label. */
export interface NodeStatusMeta {
	/**
	 * The shared tier, NOT a local union. This was spelled out as its own literal union that
	 * happened to have the same six members, so every `tier={meta.vx}` call site typechecked by
	 * coincidence: `StatusTier` could have gained a member and nothing here would have failed.
	 */
	vx: StatusTier;
	label: string;
}

/**
 * Central state → visual mapping. Every modifier used below ALREADY ships in the design system's
 * token layer (packages/brand/src/tokens.css) — no new tokens were needed to express all of this,
 * because status was always meant to read through dot fill and shape rather than hue.
 */
export const NODE_STATUS_META: Record<NodeStatusState, NodeStatusMeta> = {
	"needs-setup": { vx: "idle", label: "Needs setup" },
	ready: { vx: "active", label: "Ready" },
	gated: { vx: "disabled", label: "Gated" },
	"not-deployed": { vx: "idle", label: "Not deployed" },
	queued: { vx: "pending", label: "Queued" },
	applying: { vx: "live", label: "Applying" },
	updating: { vx: "pending", label: "Updating" },
	"update-pending": { vx: "pending", label: "Update pending" },
	live: { vx: "active", label: "Live" },
	destroying: { vx: "pending", label: "Destroying" },
	destroyed: { vx: "disabled", label: "Destroyed" },
	failed: { vx: "failed", label: "Failed" },
	unreachable: { vx: "failed", label: "Unreachable" },
};

/**
 * The default line for a state when the server gave us no message of its own.
 *
 * It lives HERE, beside the state union it answers for, because it used to be a second
 * `Partial<Record<NodeStatusState, string>>` in node-inspector.tsx — the node-state vocabulary
 * enumerated twice, which is what `check-shared-surface`'s `status_badge` rule reads as drift.
 *
 * A SWITCH rather than a second map, for two reasons that point the same way. `Partial<Record<>>`
 * is not exhaustive, so a state added to the union above got silently no hint; the `satisfies never`
 * arm below makes that a compile error, which is the whole benefit of defining the set once.
 * And a map keyed on `ready`/`live`/`failed`/… is exactly the shape the guard matches — folding
 * these strings into `NODE_STATUS_META` instead would have been WORSE than leaving them where they
 * were: that map is exempt only while its entries hold nothing but a tier and a label (the
 * exemption is a bounded repeat over `tier|vx` and `label|word`), so a third key would have turned
 * a clean map into twelve findings. Measured against the matcher, not inferred from its comment.
 *
 * `needs-setup` deliberately has no hint: that state always carries the config issue as its
 * `message`, and a generic line would only ever hide a specific one.
 */
export function nodeStatusHint(state: NodeStatusState): string | undefined {
	switch (state) {
		case "needs-setup":
			return undefined;
		case "gated":
			return "Cross-cloud core placement — won't provision until colocated.";
		case "ready":
			return "Configured and ready to deploy.";
		case "not-deployed":
			return "Designed, but never applied.";
		case "queued":
			return "Waiting for a runner to claim the job.";
		case "applying":
			return "The runner is applying this resource now.";
		case "updating":
			return "An apply is changing this resource in place.";
		case "update-pending":
			return "The design has moved ahead of what's deployed.";
		case "live":
			return "Provisioned and matching the design.";
		case "destroying":
			return "Teardown in flight.";
		case "destroyed":
			return "Torn down. Remove it from the design to clear it.";
		case "failed":
			return "The last apply failed.";
		case "unreachable":
			return "The cluster's API server did not answer the last probe.";
		default:
			return exhaustive(state);
	}
}

/** Compile-time proof that {@link nodeStatusHint} answers for every {@link NodeStatusState}. */
function exhaustive(state: never): undefined {
	void state;
	return undefined;
}

export interface NodeReadiness {
	state: NodeStatusState;
	/** First actionable config issue when `needs-setup`. */
	issue?: string;
	complete: boolean;
	gated: boolean;
}

// Which ProjectFormData key each node kind validates under (mirrors NODE_REGISTRY.schemaKey).
const SINGLETON_SCHEMA_KIND: Record<string, NodeKind> = {
	project: "project",
	network: "network",
	cluster: "cluster",
	dns: "dns",
	repositories: "repositories",
};
const ARRAY_SCHEMA_KIND: Record<string, NodeKind> = {
	databases: "database",
	caches: "cache",
	queues: "queue",
	topics: "topic",
	nosql_tables: "nosql",
	secrets: "secret",
	storage_buckets: "bucket",
	container_registries: "registry",
	helm_registries: "helm_registry",
};

/**
 * Stable per-node key: singletons by kind, array items by `kind:name` (matches the component
 * tables' `(project, env, name)` uniqueness). Phase 2 uses this to join resolved server status.
 *
 * An EXTERNAL card (one kind's worth of a BYO IaC module) has no component row and no `name`, so it
 * is keyed by its group key — matching `externalStatusKey()` on the server.
 */
export function nodeStatusKey(node: CanvasNode): string {
	if (node.data.kind === "external") return externalStatusKey(node.data.config.key);
	const def = NODE_REGISTRY[node.data.kind];
	if (def.cardinality === "singleton") return node.data.kind;
	const name = configName(node.data) ?? "";
	return `${node.data.kind}:${name}`;
}

// The whole-graph parse is O(nodes), so it is computed once per DESIGN and reused by every node
// component. The key is the design itself — each node's id and data — not the array it arrived in:
// a card being dragged produces a new board array on every frame, with the same design in it, and
// that must not re-validate the project. Cards the design does not own are not part of the key
// (and not part of the parse: `graphToForm` reads only the kinds it knows).
let cacheRef: CanvasNode[] | null = null;
let cacheDesign: CanvasNode[] = [];
let cacheIssues: Record<string, string> = {};

/** True when two node lists describe the same design: the same ids holding the same data. */
function sameDesign(a: CanvasNode[], b: CanvasNode[]): boolean {
	return a.length === b.length && a.every((n, i) => n.id === b[i].id && n.data === b[i].data);
}

/**
 * Maps each node id → its first config issue (absent = complete). Reuses the EXACT deploy-time
 * validation (graphToForm + projectFormSchema) so readiness always equals deployability. Issues on
 * keys with no matching node (e.g. a required-but-absent component) are dropped — they're a
 * graph-level concern surfaced at deploy, not a per-node badge.
 */
function computeIssues(nodes: CanvasNode[]): Record<string, string> {
	// Readiness is a non-critical overlay — a malformed draft must never crash the canvas. Any
	// unexpected throw (schema edge case, bad persisted config) degrades to "no issues" (all ready).
	const issues: Record<string, string> = {};
	let result: ReturnType<typeof projectFormSchema.safeParse>;
	try {
		result = projectFormSchema.safeParse(graphToForm(nodes));
	} catch {
		return {};
	}
	if (!result.success) {
		for (const issue of result.error.issues) {
			const head = issue.path[0];
			const idx = issue.path[1];
			if (typeof head !== "string") continue;
			let nodeId: string | undefined;
			if (head === "source_repos" || head === "project") {
				// Source repos + project fields both live on the project root node.
				nodeId = nodes.find((n) => n.data.kind === "project")?.id;
			} else if (SINGLETON_SCHEMA_KIND[head]) {
				nodeId = nodes.find((n) => n.data.kind === SINGLETON_SCHEMA_KIND[head])?.id;
			} else if (ARRAY_SCHEMA_KIND[head] && typeof idx === "number") {
				nodeId = nodes.filter((n) => n.data.kind === ARRAY_SCHEMA_KIND[head])[idx]?.id;
			}
			if (nodeId && !issues[nodeId]) issues[nodeId] = issue.message;
		}
	}
	// One database and one cache per environment on the clouds whose template builds only the first
	// (lib/cloud-providers/data-service-limits.ts). Marked on the extra node itself, the moment it is
	// added, rather than refused at deploy; the save refuses the same design. Each node carries the
	// cloud it lands on (`provider`, from its own placement or the project's).
	for (const { node, message } of boardDataServiceLimitIssues(nodes)) {
		if (!issues[node.id]) issues[node.id] = message;
	}
	// W3 fail-closed binding gate, client mirror of buildConfigSnapshot's: a service binding to a
	// resource not on the canvas is un-deployable. It's a CROSS-node check the per-config zod schema
	// can't see, so surface it as the service node's issue (keep any more-specific config issue first).
	for (const svc of nodes) {
		if (svc.data.kind !== "service" || issues[svc.id]) continue;
		for (const b of svc.data.config.bindings ?? []) {
			const exists = nodes.some(
				(n) => n.data.kind === b.target.kind && configName(n.data) === b.target.name,
			);
			if (!exists) {
				issues[svc.id] =
					`Binds to ${b.target.kind} "${b.target.name}", which isn't on the canvas. Add it or remove the binding.`;
				break;
			}
		}
	}
	return issues;
}

/** The issue map for `nodes`, recomputed only when the design in them changed. */
function issueMap(nodes: CanvasNode[]): Record<string, string> {
	if (nodes === cacheRef) return cacheIssues;
	const design = nodes.filter(isDesignNode);
	if (cacheRef === null || !sameDesign(design, cacheDesign)) {
		cacheIssues = computeIssues(design);
	}
	cacheRef = nodes;
	cacheDesign = design;
	return cacheIssues;
}

/**
 * Client-only design readiness for a node — `needs-setup` (invalid/incomplete config), `gated`
 * (cross-cloud CORE placement, mirrors the Go provisioner gate), or `ready`.
 *
 * PURE, so a caller that must resolve MANY nodes at once — a collection card reporting its worst
 * member — can loop over them. Calling a hook per member would break the rules of hooks the moment
 * a resource is added or removed and the list length changed.
 */
export function nodeReadiness(
	nodes: CanvasNode[],
	core: string | null,
	id: string,
): NodeReadiness {
	const node = nodes.find((n) => n.id === id);
	if (!node) return { state: "ready", complete: true, gated: false };
	const issue = issueMap(nodes)[id];
	const complete = !issue;
	const def = NODE_REGISTRY[node.data.kind];
	const effId = node.data.cloud_identity_id ?? core;
	const gated = def.classification === "core" && !!core && effId !== core;
	const state: NodeStatusState = !complete ? "needs-setup" : gated ? "gated" : "ready";
	return { state, issue, complete, gated };
}

/**
 * {@link nodeReadiness} for a single node, bound to the store. It subscribes to the DESIGN nodes,
 * which a drag does not replace, so moving a card re-validates nothing. A card the design does not
 * own is not among them and reads as ready, which is what it always resolved to.
 */
export function useNodeReadiness(id: string): NodeReadiness {
	const nodes = useDesignNodes();
	const core = useMemo(() => coreIdentity(nodes), [nodes]);
	return useMemo(() => nodeReadiness(nodes, core, id), [id, nodes, core]);
}

/** A node's fully-resolved status: one state, why it's in it, and any overlays riding on top. */
export interface NodeStatus {
	state: NodeStatusState;
	/** The most actionable line for this state (a config issue, a failure message, a probe reason). */
	message?: string;
	/** Drifted resources attributed to this node. An OVERLAY — the node keeps its base state. */
	drift: DriftDetail[];
	/** What the deploy produced (endpoints, ArgoCD URL, repository URL). Empty until deployed. */
	outputs: { label: string; value: string }[];
	/** Monthly cost from the last PLAN. Null = not priced (never planned, or not a priced resource). */
	monthlyCost: number | null;
	/** The itemised cost lines behind `monthlyCost` (Terraform address → monthly). Empty when unpriced. */
	costLines: { address: string; monthlyCost: number }[];
	/** True once this node exists in the environment's provisioned state. */
	deployed: boolean;
	/** ArgoCD health/sync for GitOps-managed nodes (#574). An OVERLAY like drift — the node
	 *  keeps its base state; render via {@link gitopsBadge}. Null when not GitOps-managed. */
	gitops?: { health: string; sync: string } | null;
}

/**
 * The GitOps badge for a node card (#574): a `vx-status` chip shown ONLY when the node is
 * not plainly healthy — precedence DEGRADED > OUT OF SYNC > PROGRESSING > UNKNOWN. Returns
 * null for Healthy+Synced (a calm canvas) and for nodes with no ArgoCD-read health. Like
 * drift, this is an overlay riding on the node's base state, NOT a new NodeStatusState.
 */
export function gitopsBadge(
	gitops: { health: string; sync: string } | null | undefined,
): NodeStatusMeta | null {
	if (!gitops) return null;
	if (gitops.health === "Degraded" || gitops.health === "Missing") {
		return { vx: "failed", label: "Degraded" };
	}
	if (gitops.sync === "OutOfSync") return { vx: "idle", label: "Out of sync" };
	if (gitops.health === "Progressing") return { vx: "pending", label: "Progressing" };
	if (gitops.health === "Unknown" || gitops.sync === "Unknown") {
		return { vx: "disabled", label: "Unknown" };
	}
	return null; // Healthy + Synced — nothing to badge
}

/**
 * THE PRECEDENCE LADDER — first match wins.
 *
 * A node has several truths at once (its design is invalid AND it's live AND it drifted), so the
 * order they resolve in is the whole contract. It is written out here, once, because this is exactly
 * where a status system rots: someone adds a state, slots it in "somewhere reasonable", and the
 * canvas starts lying.
 *
 *   1  failed          — a real, actionable break outranks everything
 *   2  in flight       — queued · applying · updating · destroying (the truth is "we're mid-change")
 *   3  needs-setup     — the design itself is invalid; nothing downstream matters
 *   4  gated           — the design is valid but will not provision
 *   5  destroyed       — it's gone
 *   6  not deployed    — designed, never applied
 *   7  unreachable     — live-but-imperfect: it exists, but the cluster didn't answer
 *   8  update pending  — live, but the design has moved ahead of what's deployed
 *   9  live / ready    — the calm nominal state
 *
 * Drift and cost are NEVER base states. They're overlays that ride on whatever the node already is.
 *
 * Pure, so the ladder is unit-testable without React or a database.
 */
export function resolveNodeStatus(
	readiness: NodeReadiness,
	server: ComponentServerStatus | undefined,
	env: Pick<EnvironmentStatus, "activeJob" | "updatePending" | "probe">,
	opts: { isCluster?: boolean } = {},
): NodeStatus {
	// No component row: this node has never been provisioned, so the design layer is the whole truth.
	if (!server) {
		return {
			state: readiness.state,
			message: readiness.issue,
			drift: [],
			outputs: [],
			monthlyCost: null,
			costLines: [],
			deployed: false,
		};
	}

	const drift = server.drift;
	const base = {
		drift,
		outputs: server.outputs ?? [],
		monthlyCost: server.monthlyCost ?? null,
		costLines: server.costLines ?? [],
		deployed: true,
		// ArgoCD health/sync (#574) — populated for GitOps-managed services; an overlay.
		gitops:
			server.health || server.sync
				? { health: server.health ?? "Unknown", sync: server.sync ?? "Unknown" }
				: null,
	};

	// 1 — a real break.
	if (server.lifecycle === "FAILED") {
		return { ...base, state: "failed", message: server.message ?? undefined };
	}

	// 2 — mid-change. What's happening outranks what the design says about it.
	if (server.lifecycle === "CREATING") return { ...base, state: "applying" };
	if (server.lifecycle === "UPDATING") return { ...base, state: "updating" };
	if (server.lifecycle === "DESTROYING") return { ...base, state: "destroying" };

	// 3/4 — the design is broken or won't provision. Surfaced even over a live resource, because the
	// NEXT deploy is what the user is about to do, and it will not work.
	if (readiness.state === "needs-setup") {
		return { ...base, state: "needs-setup", message: readiness.issue };
	}
	if (readiness.state === "gated") return { ...base, state: "gated" };

	// 5/6 — not (or no longer) there.
	if (server.lifecycle === "DESTROYED") return { ...base, state: "destroyed", deployed: false };
	if (server.lifecycle === "PENDING") {
		return env.activeJob
			? { ...base, state: "queued", deployed: false }
			: { ...base, state: "not-deployed", deployed: false };
	}

	// ACTIVE from here on.
	// 7 — it exists, but the cluster's API server didn't answer. Only the cluster can be unreachable.
	if (opts.isCluster && env.probe?.reachable === false) {
		return { ...base, state: "unreachable", message: env.probe.message ?? undefined };
	}

	// 8 — live, but the saved design has moved ahead of what was deployed.
	if (env.updatePending) return { ...base, state: "update-pending" };

	// 9 — nominal.
	return { ...base, state: "live" };
}

/**
 * THE EXTERNAL LADDER — the same shape as the one above, for a card the design does not own.
 *
 * A BYO IaC module has NO per-resource status anywhere: no component rows are written for it, and
 * until W8 `project_iac_sources.status` was a column nothing ever wrote. So this state is DERIVED,
 * from the three things the server actually knows:
 *
 *   • the safety gate's verdict — a rejected module will not provision, whatever else is true;
 *   • whether a deploy ever applied this module (`deployed_commit_sha`);
 *   • what the LAST PLAN would still do to these particular resources (their plan actions).
 *
 * The order mirrors the component ladder, and for the same reason: a card has several truths at
 * once, and picking one is the whole contract.
 *
 *   1  failed          — the module's own apply broke
 *   2  in flight       — a job is changing it right now
 *   3  needs-setup     — the safety gate rejected it; the next deploy will not run
 *   4  not deployed    — never applied
 *   5  update pending  — applied, but the last plan would still change these resources
 *   6  live            — applied, and the last plan says no-op
 *
 * Drift and cost stay OVERLAYS — they ride on whatever state this returns, exactly as they do for a
 * component node. Pure, so it is unit-testable without React or a database.
 */
export function resolveExternalStatus(
	config: { members: { action?: string }[]; source: "plan" | "scan" },
	source: IacEnvironment["source"],
	server: ComponentServerStatus | undefined,
	env: Pick<EnvironmentStatus, "activeJob">,
): NodeStatus {
	const base = {
		drift: server?.drift ?? [],
		outputs: [],
		monthlyCost: server?.monthlyCost ?? null,
		costLines: server?.costLines ?? [],
		deployed: !!source.deployedCommitSha,
	};

	// 1 — the module's apply broke.
	if (server?.lifecycle === "FAILED") {
		return { ...base, state: "failed", message: server.message ?? undefined };
	}

	// 2 — mid-change.
	if (server?.lifecycle === "CREATING") return { ...base, state: "applying" };
	if (server?.lifecycle === "UPDATING") return { ...base, state: "updating" };
	if (server?.lifecycle === "DESTROYING") return { ...base, state: "destroying" };
	if (env.activeJob && !source.deployedCommitSha) {
		return { ...base, state: "queued", deployed: false };
	}

	// 3 — the safety gate rejected the module (or it has never been scanned, which is NOT a pass).
	// Fail-closed: this is the same verdict that blocks provisioning server-side.
	if (source.scanOk !== true) {
		return {
			...base,
			state: "needs-setup",
			message:
				source.scanOk === false
					? "The IaC safety scan rejected this module — it will not provision."
					: "This module has not been scanned yet.",
		};
	}

	// 4 — never applied.
	if (!source.deployedCommitSha) {
		return { ...base, state: "not-deployed", deployed: false };
	}

	// 5 — applied, but the last plan would still change these resources. Only a PLAN can tell us:
	// the static scan carries no actions, and inventing "no-op" would read as a confident "live".
	if (
		config.source === "plan" &&
		config.members.some((m) => m.action && m.action !== "no-op")
	) {
		return { ...base, state: "update-pending" };
	}

	// 6 — nominal.
	return { ...base, state: "live" };
}

/**
 * A node's resolved status: design readiness merged with the environment's server truth through the
 * precedence ladder above. Falls back to pure readiness when there's no environment status yet (the
 * create flow, or while the first fetch is in flight), so the canvas never blocks on the network.
 */
export function useNodeStatus(id: string): NodeStatus {
	const readiness = useNodeReadiness(id);
	const env = useEnvironmentStatus();
	const node = useAnyNode(id);

	return useMemo(() => {
		if (!node)
			return {
				state: readiness.state,
				drift: [],
				outputs: [],
				monthlyCost: null,
				costLines: [],
				deployed: false,
			};
		const key = nodeStatusKey(node);
		// External cards belong to a module the design doesn't own, so the design-readiness half of
		// the ladder is meaningless for them — they resolve through their own.
		if (node.data.kind === "external" && env.iac) {
			return resolveExternalStatus(
				node.data.config,
				env.iac.source,
				env.components[key],
				env,
			);
		}
		return resolveNodeStatus(readiness, env.components[key], env, {
			isCluster: node.data.kind === "cluster",
		});
	}, [readiness, env, node]);
}

/**
 * The hook-free form of {@link useNodeStatus} — resolves ONE node from an already-held graph +
 * environment status. This is what lets a collection card resolve all forty of its members in a
 * plain loop: a hook per member would break the rules of hooks the moment a secret is added.
 */
export function resolveNodeStatusFor(
	nodes: CanvasNode[],
	core: string | null,
	env: EnvironmentStatus,
	id: string,
): NodeStatus {
	const node = nodes.find((n) => n.id === id);
	const readiness = nodeReadiness(nodes, core, id);
	if (!node)
		return {
			state: readiness.state,
			drift: [],
			outputs: [],
			monthlyCost: null,
			costLines: [],
			deployed: false,
		};
	return resolveNodeStatus(readiness, env.components[nodeStatusKey(node)], env, {
		isCluster: node.data.kind === "cluster",
	});
}
