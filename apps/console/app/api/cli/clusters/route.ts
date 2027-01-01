// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { type SQL, eq, inArray, sql } from "drizzle-orm";
import { NextResponse } from "next/server";
import { authorizeCli } from "@/lib/authz/guard";
import { cliViewableProjectIds } from "@/lib/cli/project-access";
import {
	type CursorScope,
	MAX_PAGE_SIZE,
	cursorKey,
	paginate,
	parsePageOpts,
} from "@/lib/cli/paging";
import { clusterEnvironmentJoin, clusterRegion } from "@/lib/cli/cluster-placement";
import { cliJson } from "@/lib/cli/respond";
import { displayedK8sVersion } from "@/lib/cloud-providers/hetzner-k8s-pin";
import { readClusterEvidence } from "@/lib/clusters/observed-evidence";
import { clusterVersionFields, clusterVersionView } from "@/lib/clusters/version-readback";
import { getServiceDb } from "@/lib/db";
import { cloudIdentities, projectCluster, projectEnvironments, projects } from "@/lib/db/schema";
import { cliClustersPageResponse } from "@/lib/validations/cli-contract";

/** The collection name a `/api/cli/clusters` cursor is bound to. See {@link CursorScope}. */
const CLUSTERS_LIST = "clusters";

/**
 * Lists the org's project clusters, cursor-paged, joined with the parent project's name and
 * region and the cluster's own environment (lib/cli/cluster-placement.ts). Wire-locked: the flat `project_*` keys are the
 * frozen CLI contract.
 *
 * ── THE TENANCY PREDICATE: ONE COLUMN OF THE TABLE BEING PAGED ─────────────────────────────────
 *
 *     project_cluster.org_id = $1
 *
 * `countScoped` issues `SELECT 1 FROM <table> WHERE <scope>` over ONE table, so the scope has to be
 * expressible on a column of `project_cluster` itself — a scope naming `projects.org_id` renders
 * `SELECT 1 FROM project_cluster WHERE projects.org_id = $1`, a missing-FROM-clause ERROR. #3672
 * met that with a semijoin (`project_id IN (SELECT id FROM projects WHERE org_id = $1)`) because
 * the table had no tenant column. #4116 gave it one: `project_cluster.org_id` is a copy of the
 * parent's `projects.org_id` that the DATABASE keeps equal — a trigger overwrites it from the parent
 * on every insert and move, a trigger on `projects` rewrites it when the project changes org, and a
 * CHECK makes NULL unstorable (see the tenancy note in lib/db/schema/project-components.ts). So the
 * predicate is now the column, and the count and the rows query receive the identical fragment;
 * `paginate` hands it to both, and the rows query adds only the keyset predicate on top.
 *
 * The scope ALSO carries a visibility predicate — `project_cluster.project_id` among the projects
 * the caller may view — on the same table and for the same reason. It narrows within the tenancy
 * boundary; it is not part of it.
 *
 * WHY ONE COLUMN MATTERS HERE. These routes read through `getServiceDb()`, whose role bypasses
 * RLS, so this predicate is the entire tenancy boundary. A boundary that spans two tables has a
 * second place to widen it: drop the join condition, or leave the join and lose the `WHERE`, and the
 * query still parses and still returns rows — another org's. An equality on the paged table's own
 * column has no such shape. It also takes exactly one subject, `actor.orgId`; the caller's identity
 * never enters it, which is the failure `/api/jobs` shipped and reverted when it copied the
 * `owner_all` RLS policy into a service-role query (see that route's doc — RLS binds
 * `app.current_owner` to the session's human, while a service token's `actor.userId` is whoever
 * MINTED it).
 *
 * ── ORDERING: `created_at`, NOT `updated_at` ───────────────────────────────────────────────────
 *
 * This list was ordered `updated_at DESC`. A KEYSET CURSOR CANNOT WALK A MUTABLE ORDERING KEY.
 * The whole property a cursor buys over an offset is that a page asks for the rows strictly below
 * a FIXED position, so concurrent writes cannot shift the window; `updated_at` is rewritten every
 * time a cluster's status changes, which is precisely what a caller is paging through a cluster
 * list to watch. A row touched mid-walk jumps above the cursor and is served twice, and a row
 * that was above it and is touched again is never reached — the same duplicate-and-skip behaviour
 * offsets have, reintroduced through the mechanism that was supposed to remove it.
 *
 * So the walk uses the vocabulary's canonical `(created_at DESC NULLS LAST, id DESC NULLS LAST)`,
 * which is immutable. The visible cost is that `alethia cluster list` now prints oldest-created
 * last rather than least-recently-touched last; the SET is unchanged, because the Go client walks
 * every page (`api.GetClusters`). It also removes the need #3857 anticipated for a second cursor
 * index on `updated_at`.
 *
 * NO INDEX IS ADDED FOR THIS, DELIBERATELY, AND THE REASON IS THE CAP. `idx_jobs_org_cursor`
 * exists because a busy org's `jobs` is unbounded; `project_cluster` holds at most one row per
 * project environment, so a scope-then-sort over it is bounded by the org's environment count and
 * is far below `DEFAULT_COUNT_CAP`. If that stops being true the index is a migration, not a
 * change here.
 *
 * ── PAGING ────────────────────────────────────────────────────────────────────────────────────
 *
 * `page` is the shared vocabulary (`lib/cli/paging.ts`): `?limit=` defaults to 50 and clamps at
 * 200, `?cursor=` walks, `page.next_cursor` is `null` at exhaustion, and `page.total` is capped —
 * read `page.mode` before printing it as a count.
 *
 * THERE IS NO `?offset=` HERE. `/api/jobs` kept one because a shipped CLI walks it by offset and
 * an ignored parameter would page the same rows forever. Nothing has ever sent an offset to this
 * endpoint — it returned the whole collection — so honouring one would be inventing a second
 * mechanism rather than keeping a promise.
 *
 * THIS ENDPOINT USED TO RETURN EVERY ROW, so the conversion can silently truncate a client that
 * reads `clusters` and stops. `packages/core/api/api.go`'s `GetClusters` is changed in the same
 * change to walk the cursor to exhaustion through `api.AllPages`, which keeps `alethia cluster
 * list` and `alethia cluster get`'s picker listing the whole collection. An OLDER CLI binary
 * against a newer server still sees ONE page — it has no walk — which is why a request carrying
 * neither `limit` nor `cursor` is served at MAX_PAGE_SIZE rather than at the default; see the
 * handler. That does not make an old binary correct, it moves the cliff from 50 to 200.
 */
export async function GET(req: Request) {
	const auth = await authorizeCli(req, "view", { type: "project" });
	if ("error" in auth) return auth.error;
	const { actor } = auth;

	const { searchParams } = new URL(req.url);
	const cursorScope: CursorScope = { orgId: actor.orgId, list: CLUSTERS_LIST };
	const parsed = parsePageOpts(searchParams, cursorScope);
	if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 });

	// A CLIENT THAT ASKED FOR NO PAGE GETS THE CEILING, NOT THE DEFAULT PAGE.
	//
	// This endpoint returned the whole collection until #3672, so a caller that sends neither
	// `limit` nor `cursor` is one that has never heard of paging — a pre-#3672 binary. Serving it
	// DEFAULT_PAGE_SIZE truncates silently at 50, and for one of the two callers that is worse than
	// a short list: `cluster get <name>` feeds this straight into `resolveCluster`, which reads "no
	// match in this slice" as a hard error, so the 51st cluster reports "no cluster matches your
	// selector" — indistinguishable from a typo. The ordering change compounds it, because the
	// reachable window is now newest-CREATED rather than most-recently-touched, so the long-lived
	// clusters someone is most likely to name by hand are exactly the ones that fall off.
	//
	// MAX_PAGE_SIZE moves that cliff to 200, above realistic org sizes, while keeping the response
	// bounded — which is the whole point of the conversion. It is not a fix for the truncation (a
	// pre-#3672 binary still cannot walk); it is choosing the bound that makes the truncation
	// unreachable in practice instead of reachable at 50.
	//
	// An empty value is absent, matching parsePageOpts, so `?limit=` is not read as "asked".
	const asked = (key: string) => {
		const raw = searchParams.get(key);
		return raw !== null && raw !== "";
	};
	const opts =
		!asked("limit") && !asked("cursor")
			? { ...parsed.opts, limit: MAX_PAGE_SIZE }
			: parsed.opts;

	try {
		const db = getServiceDb();

		// The scope, as TWO predicates on columns of the table being paged, and the SAME object the
		// count and the rows query receive:
		//   1. tenancy — `project_cluster.org_id`, the column the database derives from the parent
		//      project (#4116). This is the boundary; nothing else here widens or replaces it.
		//   2. visibility — `project_cluster.project_id` among the projects the caller may view, so a
		//      project-scoped deny hides that project's clusters.
		// Both name `project_cluster` alone, so the single-table count sees exactly the rows the page
		// returns.
		const viewable = await cliViewableProjectIds(actor);
		const scope: [SQL, ...(SQL | undefined)[]] = [
			eq(projectCluster.org_id, actor.orgId),
			// `inArray` over an empty set renders `false`: a caller who may view no project lists none.
			inArray(projectCluster.project_id, viewable),
		];

		const { items, page } = await paginate({
			db,
			table: projectCluster,
			createdAt: projectCluster.created_at,
			id: projectCluster.id,
			scope,
			cursor: cursorScope,
			opts,
			rows: (query) =>
				db
					.select({
						id: projectCluster.id,
						cluster_name: projectCluster.cluster_name,
						cluster_version: projectCluster.cluster_version,
						instance_types: projectCluster.instance_types,
						node_min_size: projectCluster.node_min_size,
						node_max_size: projectCluster.node_max_size,
						node_desired_size: projectCluster.node_desired_size,
						status: projectCluster.status,
						status_message: projectCluster.status_message,
						argocd_url: projectCluster.argocd_url,
						estimated_monthly_cost: projectCluster.estimated_monthly_cost,
						created_at: projectCluster.created_at,
						updated_at: projectCluster.updated_at,
						// The ordering key as Postgres renders it — six fractional digits. Reading
						// `projectCluster.created_at` here would hand back a millisecond-precision JS
						// Date and the cursor built from it would silently skip every row in the gap.
						cursor_key: cursorKey(projectCluster.created_at),
						project_name: projects.project_name,
						resource_name: projects.resource_name,
						// The cluster's own environment and region; a cluster with no environment of its
						// own reads the project's default one (lib/cli/cluster-placement.ts).
						environment: projectEnvironments.name,
						region: clusterRegion,
						// Internal — the environment whose probes carry the version read-back, and the cloud the
						// designed version is resolved for (#10669). Stripped from the response.
						environment_id: projectEnvironments.id,
						provider: cloudIdentities.provider,
					})
					.from(projectCluster)
					// PROJECTION JOINS, NOT SCOPE JOINS — the scope is `org_id` and `project_id` on
					// `project_cluster` above.
					// `project_id` is NOT NULL and references `projects.id`, so this innerJoin is
					// 1:1 and cannot drop a row the count included. The leftJoin cannot duplicate
					// one either: it matches the cluster's own environment by id, or, only when the
					// cluster has none, the project's one default environment
					// (`project_environments_one_default`). Both facts are
					// what let `countScoped`'s single-table count equal the rows this returns.
					.innerJoin(projects, eq(projectCluster.project_id, projects.id))
					.leftJoin(projectEnvironments, clusterEnvironmentJoin)
					// By primary key, so it cannot duplicate a row either. A cluster's own placement wins
					// over its project's (NULL inherits), as on the detail route.
					.leftJoin(
						cloudIdentities,
						eq(cloudIdentities.id, sql`coalesce(${projectCluster.cloud_identity_id}, ${projects.cloud_identity_id})`),
					)
					.where(query.where)
					.orderBy(...query.orderBy)
					.limit(query.limit),
			positionOf: (r) => ({ createdAt: r.cursor_key, id: r.id }),
		});

		// The version each cluster runs, read back by its probes (#10669): one batched read for the page's
		// environments, the same one the console's cluster list makes.
		const envIds = [...new Set(items.map((r) => r.environment_id).filter((x): x is string => x !== null))];
		const evidence = await readClusterEvidence(actor.orgId, envIds, { versions: true });
		const now = new Date();
		const clusters = items.map(({ cursor_key: _cursor, environment_id, provider, ...r }) => ({
			...r,
			environment: r.environment ?? "development",
			version: environment_id
				? clusterVersionFields(
						clusterVersionView({
							designedVersion: displayedK8sVersion(provider, r.cluster_version),
							readbacks: evidence.versions.get(environment_id) ?? { latest: null, lastRead: null },
							now,
						}),
					)
				: null,
		}));

		return cliJson(cliClustersPageResponse, { clusters, page });
	} catch (err: unknown) {
		const message =
			err instanceof Error ? err.message : "Internal Server Error";
		return NextResponse.json({ error: message }, { status: 500 });
	}
}
