// SPDX-FileCopyrightText: 2027 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// A service's exposure — `public` and `hostname` on project_services (#10685) — carried across a
// design save.
//
// WHY THIS EXISTS. A design written by a surface that does not carry `public` and `hostname` leaves
// them out. Without a carry, such a save would reset every backfilled `public = true` to the column
// default and the service would lose its hostname on its next deploy.
//
// THE RULE. A key the input sets wins. A key the input leaves out keeps the value the SAME ROW held
// before the save. A service with no earlier row is a new service: private, no hostname. A hostname is
// carried only while the result is public, because the table refuses a hostname on a private service
// (project_services_hostname_public_only).
//
// THE SAME ROW. The save keeps each service's row and id (#10694, lib/projects/write-components.ts), and
// matches a service to its row by name — or, for a service the write explicitly renames
// (`DesignWriteOptions.renames`), by its old name. writeComponents indexes the stored services under
// their names AFTER the renames, so a renamed service keeps its exposure. A name that disappears while
// another appears, with no rename said, is a removal and a new service: private.

/** The exposure columns of a stored project_services row, under its name after the save's renames. */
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

/** Indexes the stored services by name (unique per environment). */
export function exposureByName(rows: readonly ServiceExposure[]): ReadonlyMap<string, ServiceExposure> {
	return new Map(rows.map((r) => [r.name, r]));
}

/**
 * The `public` and `hostname` to insert for one service: the input's own value where it sets one,
 * otherwise the value its own stored row held, otherwise private with no hostname.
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
