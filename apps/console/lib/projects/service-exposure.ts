// SPDX-FileCopyrightText: 2027 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// A service's exposure — `public` and `hostname` on project_services (#10685) — carried across a
// design save.
//
// WHY THIS EXISTS. A design save deletes every component row of the environment and inserts the
// design again (clearComponents → writeComponents). The design a save carries is read back through
// getProjectAsFormData, which now carries `public` and `hostname` (designServiceExposure) — but a
// design written by a surface that does not know the keys (an older CLI, a hand-written file) leaves
// them out. Without a carry, such a save would reset every backfilled `public = true` to the column
// default and the service would lose its hostname on its next deploy.
//
// THE RULE. A key the input sets wins. A key the input leaves out keeps the value the row of the SAME
// NAME held before the save. A name with no earlier row is a new service: private, no hostname.
// A hostname is carried only while the result is public, because the table refuses a hostname on a
// private service (project_services_hostname_public_only).
//
// THE GAP, stated so nobody widens this on a false premise: the design has no identity for a service
// other than its name. A service renamed in one save is a new name here, so it becomes private and,
// once the renderer reads `public`, loses its hostname on the next deploy — which also changes, since
// the default hostname is the name. Stable service ids (#10694, no delete-and-reinsert) replace this
// whole mechanism; until then a rename means switching `public` back on.

import { and, eq, sql } from "drizzle-orm";
import type { Tx } from "@/lib/db";
import { projectDns, projects, projectServices } from "@/lib/db/schema";
import { envScope } from "@/lib/queries/project-components-read";
import {
	normalizeServiceDomain,
	PUBLIC_HOSTNAME_CLAIMED_REASON,
	type ServiceExposureDesignSubject,
	servicePublicLabel,
} from "@/lib/validations/service-exposure";

/** The exposure columns of a project_services row, as the delete before a save returns them. */
export interface ServiceExposure {
	name: string;
	public: boolean;
	hostname: string | null;
}

/** The exposure keys a service being written may carry; absent means "the input did not say". */
export interface ServiceExposureInput {
	name: string;
	public?: boolean | null;
	hostname?: string | null;
}

/** Indexes the rows a save deleted by service name (unique per environment). */
export function exposureByName(rows: readonly ServiceExposure[]): ReadonlyMap<string, ServiceExposure> {
	return new Map(rows.map((r) => [r.name, r]));
}

/**
 * The `public` and `hostname` to insert for one service: the input's own value where it sets one,
 * otherwise the value its earlier row of the same name held, otherwise private with no hostname.
 */
export function carriedServiceExposure(
	service: ServiceExposureInput,
	prior: ReadonlyMap<string, ServiceExposure> | undefined,
): { public: boolean; hostname: string | null } {
	const before = prior?.get(service.name);
	const isPublic = service.public ?? before?.public ?? false;
	const hostname = service.hostname !== undefined ? service.hostname : (before?.hostname ?? null);
	return { public: isPublic, hostname: isPublic ? hostname : null };
}

/** A service's exposure as the design carries it: `public` always, `hostname` only when set. */
export interface DesignServiceExposure {
	public: boolean;
	hostname?: string;
}

/**
 * The design read's exposure for one stored service. `public` is always stated, so what a person or
 * an agent reads is what the service is; `hostname` only when the row holds one, because the contract
 * takes a DNS label there and a NULL column means "the service's name".
 */
export function designServiceExposure(row: { public: boolean; hostname: string | null }): DesignServiceExposure {
	return row.hostname !== null ? { public: row.public, hostname: row.hostname } : { public: row.public };
}

/** A service row with its two exposure columns replaced by {@link designServiceExposure}. */
export function withDesignServiceExposure<T extends { public: boolean; hostname: string | null }>(
	row: T,
): Omit<T, "public" | "hostname"> & DesignServiceExposure {
	const { public: isPublic, hostname, ...rest } = row;
	return { ...rest, ...designServiceExposure({ public: isPublic, hostname }) };
}

/**
 * The exposure keys a service puts on the config snapshot. A snapshot without `public` means the
 * legacy rule — public exactly when the environment has a domain — so `public` is written only where
 * the stored value differs from that rule, and `hostname` only when set. An environment nobody changed
 * therefore freezes the same snapshot bytes as before the columns existed, and only a snapshot that
 * says something new needs a runner with the `service-exposure` capability
 * (lib/runners/snapshot-capabilities.ts). The legacy rule reads the raw domain, as the renderer does
 * (manifests Options.Domain is project_dns.domain_name, DNS switch or not).
 */
export function snapshotServiceExposure(
	row: { public: boolean; hostname: string | null },
	domainName: string | null | undefined,
): { public?: boolean; hostname?: string } {
	const legacyPublic = (domainName ?? "") !== "";
	return {
		...(row.public !== legacyPublic ? { public: row.public } : {}),
		...(row.hostname !== null ? { hostname: row.hostname } : {}),
	};
}

/**
 * Deletes one environment's services — the services half of a save's delete-then-insert — and
 * returns what they were exposed as, by name, for writeComponents to carry forward.
 */
export async function clearServicesKeepingExposure(
	tx: Tx,
	projectId: string,
	environmentId: string,
): Promise<ReadonlyMap<string, ServiceExposure>> {
	const rows = await tx
		.delete(projectServices)
		.where(envScope(projectServices, projectId, environmentId))
		.returning({ name: projectServices.name, public: projectServices.public, hostname: projectServices.hostname });
	return exposureByName(rows);
}

/** A design refused because a public address it asks for is served by another environment of the org. */
export class ServiceHostnameClaimedError extends Error {
	/** Builds the refusal naming the address (which the caller asked for) and the sentence that says why. */
	constructor(
		readonly address: string,
		readonly serviceName: string,
	) {
		super(`Service "${serviceName}" (${address}): ${PUBLIC_HOSTNAME_CLAIMED_REASON}`);
		this.name = "ServiceHostnameClaimedError";
	}
}

/**
 * Throws {@link ServiceHostnameClaimedError} when a public service of `design` would answer on an
 * address `<label>.<domain>` that a public service of ANOTHER environment of the same organization
 * already answers on. Run before the save's delete, so the environment's own stored claims are still
 * there to read.
 *
 * SCOPE. Only the organization that owns `projectId` is read — filtered explicitly on org_id, under
 * the caller's row-level security as well — and the refusal names only the caller's own address, never
 * the other environment or project. Across organizations nothing is checked: the records live in the
 * customer's own zone and a certificate needs DNS-01 control of it.
 *
 * GRANDFATHERED. An address this environment already served before the save is not refused, even when
 * another environment serves it too: two environments of one project sharing a domain were backfilled
 * public (migration 0242), and refusing their next save would lock them out of every unrelated edit.
 * Only a claim this save ADDS is refused.
 */
export async function assertServiceHostnamesUnclaimed(
	tx: Tx,
	design: ServiceExposureDesignSubject,
	target: { projectId: string; environmentId: string | null },
): Promise<void> {
	const domain = normalizeServiceDomain(design.dns?.domain_name);
	if (!domain) return;
	const wanted = new Map<string, string>();
	for (const service of design.services ?? []) {
		if (service.public !== true) continue;
		const label = servicePublicLabel(service);
		if (label && !wanted.has(`${label}.${domain}`)) wanted.set(`${label}.${domain}`, service.name);
	}
	if (wanted.size === 0) return;

	const [project] = await tx
		.select({ orgId: projects.org_id })
		.from(projects)
		.where(eq(projects.id, target.projectId))
		.limit(1);
	if (!project?.orgId) return;

	const rows = await tx
		.select({
			environmentId: projectServices.environment_id,
			name: projectServices.name,
			hostname: projectServices.hostname,
		})
		.from(projectServices)
		.innerJoin(
			projectDns,
			and(
				eq(projectDns.project_id, projectServices.project_id),
				eq(projectDns.environment_id, projectServices.environment_id),
			),
		)
		.where(
			and(
				eq(projectServices.org_id, project.orgId),
				eq(projectDns.org_id, project.orgId),
				eq(projectServices.public, true),
				sql`lower(rtrim(btrim(${projectDns.domain_name}), '.')) = ${domain}`,
			),
		);

	const heldHere = new Set<string>();
	const heldElsewhere = new Set<string>();
	for (const row of rows) {
		const label = servicePublicLabel(row);
		if (!label) continue;
		const address = `${label}.${domain}`;
		if (target.environmentId !== null && row.environmentId === target.environmentId) heldHere.add(address);
		else heldElsewhere.add(address);
	}
	for (const [address, serviceName] of wanted) {
		if (heldElsewhere.has(address) && !heldHere.has(address)) {
			throw new ServiceHostnameClaimedError(address, serviceName);
		}
	}
}
