// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The read cores of the CLI's project routes, lifted out of the route handlers so a second caller
// reads exactly what the CLI reads (#6877).
//
// The second caller is the design file job's snapshot builder (lib/jobs/design-file-snapshot.ts):
// it freezes, at enqueue, the inputs `packages/core/designfile` reads through `ExportReader` and
// `PlanReader`. Those interfaces were written against these routes' wire shapes, so the snapshot
// must hold the same shapes. Copying the queries into the builder would give the job a second
// opinion of "what an environment's add-ons look like on the wire", and the first place the two
// drifted would be a design file that plans as a change against the console it came from.
//
// Nothing here authenticates or authorizes. Every function takes ids the caller has ALREADY
// established: the route through `authorizeCli` + `resolveCliProjectAuthorized`, the builder through
// the same `resolveCliProjectAuthorized`. Every query still carries the org filter, as each route's
// did, because these run on the service connection (RLS bypassed).

import { and, asc, desc, eq, inArray } from "drizzle-orm";
import { getAddOn } from "@/lib/addons/catalog";
import { addOnUpdateNotice } from "@/lib/addons/update-notice";
import { personalIdentityAuthor } from "@/lib/authz/actor-credential";
import type { Actor } from "@/lib/authz/types";
import { storedAddonSettings } from "@/lib/cli/addon-catalog";
import { type CursorScope, type PageOpts, cursorKey, paginate } from "@/lib/cli/paging";
import { getServiceDb } from "@/lib/db";
import {
	cloudIdentities,
	projectAddons,
	projectEnvironments,
	projectFabrics,
	projectIacSources,
	projects,
} from "@/lib/db/schema";
import { identityScopeWhere } from "@/lib/runners/claim-identity";
import type { CloudCredentials } from "@/types/jsonb.types";

/** The cursor list name of a project's environments. */
export const ENVIRONMENTS_LIST = "project-environments";
/** The cursor list name of an environment's catalog add-ons. */
export const ADDONS_LIST = "project-addons";
/** The cursor list name of an environment's BYO charts. */
export const BYO_CHARTS_LIST = "project-byo-charts";

/** A project the caller has already been authorized to read, in the caller's org. */
export interface CliProjectScope {
	readonly orgId: string;
	readonly projectId: string;
}

/**
 * One environment of such a project. `environmentName` is what the response names the environment
 * as: the route passes the name it resolved `?env=` to, or "" when it fell back to the default.
 */
export interface CliEnvironmentScope extends CliProjectScope {
	readonly environmentId: string;
	readonly environmentName: string;
}

/**
 * The ConfigurationSummary rows of `projectIds` in `orgId`, newest first. Wire-locked: the frozen
 * summary keys (e.g. `cloud_provider` ← identity provider) the CLI `configurations list` parses.
 */
export async function cliConfigurationSummaries(orgId: string, projectIds: readonly string[]) {
	if (projectIds.length === 0) return [];
	const rows = await getServiceDb()
		.select({
			id: projects.id,
			project_name: projects.project_name,
			// The console address of the project. Links are built from this, never from the name.
			slug: projects.slug,
			// M1: environment + status from the project's default environment.
			environment_stage: projectEnvironments.name,
			status: projectEnvironments.status,
			region: projects.region,
			cloud_provider: cloudIdentities.provider,
			estimated_monthly_cost: projects.estimated_monthly_cost,
			created_at: projects.created_at,
			updated_at: projects.updated_at,
		})
		.from(projects)
		.leftJoin(cloudIdentities, eq(projects.cloud_identity_id, cloudIdentities.id))
		.leftJoin(
			projectEnvironments,
			and(
				eq(projectEnvironments.project_id, projects.id),
				eq(projectEnvironments.is_default, true),
			),
		)
		.where(and(eq(projects.org_id, orgId), inArray(projects.id, [...projectIds])))
		.orderBy(desc(projects.created_at));

	return rows.map((r) => ({
		...r,
		environment_stage: r.environment_stage ?? "development",
		status: r.status ?? "DRAFT",
		cloud_provider: r.cloud_provider ?? "",
	}));
}

/**
 * The verified cloud identities `actor` may use: the org's shared (`org`) identities, plus — for a
 * signed-in person — their own `personal` ones. The same rule the console's identity reads apply
 * through RLS, so a member never sees another member's personal identity and a service token sees
 * only the org's.
 */
export async function cliCloudIdentities(actor: Actor) {
	const identities = await getServiceDb()
		.select({
			id: cloudIdentities.id,
			provider: cloudIdentities.provider,
			credentials: cloudIdentities.credentials,
			created_at: cloudIdentities.created_at,
		})
		.from(cloudIdentities)
		.where(
			and(
				identityScopeWhere(actor.orgId, personalIdentityAuthor(actor)),
				eq(cloudIdentities.is_verified, true),
			),
		)
		.orderBy(asc(cloudIdentities.provider));

	return identities.map((i) => ({
		id: i.id,
		provider: i.provider,
		label: cloudIdentityLabel(i.provider, i.credentials),
		created_at: i.created_at,
	}));
}

/** The label the CLI shows for a cloud identity, and the one `cloud.account` in a design file names. */
export function cloudIdentityLabel(provider: string, credentials: CloudCredentials | null): string {
	if (!credentials) return provider.toUpperCase();

	switch (provider) {
		case "aws":
			return credentials.account_id ? `AWS (${credentials.account_id})` : "AWS";
		case "gcp":
			return credentials.project_id ? `GCP (${credentials.project_id})` : "GCP";
		case "azure":
			return credentials.subscription_id ? `Azure (${credentials.subscription_id})` : "Azure";
		default:
			return provider.toUpperCase();
	}
}

/** Maps an environment row to its CLI wire shape.
 *
 * `fabricName` is passed in rather than read off the row, because the row carries only
 * `fabric_id` and a uuid does not communicate the thing worth seeing: that five environments
 * share ONE Fabric. Callers resolve the name (GET joins, POST looks up the one it just placed). */
export function toEnvironmentWire(
	row: typeof projectEnvironments.$inferSelect,
	fabricName: string | null,
) {
	return {
		id: row.id,
		name: row.name,
		stage: row.stage,
		status: row.status,
		is_default: row.is_default,
		region: row.region,
		placement_mode: row.placement_mode,
		namespace: row.namespace,
		fabric: fabricName,
		lifecycle: row.lifecycle,
	};
}

/** One page of a project's environments (default first, then by creation), in wire shape. */
export async function listCliEnvironmentsPage(scope: CliProjectScope, opts: PageOpts) {
	const cursor: CursorScope = { orgId: scope.orgId, list: ENVIRONMENTS_LIST };
	// LEFT join: a `dedicated` environment whose Fabric has not been created yet, and any
	// environment placed on none, must still appear. An inner join would silently drop rows
	// from a list whose job is to account for every tier.
	const db = getServiceDb();
	const { items, page } = await paginate({
		db,
		table: projectEnvironments,
		createdAt: projectEnvironments.created_at,
		id: projectEnvironments.id,
		scope: [eq(projectEnvironments.project_id, scope.projectId)],
		cursor,
		opts,
		rows: (query) =>
			db
				.select({
					environment: projectEnvironments,
					fabricName: projectFabrics.name,
					cursor_key: cursorKey(projectEnvironments.created_at),
				})
				.from(projectEnvironments)
				.leftJoin(projectFabrics, eq(projectEnvironments.fabric_id, projectFabrics.id))
				.where(query.where)
				.orderBy(desc(projectEnvironments.is_default), ...query.orderBy)
				.limit(query.limit),
		positionOf: (row) => ({ createdAt: row.cursor_key, id: row.environment.id }),
	});
	return {
		environments: items.map(({ cursor_key: _cursor, ...r }) =>
			toEnvironmentWire(r.environment, r.fabricName),
		),
		page,
	};
}

/**
 * The catalogue's update offer for one row, in wire shape, or null. An add-on that has left the
 * catalogue has nothing to offer.
 */
function addonUpdateWire(addonId: string, mode: "managed" | "gitops", version: string | null) {
	const def = getAddOn(addonId);
	if (!def) return null;
	const notice = addOnUpdateNotice(def, { mode, version });
	if (!notice) return null;
	return {
		kind: notice.kind,
		catalog_version: notice.catalogVersion,
		security: notice.security !== null,
		security_summary: notice.security?.summary ?? null,
		advisory_url: notice.security?.advisoryUrl ?? null,
	};
}

/** One page of an environment's catalog add-ons, in wire shape. */
export async function listCliAddonsPage(scope: CliEnvironmentScope, opts: PageOpts) {
	const cursor: CursorScope = { orgId: scope.orgId, list: ADDONS_LIST };
	const db = getServiceDb();
	const { items, page } = await paginate({
		db,
		table: projectAddons,
		createdAt: projectAddons.created_at,
		id: projectAddons.id,
		scope: [
			eq(projectAddons.project_id, scope.projectId),
			eq(projectAddons.environment_id, scope.environmentId),
			eq(projectAddons.source, "catalog"),
		],
		cursor,
		opts,
		rows: (query) =>
			db
				.select({
					id: projectAddons.id,
					addon_id: projectAddons.addon_id,
					enabled: projectAddons.enabled,
					mode: projectAddons.mode,
					version: projectAddons.version,
					namespace: projectAddons.namespace,
					status: projectAddons.status,
					health: projectAddons.health,
					sync_status: projectAddons.sync_status,
					last_synced_at: projectAddons.last_synced_at,
					values: projectAddons.values,
					values_yaml: projectAddons.values_yaml,
					cursor_key: cursorKey(projectAddons.created_at),
				})
				.from(projectAddons)
				.innerJoin(projects, eq(projectAddons.project_id, projects.id))
				.where(and(query.where, eq(projects.org_id, scope.orgId)))
				.orderBy(...query.orderBy)
				.limit(query.limit),
		positionOf: (row) => ({ createdAt: row.cursor_key, id: row.id }),
	});

	return {
		environment: scope.environmentName,
		addons: items.map(({ id: _id, cursor_key: _cursor, ...r }) => ({
			addon_id: r.addon_id,
			// What the catalogue offers this install (#6537) — the same rule as the console card.
			update: addonUpdateWire(r.addon_id, r.mode, r.version),
			enabled: r.enabled,
			mode: r.mode,
			// The EFFECTIVE version — the pin, else the catalog's default — and which of the two it
			// is (#5525). This is the same precedence the console's deploy-snapshot builder applies
			// through resolveAddOnInstall (lib/addons/catalog.ts); the runner does no resolution of
			// its own and only writes the snapshot's version into targetRevision.
			version: r.version ?? getAddOn(r.addon_id)?.version ?? null,
			version_pinned: r.version !== null,
			namespace: r.namespace,
			status: r.status,
			health: r.health,
			sync: r.sync_status,
			last_synced_at: r.last_synced_at?.toISOString() ?? null,
			// What `alethia plan` diffs an `alethia.yaml` add-on against (#5528). Secret settings
			// are REMOVED here, not masked, and only their names travel — see storedAddonSettings.
			...storedAddonSettings(r.addon_id, r.values),
			values_yaml: r.values_yaml,
		})),
		page,
	};
}

/** One page of an environment's BYO Helm charts (source='byo'), status only, in wire shape. */
export async function listCliByoChartsPage(scope: CliEnvironmentScope, opts: PageOpts) {
	const cursor: CursorScope = { orgId: scope.orgId, list: BYO_CHARTS_LIST };
	const db = getServiceDb();
	const { items, page } = await paginate({
		db,
		table: projectAddons,
		createdAt: projectAddons.created_at,
		id: projectAddons.id,
		scope: [
			eq(projectAddons.project_id, scope.projectId),
			eq(projectAddons.environment_id, scope.environmentId),
			eq(projectAddons.source, "byo"),
		],
		cursor,
		opts,
		rows: (query) =>
			db
				.select({
					id: projectAddons.id,
					addon_id: projectAddons.addon_id,
					chart_repo: projectAddons.chart_repo,
					chart_path: projectAddons.chart_path,
					version: projectAddons.version,
					namespace: projectAddons.namespace,
					status: projectAddons.status,
					health: projectAddons.health,
					sync_status: projectAddons.sync_status,
					scan_status: projectAddons.scan_status,
					scanned_at: projectAddons.scanned_at,
					cursor_key: cursorKey(projectAddons.created_at),
				})
				.from(projectAddons)
				.innerJoin(projects, eq(projectAddons.project_id, projects.id))
				.where(and(query.where, eq(projects.org_id, scope.orgId)))
				.orderBy(...query.orderBy)
				.limit(query.limit),
		positionOf: (row) => ({ createdAt: row.cursor_key, id: row.id }),
	});

	return {
		environment: scope.environmentName,
		charts: items.map(({ id: _id, cursor_key: _cursor, ...r }) => ({
			id: r.addon_id,
			repo_url: r.chart_repo ?? "",
			chart_path: r.chart_path ?? "",
			ref: r.version ?? "HEAD",
			namespace: r.namespace ?? "default",
			status: r.status,
			health: r.health,
			sync: r.sync_status,
			scan_status: r.scan_status,
			scanned_at: r.scanned_at?.toISOString() ?? null,
		})),
		page,
	};
}

/** An environment's BYO Terraform/OpenTofu source, status only, in wire shape; null when none. */
export async function readCliIacSource(scope: CliEnvironmentScope) {
	const [row] = await getServiceDb()
		.select({
			id: projectIacSources.id,
			name: projectIacSources.name,
			repo_url: projectIacSources.repo_url,
			ref: projectIacSources.ref,
			path: projectIacSources.path,
			commit_sha: projectIacSources.commit_sha,
			deployed_commit_sha: projectIacSources.deployed_commit_sha,
			enabled: projectIacSources.enabled,
			scan_status: projectIacSources.scan_status,
			scanned_at: projectIacSources.scanned_at,
			status: projectIacSources.status,
			status_message: projectIacSources.status_message,
		})
		.from(projectIacSources)
		.innerJoin(projects, eq(projectIacSources.project_id, projects.id))
		.where(
			and(
				eq(projectIacSources.project_id, scope.projectId),
				eq(projectIacSources.environment_id, scope.environmentId),
				eq(projects.org_id, scope.orgId),
			),
		)
		.limit(1);

	if (!row) return null;
	return {
		id: row.id,
		environment: scope.environmentName,
		name: row.name,
		repo_url: row.repo_url,
		ref: row.ref,
		path: row.path,
		commit_sha: row.commit_sha,
		deployed_commit_sha: row.deployed_commit_sha,
		enabled: row.enabled,
		scan_status: row.scan_status,
		scanned_at: row.scanned_at?.toISOString() ?? null,
		status: row.status,
		status_message: row.status_message,
	};
}
