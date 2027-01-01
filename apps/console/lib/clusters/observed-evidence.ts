// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The later readings of a cluster the clusters list needs beside `project_cluster.status`
// (lib/clusters/observed-state.ts says why): each environment's latest drift scan and latest
// liveness probe — and, from the probes, the Kubernetes version the cloud reported (#10669).
//
// Service-role, like every other reader of these tables (app/server/actions/reconcile.ts,
// app/server/actions/drift.ts, lib/probes/persistence.ts): neither table carries an RLS policy for
// the app role. The scope is therefore stated here — the org's own environments, among the ids the
// caller already read through its RLS-enforced, PDP-narrowed cluster list.

import "server-only";

import { and, eq, gt, inArray, sql } from "drizzle-orm";
import { getServiceDb } from "@/lib/db";
import { environmentDrift, environmentProbes, projectEnvironments, projects } from "@/lib/db/schema";
import type { DriftEvidence, ProbeEvidence } from "@/lib/clusters/observed-state";
import { controlPlaneNodeCounts } from "@/lib/clusters/control-plane-nodes";
import { type ReadbackPair, parseVersionReadback } from "@/lib/clusters/version-readback";

/** Each environment's latest drift scan, latest probe and version read-backs, keyed by environment id. */
export interface ClusterEvidence {
	drift: Map<string, DriftEvidence>;
	probes: Map<string, ProbeEvidence>;
	/** The latest version read-back and the latest successful one. An environment with neither is absent. */
	versions: Map<string, ReadbackPair>;
}

/**
 * How far back a version read-back is looked for. `environment_probes` is append-only (one row per
 * probe, every 10 minutes in production), so the look-back is bounded; a cluster whose last
 * successful read is older than this reads as never read, which says "not read" — never a guess.
 */
const VERSION_READBACK_LOOKBACK = sql`now() - interval '30 days'`;

/**
 * Reads the latest drift scan and probe of each of `environmentIds` in `orgId` and, with
 * `opts.versions`, the latest version read-back and the latest successful one (#10669).
 */
export async function readClusterEvidence(
	orgId: string,
	environmentIds: readonly string[],
	opts: { versions?: boolean } = {},
): Promise<ClusterEvidence> {
	const drift = new Map<string, DriftEvidence>();
	const probes = new Map<string, ProbeEvidence>();
	const versions = new Map<string, ReadbackPair>();
	if (environmentIds.length === 0) return { drift, probes, versions };
	const db = getServiceDb();
	const ids = [...environmentIds];

	const latestProbe = db
		.select({
			reachable: environmentProbes.reachable,
			message: environmentProbes.message,
			probed_at: environmentProbes.probed_at,
			detail: environmentProbes.detail,
		})
		.from(environmentProbes)
		.where(eq(environmentProbes.environment_id, projectEnvironments.id))
		// `desc nulls last` to match idx_environment_probes_env_time (see lib/probes/persistence.ts).
		.orderBy(sql`${environmentProbes.probed_at} desc nulls last`)
		.limit(1)
		.as("latest_probe");

	/** The newest probe of the environment whose read-back matches `which`, within the look-back. */
	const readbackProbe = (which: "any" | "read", alias: string) =>
		db
			.select({ detail: environmentProbes.detail })
			.from(environmentProbes)
			.where(
				and(
					eq(environmentProbes.environment_id, projectEnvironments.id),
					gt(environmentProbes.probed_at, VERSION_READBACK_LOOKBACK),
					which === "read"
						? sql`${environmentProbes.detail} -> 'versionReadback' ->> 'state' = 'read'`
						: sql`${environmentProbes.detail} -> 'versionReadback' is not null`,
				),
			)
			.orderBy(sql`${environmentProbes.probed_at} desc nulls last`)
			.limit(1)
			.as(alias);
	/** Each environment's detail of that probe: at most one row per environment. */
	const readbackRows = (which: "any" | "read") => {
		const probe = readbackProbe(which, which === "read" ? "last_read_probe" : "latest_readback_probe");
		return db
			.select({ environment_id: projectEnvironments.id, detail: probe.detail })
			.from(projectEnvironments)
			.innerJoin(projects, eq(projectEnvironments.project_id, projects.id))
			.innerJoinLateral(probe, sql`true`)
			.where(and(eq(projects.org_id, orgId), inArray(projectEnvironments.id, ids)));
	};

	const [driftRows, probeRows, latestReadbacks, lastReads] = await Promise.all([
		// One row per (project, environment): the table is latest-wins (unique key).
		db
			.select({
				environment_id: environmentDrift.environment_id,
				details: environmentDrift.details,
				scanned_at: environmentDrift.scanned_at,
			})
			.from(environmentDrift)
			.innerJoin(projects, eq(environmentDrift.project_id, projects.id))
			.where(and(eq(projects.org_id, orgId), inArray(environmentDrift.environment_id, ids))),
		db
			.select({
				environment_id: projectEnvironments.id,
				reachable: latestProbe.reachable,
				message: latestProbe.message,
				probed_at: latestProbe.probed_at,
				detail: latestProbe.detail,
			})
			.from(projectEnvironments)
			.innerJoin(projects, eq(projectEnvironments.project_id, projects.id))
			.innerJoinLateral(latestProbe, sql`true`)
			.where(and(eq(projects.org_id, orgId), inArray(projectEnvironments.id, ids))),
		// The version read-backs only for a caller that shows a version: the others (the missing-cluster
		// check, the reconcile view) would pay two lateral reads per environment for nothing.
		opts.versions ? readbackRows("any") : [],
		opts.versions ? readbackRows("read") : [],
	]);

	for (const r of driftRows) {
		if (!r.environment_id) continue;
		drift.set(r.environment_id, { scannedAt: r.scanned_at.toISOString(), details: r.details ?? [] });
	}
	for (const r of probeRows) {
		probes.set(r.environment_id, {
			reachable: r.reachable,
			probedAt: r.probed_at.toISOString(),
			message: r.message,
			gone: r.detail?.gone === true,
			controlPlaneNodes: controlPlaneNodeCounts(r.detail),
		});
	}
	for (const r of latestReadbacks) {
		const latest = parseVersionReadback(r.detail?.versionReadback);
		if (latest) versions.set(r.environment_id, { latest, lastRead: latest.state === "read" ? latest : null });
	}
	for (const r of lastReads) {
		const lastRead = parseVersionReadback(r.detail?.versionReadback);
		if (!lastRead || lastRead.state !== "read") continue;
		versions.set(r.environment_id, { latest: versions.get(r.environment_id)?.latest ?? lastRead, lastRead });
	}
	return { drift, probes, versions };
}
