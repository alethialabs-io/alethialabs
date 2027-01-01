// SPDX-FileCopyrightText: 2027 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// HOW MANY CONTROL-PLANE NODES ARE HEALTHY (#10725, GP-D1-12).
//
// A Hetzner cluster runs its own control plane: one node, or three behind a load balancer for the
// Kubernetes API (infra/templates/project/hetzner/api_lb.tf). The cluster-alive probe lists the nodes
// and counts the control-plane ones and how many are Ready (Go `ProbeDetail.controlPlaneNodeCount`
// and `readyControlPlaneNodeCount`, stored on `environment_probes.detail`). This module decides what a
// surface may say from that: the cluster record, `list_clusters` and `list_resources kind=cluster`
// read the same view, so they cannot disagree.
//
// The rule: only what the latest probe counted is said. A cluster whose control plane the cloud runs
// (EKS, GKE, AKS, ACK) has no control-plane nodes to count and reads `null`; a Hetzner cluster whose
// node list was not read reads `null` too, never a guess from the design.
//
// Pure (no I/O), so the rule is unit-tested.

import { z } from "zod";

/** What a probe counted: the control-plane nodes and how many were Ready. */
export interface ControlPlaneNodeCounts {
	count: number;
	ready: number;
}

/** The agent-facing field `list_resources kind=cluster` and `list_clusters` carry. */
export const controlPlaneNodesFieldSchema = z
	.strictObject({
		count: z.number().int().nonnegative().describe("How many control-plane nodes the cluster runs, as the latest probe counted them."),
		healthy: z.number().int().nonnegative().describe("How many of them were Ready at that probe."),
		read_at: z.string().describe("When the probe counted them (RFC 3339)."),
	})
	.nullable()
	.describe(
		"The cluster's own control-plane nodes and how many are healthy — Hetzner runs 1, or 3 behind a load balancer for the Kubernetes API. Null when the cloud runs the control plane (EKS, GKE, AKS, ACK) or no probe has counted them.",
	);

/** The field's value. */
export type ControlPlaneNodesField = z.infer<typeof controlPlaneNodesFieldSchema>;

/** Bounds a self-hosted runner's numbers: `environment_probes.detail` is whatever a runner posted. */
const MAX_NODES = 1000;

/**
 * Reads the counts off a stored probe detail, or `null` when the probe did not count them or the
 * numbers are not a count (negative, fractional, more Ready than exist, past the bound).
 */
export function controlPlaneNodeCounts(detail: {
	controlPlaneNodeCount?: unknown;
	readyControlPlaneNodeCount?: unknown;
} | null | undefined): ControlPlaneNodeCounts | null {
	const count = detail?.controlPlaneNodeCount;
	const ready = detail?.readyControlPlaneNodeCount;
	if (typeof count !== "number" || typeof ready !== "number") return null;
	if (!Number.isInteger(count) || !Number.isInteger(ready)) return null;
	if (count < 0 || ready < 0 || ready > count || count > MAX_NODES) return null;
	return { count, ready };
}

/**
 * The field for a cluster on `provider`, from its latest probe. Only a Hetzner cluster runs its own
 * control-plane nodes; every other cloud reads `null`.
 */
export function controlPlaneNodesField(
	provider: string | null | undefined,
	counts: ControlPlaneNodeCounts | null | undefined,
	probedAt: string | null | undefined,
): ControlPlaneNodesField {
	if (provider !== "hetzner" || !counts || !probedAt) return null;
	return { count: counts.count, healthy: counts.ready, read_at: probedAt };
}

/** The parts of the sentence a surface renders ("2 of 3 control-plane nodes healthy"). */
export interface ControlPlaneNodesSentence {
	/** `all`: every node is healthy; `degraded`: some are not; `down`: none is. */
	tone: "all" | "degraded" | "down";
	healthy: number;
	count: number;
}

/** What the cluster page says about a field, or `null` when there is nothing to say. */
export function controlPlaneNodesSentence(field: ControlPlaneNodesField): ControlPlaneNodesSentence | null {
	if (!field || field.count === 0) return null;
	const tone = field.healthy === field.count ? "all" : field.healthy === 0 ? "down" : "degraded";
	return { tone, healthy: field.healthy, count: field.count };
}
