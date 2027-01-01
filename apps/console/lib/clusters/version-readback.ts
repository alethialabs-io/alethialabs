// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// THE VERSION SHOWN IS THE VERSION RUNNING (#10669, DD-U7).
//
// `project_cluster.cluster_version` is the version the DESIGN asked for. GKE (release channel), AKS
// (patch channel) and EKS (a STANDARD-support cluster is upgraded by AWS at the end of standard
// support) move the running version themselves, so that column is not what runs. The runner reads
// the running version back from each cloud (packages/core/upgrade/readback, `readback.Result`) and
// this module decides what a surface may claim from it.
//
// The rule, in one line: a version the cloud has not told us is never shown as a version. When no
// read-back exists, or the latest one failed, the state is `not_read` — with when it was last read —
// and the designed version is shown only AS the designed version, never in the running slot.
//
// Pure (no I/O, the clock is a parameter) so the cluster record, `list_resources kind=cluster` and
// the environment badge agree and the rule is unit-tested.

import { z } from "zod";

/** Days before the end of support at which a surface warns (BETA-ACCEPTANCE GP-D7-05: 60 and 30). */
export const SUPPORT_WARNING_DAYS = [60, 30] as const;

const driftStatus = z.enum(["none", "ahead", "behind", "unpinned", "unknown"]);

/**
 * Bounds on what a stored read-back may carry. The runner's Go reader keeps far inside them (a
 * 300-character message, at most 50 EKS node groups); they exist because `environment_probes.detail`
 * is whatever a runner posted, and a self-hosted runner is not ours. A read-back past them is not a
 * read-back, and reads as not read.
 */
const MAX_MESSAGE = 1000;
const MAX_NODE_POOLS = 500;

/** The wire shape of the Go `readback.Result` (packages/core/upgrade/readback/readback.go). */
export const versionReadbackSchema = z.object({
	state: z.enum(["read", "not_read"]),
	provider: z.string(),
	readAt: z.string(),
	method: z.string().optional().default(""),
	controlPlane: z
		.object({ version: z.string(), platformVersion: z.string().optional() })
		.optional(),
	nodePools: z
		.array(z.object({ name: z.string().max(MAX_MESSAGE), version: z.string().max(MAX_MESSAGE) }))
		.max(MAX_NODE_POOLS)
		.nullish()
		.transform((v) => v ?? []),
	nodePoolsRead: z.number().int().nonnegative().optional().default(0),
	nodePoolsUnread: z.string().max(MAX_MESSAGE).optional(),
	designed: z.string().optional(),
	drift: z.object({ status: driftStatus, level: z.enum(["minor", "patch"]).optional() }),
	support: z
		.object({
			plan: z.enum(["standard", "extended", "upstream"]),
			standardEnd: z.string().optional(),
			extendedEnd: z.string().optional(),
			end: z.string(),
			source: z.enum(["provider_api", "dated_table"]),
			sourceUrl: z.string(),
			asOf: z.string().optional(),
		})
		.optional(),
	supportUnknown: z.string().max(MAX_MESSAGE).optional(),
	error: z.string().max(MAX_MESSAGE).optional(),
});

/** One parsed read-back. */
export type VersionReadback = z.infer<typeof versionReadbackSchema>;

/** Parses a stored read-back; anything that is not one is `null` (treated as never read). */
export function parseVersionReadback(raw: unknown): VersionReadback | null {
	const parsed = versionReadbackSchema.safeParse(raw);
	if (!parsed.success) return null;
	// A "read" without a control plane is not a read: refuse it rather than show an empty version.
	if (parsed.data.state === "read" && !parsed.data.controlPlane) return null;
	return parsed.data;
}

/**
 * The read-back a PROBE_CLUSTER job attached to `environment_probes.detail` under
 * `versionReadback`, or `null` when that probe carried none.
 */
export function readbackFromProbeDetail(detail: unknown): VersionReadback | null {
	if (typeof detail !== "object" || detail === null || !("versionReadback" in detail)) return null;
	return parseVersionReadback(detail.versionReadback);
}

/** The latest read-back and the latest SUCCESSFUL one, from probe details newest first. */
export interface ReadbackPair {
	latest: VersionReadback | null;
	lastRead: VersionReadback | null;
}

/** Picks the latest read-back and the latest successful one from probe details, newest first. */
export function pickReadbacks(detailsNewestFirst: readonly unknown[]): ReadbackPair {
	let latest: VersionReadback | null = null;
	let lastRead: VersionReadback | null = null;
	for (const d of detailsNewestFirst) {
		const rb = readbackFromProbeDetail(d);
		if (!rb) continue;
		latest ??= rb;
		if (rb.state === "read") {
			lastRead = rb;
			break;
		}
	}
	return { latest, lastRead };
}

/** How close the end of support is. */
export type SupportWarning = "none" | "within_60_days" | "within_30_days" | "ended";

/** The support end as a surface shows it. */
export interface SupportView {
	plan: "standard" | "extended" | "upstream";
	end: string;
	standardEnd: string | null;
	extendedEnd: string | null;
	daysLeft: number;
	warning: SupportWarning;
	source: "provider_api" | "dated_table";
	sourceUrl: string;
	/** Set for a dated table: the date the table was copied. A surface must show it. */
	asOf: string | null;
}

/** What a surface may claim about a cluster's Kubernetes version. */
export type ClusterVersionView =
	| {
			state: "not_read";
			/** The version the design asks for — shown only as the designed version. */
			designed: string | null;
			/** When the version was last read successfully, or null when it never was. */
			lastReadAt: string | null;
			/** When the latest (failed) read was attempted, or null when none was. */
			attemptedAt: string | null;
			/** Why it is not read: the failed read's error, or that no read has run. */
			reason: string;
	  }
	| {
			state: "read";
			running: string;
			platformVersion: string | null;
			designed: string | null;
			readAt: string;
			drift: { status: z.infer<typeof driftStatus>; level: "minor" | "patch" | null };
			/** Only the node pools whose version differs from the control plane. */
			nodePools: { name: string; version: string }[];
			nodePoolsRead: number;
			nodePoolsUnread: string | null;
			support: SupportView | null;
			supportUnknown: string | null;
	  };

const DAY_MS = 86_400_000;

/** Whole days from `now` to the end of the given UTC date (negative once it has passed). */
export function daysUntil(dateYmd: string, now: Date): number | null {
	const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateYmd);
	if (!m) return null;
	const end = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
	const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
	return Math.round((end - today) / DAY_MS);
}

/** The warning band for a number of days left. */
export function supportWarning(daysLeft: number): SupportWarning {
	if (daysLeft < 0) return "ended";
	if (daysLeft <= SUPPORT_WARNING_DAYS[1]) return "within_30_days";
	if (daysLeft <= SUPPORT_WARNING_DAYS[0]) return "within_60_days";
	return "none";
}

/** Input to {@link clusterVersionView}. */
export interface ClusterVersionInput {
	/** `project_cluster.cluster_version` — what the design asks for. */
	designedVersion: string | null | undefined;
	/** From {@link pickReadbacks}. */
	readbacks: ReadbackPair;
	now: Date;
}

/** Decides what may be claimed about a cluster's version from its read-backs. */
export function clusterVersionView({ designedVersion, readbacks, now }: ClusterVersionInput): ClusterVersionView {
	const designed = designedVersion?.trim() ? designedVersion.trim() : null;
	const { latest, lastRead } = readbacks;
	if (!latest || latest.state !== "read" || !latest.controlPlane) {
		return {
			state: "not_read",
			designed,
			lastReadAt: lastRead?.readAt ?? null,
			attemptedAt: latest?.readAt ?? null,
			reason: latest?.error ?? "The version has not been read from the cloud yet.",
		};
	}
	let support: SupportView | null = null;
	if (latest.support) {
		const daysLeft = daysUntil(latest.support.end, now);
		if (daysLeft !== null) {
			support = {
				plan: latest.support.plan,
				end: latest.support.end,
				standardEnd: latest.support.standardEnd ?? null,
				extendedEnd: latest.support.extendedEnd ?? null,
				daysLeft,
				warning: supportWarning(daysLeft),
				source: latest.support.source,
				sourceUrl: latest.support.sourceUrl,
				asOf: latest.support.asOf ?? null,
			};
		}
	}
	return {
		state: "read",
		running: latest.controlPlane.version,
		platformVersion: latest.controlPlane.platformVersion ?? null,
		designed,
		readAt: latest.readAt,
		drift: { status: latest.drift.status, level: latest.drift.level ?? null },
		nodePools: latest.nodePools,
		nodePoolsRead: latest.nodePoolsRead,
		nodePoolsUnread: latest.nodePoolsUnread ?? null,
		support,
		supportUnknown: support ? null : (latest.supportUnknown ?? "No support date was returned for this version."),
	};
}

const supportWarningSchema = z.enum(["none", "within_60_days", "within_30_days", "ended"]);

/**
 * The flat, snake_case fields `list_resources kind=cluster`, `list_clusters` and the CLI's cluster
 * list and detail carry. One schema, so the agent surface, the CLI wire and this module cannot
 * disagree about a field's name or its values.
 */
export const clusterVersionFieldsSchema = z.strictObject({
	version_state: z.enum(["read", "not_read"]).describe("read: the version below was read from the cloud. not_read: it was not, and version_running is null."),
	version_running: z.string().nullable().describe("The Kubernetes version the cloud reports the control plane runs. Null unless version_state is read."),
	version_designed: z.string().nullable().describe("The version the design asks for. Never the running version."),
	version_read_at: z.string().nullable().describe("When the latest read was attempted (RFC 3339)."),
	version_last_read_at: z.string().nullable().describe("When the version was last read successfully, or null when it never was."),
	version_drift: driftStatus.describe("The running version against the applied one: none, ahead (the cloud moved it), behind, unpinned or unknown."),
	version_drift_level: z.enum(["minor", "patch"]).nullable(),
	node_pools_differing: z.array(z.strictObject({ name: z.string(), version: z.string() })).describe("Only the node pools whose version differs from the control plane."),
	support_end: z.string().nullable().describe("The end of support for the running minor on the cluster's plan (YYYY-MM-DD)."),
	support_plan: z.enum(["standard", "extended", "upstream"]).nullable(),
	support_days_left: z.number().int().nullable(),
	support_warning: supportWarningSchema.nullable(),
	support_source: z.enum(["provider_api", "dated_table"]).nullable(),
	support_source_url: z.string().nullable(),
	support_as_of: z.string().nullable().describe("For a dated table: the date it was copied."),
	version_note: z.string().nullable().describe("Why the version or the support end is not known, when it is not."),
});

/** The flat, snake_case fields an agent-facing cluster row carries. */
export type ClusterVersionFields = z.infer<typeof clusterVersionFieldsSchema>;

/** Flattens a view for an agent-facing list row. `version_running` is null unless it was read. */
export function clusterVersionFields(view: ClusterVersionView): ClusterVersionFields {
	if (view.state === "not_read") {
		return {
			version_state: "not_read",
			version_running: null,
			version_designed: view.designed,
			version_read_at: view.attemptedAt,
			version_last_read_at: view.lastReadAt,
			version_drift: "unknown",
			version_drift_level: null,
			node_pools_differing: [],
			support_end: null,
			support_plan: null,
			support_days_left: null,
			support_warning: null,
			support_source: null,
			support_source_url: null,
			support_as_of: null,
			version_note: view.reason,
		};
	}
	return {
		version_state: "read",
		version_running: view.running,
		version_designed: view.designed,
		version_read_at: view.readAt,
		version_last_read_at: view.readAt,
		version_drift: view.drift.status,
		version_drift_level: view.drift.level,
		node_pools_differing: view.nodePools,
		support_end: view.support?.end ?? null,
		support_plan: view.support?.plan ?? null,
		support_days_left: view.support?.daysLeft ?? null,
		support_warning: view.support?.warning ?? null,
		support_source: view.support?.source ?? null,
		support_source_url: view.support?.sourceUrl ?? null,
		support_as_of: view.support?.asOf ?? null,
		version_note: view.supportUnknown ?? view.nodePoolsUnread,
	};
}
