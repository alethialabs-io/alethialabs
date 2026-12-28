// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Which catalog connectors are OFFERED for a new connection — the server's one answer.
//
// The build-time answer is `listed` in packages/core/categories/catalog.json, generated into
// `UNLISTED_CONNECTORS`. An unlisted connector keeps its code, its seed row and its Go
// implementation; it is only not offered. Three things still show it, and the first two let an
// organization connect it:
//
//   1. a test organization (staff-flagged, lib/test-org/is-test-org.ts), so staff can still test it;
//   2. the operator setting `ALETHIA_ENABLE_HIDDEN_CONNECTORS`, a comma-separated list of unlisted
//      slugs, for an installation that wants one back — the same shape as
//      `ALETHIA_ENABLE_HIDDEN_CLOUDS` (lib/cloud-providers/availability.ts), and like it, it can only
//      add connectors;
//   3. an organization that ALREADY has it connected: the board keeps its card so the connection can
//      be managed and removed, a credential can be re-saved, and designs that reference it keep
//      working.
//
// A `coming_soon` row is never offered: it is a stub with nothing behind it. It, too, stays visible
// to an organization that already has it.
//
// THIS IS NOT A CLOUD'S AVAILABILITY. `availability: "hidden"` in packages/core/catalog/catalog.json
// takes a cloud out of the deployment altogether — no plan, no deploy, no new account
// (lib/cloud-providers/availability.ts). An unlisted cloud (Alibaba while it is parked) is still
// available: an organization that has an account keeps planning and deploying on it. The board
// applies both: a cloud card needs the cloud offered by the deployment AND the connector offered to
// the organization, unless the organization already has an account on it.
//
// Server-only: a client component is handed what the server listed, and never decides for itself.

import "server-only";
import { UNLISTED_CONNECTORS } from "./registry.generated";

/** The operator setting that offers unlisted connectors again: comma-separated catalog slugs. */
export const HIDDEN_CONNECTORS_ENV = "ALETHIA_ENABLE_HIDDEN_CONNECTORS";

/** Thrown when the operator setting names something that is not an unlisted connector. */
export class HiddenConnectorsConfigError extends Error {
	/** The items of the setting that are not unlisted connector slugs. */
	readonly unknown: readonly string[];

	/** Builds the error from the items that are not unlisted connector slugs. */
	constructor(unknown: readonly string[]) {
		super(
			`${HIDDEN_CONNECTORS_ENV} names ${unknown.join(", ")}, which is not a hidden connector. Use: ${Object.keys(UNLISTED_CONNECTORS).join(", ")}.`,
		);
		this.name = "HiddenConnectorsConfigError";
		this.unknown = unknown;
	}
}

/** The one refusal for a new connection to a connector that is not offered to the organization. */
export class ConnectorNotOfferedError extends Error {
	/** The slug that was refused. */
	readonly slug: string;

	/** Builds the refusal for one connector, named for the person reading it. */
	constructor(slug: string, name: string) {
		super(`${name} is not offered in this release, so a new connection cannot be added.`);
		this.name = "ConnectorNotOfferedError";
		this.slug = slug;
	}
}

/**
 * The unlisted connectors the operator setting names, in the order written, without repeats. Blank
 * items are skipped. Throws `HiddenConnectorsConfigError` when an item is not an unlisted slug.
 */
export function enabledHiddenConnectors(): readonly string[] {
	const enabled: string[] = [];
	const unknown: string[] = [];
	for (const item of (process.env[HIDDEN_CONNECTORS_ENV] ?? "").split(",")) {
		const slug = item.trim();
		if (slug === "") continue;
		if (!Object.hasOwn(UNLISTED_CONNECTORS, slug)) {
			if (!unknown.includes(slug)) unknown.push(slug);
		} else if (!enabled.includes(slug)) {
			enabled.push(slug);
		}
	}
	if (unknown.length > 0) throw new HiddenConnectorsConfigError(unknown);
	return enabled;
}

/**
 * True when the catalog lists the connector, or the operator setting offers it again. Says nothing
 * about `coming_soon` or about an organization's existing connection — see {@link connectorOffered}.
 */
export function isConnectorListed(slug: string): boolean {
	return !Object.hasOwn(UNLISTED_CONNECTORS, slug) || enabledHiddenConnectors().includes(slug);
}

/** What {@link connectorOffered} decides from. */
export interface ConnectorOfferInput {
	/** The catalog slug. */
	slug: string;
	/** The catalog status: a `coming_soon` stub is never offered. */
	status: "active" | "coming_soon";
	/** Whether the organization is a test organization. */
	testOrganization: boolean;
}

/**
 * Whether a NEW connection to this connector is offered to the organization: an active connector
 * the catalog lists (or the operator re-enabled), or any active connector for a test organization.
 * An existing connection is the caller's separate question — it keeps the card either way.
 */
export function connectorOffered(input: ConnectorOfferInput): boolean {
	if (input.status !== "active") return false;
	return input.testOrganization || isConnectorListed(input.slug);
}

/**
 * Whether the organization's answer to "is this a test organization" can change what is offered:
 * true only when some active connector is unlisted and not already connected. Lets a reader skip
 * the test-organization lookup when nothing depends on it.
 */
export function offerDependsOnTestOrganization(
	rows: readonly { slug: string; status: "active" | "coming_soon" }[],
	alreadyConnected: (slug: string) => boolean,
): boolean {
	return rows.some((r) => r.status === "active" && !isConnectorListed(r.slug) && !alreadyConnected(r.slug));
}

/**
 * Refuses a new connection with `ConnectorNotOfferedError` unless it is offered to the organization
 * or the organization already has one (re-saving it is managing it, not adding it). The two
 * organization facts are passed in as lazy reads so a listed connector costs no query.
 */
export async function assertConnectorOffered(input: {
	slug: string;
	name: string;
	status: "active" | "coming_soon";
	alreadyConnected: () => Promise<boolean>;
	testOrganization: () => Promise<boolean>;
}): Promise<void> {
	if (input.status === "active" && isConnectorListed(input.slug)) return;
	if (await input.alreadyConnected()) return;
	if (connectorOffered({ slug: input.slug, status: input.status, testOrganization: await input.testOrganization() })) {
		return;
	}
	throw new ConnectorNotOfferedError(input.slug, input.name);
}

/**
 * Test helper: runs `fn` with the operator setting naming exactly `slugs`, then puts the previous
 * value back, also when `fn` throws. It changes `process.env`, which a process shares: do not run
 * two of these concurrently.
 */
export async function withHiddenConnectors<T>(slugs: readonly string[], fn: () => T | Promise<T>): Promise<T> {
	const previous = process.env[HIDDEN_CONNECTORS_ENV];
	process.env[HIDDEN_CONNECTORS_ENV] = slugs.join(",");
	try {
		return await fn();
	} finally {
		if (previous === undefined) delete process.env[HIDDEN_CONNECTORS_ENV];
		else process.env[HIDDEN_CONNECTORS_ENV] = previous;
	}
}
