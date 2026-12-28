// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Pure, client-safe rules about the catalogue: which connectors the page lists, which may take a new
// connection here, and the GitHub App's install route. The connections list itself (its rows, states,
// filters and facets) is `connections.ts`. No React, no DB imports, no server actions.

import type { ConnectorWithConnection } from "@/app/server/actions/connectors";
import { connectorCloudOffered } from "@/lib/connectors/cloud-dependence";

/** Whether the GitHub connector's primary action is the App install (nothing is installed yet). */
export function offersGitHubAppInstall(integration: Pick<ConnectorWithConnection, "slug" | "github_app">): boolean {
	return integration.slug === "github" && integration.github_app?.kind === "not_installed";
}

/**
 * The console route that starts the App install for the org (`GET /api/git/github/install`), returning
 * to `returnTo` — the Connectors page or the create flow; the route keeps only those two shapes.
 */
export function githubAppInstallHref(returnTo: string): string {
	return `/api/git/github/install?return_to=${encodeURIComponent(returnTo)}`;
}

/**
 * Whether a NEW connection may be started for this connector: always, unless it is a cloud this
 * deployment does not offer. `offeredClouds` is the server's answer on the board payload
 * (`ConnectorsBoard.offeredClouds`); nothing on the client keeps a list of its own.
 */
export function acceptsNewConnections(
	integration: Pick<ConnectorWithConnection, "category" | "slug">,
	offeredClouds: readonly string[],
): boolean {
	return integration.category !== "cloud" || offeredClouds.includes(integration.slug);
}

/**
 * The connectors the page knows, out of the catalog the read returned.
 *
 * The read already leaves out a cloud this deployment does not offer (unless the organization has an
 * account on it). One more kind of connector depends on a cloud: one that signs in with the cluster's
 * own cloud identity. With its cloud not offered, no cluster it could run from can be created, so it
 * is left out too. The rule is `connectorCloudOffered` (lib/connectors/cloud-dependence.ts), which the
 * server action that saves a connector credential also asks, so the page cannot offer a connector the
 * server refuses or hide one it accepts.
 */
export function listedConnectors(
	integrations: ConnectorWithConnection[],
	offeredClouds: readonly string[],
): ConnectorWithConnection[] {
	return integrations.filter((i) => connectorCloudOffered(i, integrations, offeredClouds));
}

/** Why the Add connection picker does not offer a connector, or null when it does. */
export type NotPickable = "coming_soon" | "not_offered" | "not_configured";

/**
 * Whether the picker offers `integration`. Only an `active` catalogue entry that takes a new
 * connection here and whose connect flow this instance can run (`platformConfigured`) is listed:
 * the picker never shows a dead entry. A connector that is already connected stays pickable — a
 * cloud takes another account, and the rest open their manage window from the picker.
 */
export function notPickable(
	integration: ConnectorWithConnection,
	offeredClouds: readonly string[],
	platformConfigured: boolean,
): NotPickable | null {
	if (integration.status !== "active") return "coming_soon";
	if (!acceptsNewConnections(integration, offeredClouds)) return "not_offered";
	// GitHub with no App on a self-hosted instance stays: its manage window is where an admin creates one.
	if (integration.github_app) return null;
	if ((integration.category === "cloud" || integration.category === "git") && !platformConfigured) {
		return "not_configured";
	}
	return null;
}
