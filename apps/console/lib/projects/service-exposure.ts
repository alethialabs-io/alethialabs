// SPDX-FileCopyrightText: 2027 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// A service's exposure — `public` and `hostname` on project_services (#10685) — carried across a
// design save.
//
// WHY THIS EXISTS. A design save deletes every component row of the environment and inserts the
// design again (clearComponents → writeComponents). The design a save carries is read back through
// getProjectAsFormData, and until the hostnames feature offers `public` and `hostname` the contract
// gate refuses both, so the design never holds them. Without a carry, the first save after
// migration 0242 would reset every backfilled `public = true` to the column default and the service
// would lose its hostname on its next deploy.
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

import type { Tx } from "@/lib/db";
import { projectServices } from "@/lib/db/schema";
import { envScope } from "@/lib/queries/project-components-read";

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

/**
 * A service row without its exposure columns, for the design read. Until the hostnames feature offers
 * `public` and `hostname`, the contract gate refuses any value for them — `false` and `null` included —
 * so a design read that returned them would make every service unsavable. The save carries them
 * instead ({@link carriedServiceExposure}).
 */
export function withoutServiceExposure<T extends { public?: boolean; hostname?: string | null }>(
	row: T,
): Omit<T, "public" | "hostname"> {
	const { public: _public, hostname: _hostname, ...rest } = row;
	return rest;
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
