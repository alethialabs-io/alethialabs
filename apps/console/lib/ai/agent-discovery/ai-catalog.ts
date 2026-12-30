// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The AI Catalog served at `/.well-known/ai-catalog.json`: AI Catalog v0.9, the release candidate for
// v1.0 (https://github.com/Agent-Card/ai-catalog, `specification/ai-catalog.md`, "Well-Known URI").
// Directories such as PulseMCP index a site from this file.
//
// It lists one entry, this deployment's MCP server, and carries the Server Card INLINE (`data`), built
// by `buildServerCard` from the same registry listing. So the catalog, `/.well-known/mcp.json` and
// `server.json` cannot disagree: there is one builder and one source.

import { REGISTRY_LISTING } from "./registry-listing";
import { buildServerCard, SERVER_CARD_MEDIA_TYPE } from "./server-card";

/** The AI Catalog version this document follows (the v0.9 release candidate). */
export const AI_CATALOG_SPEC_VERSION = "0.9";

/** The media type the AI Catalog specification defines for a catalog document. */
export const AI_CATALOG_MEDIA_TYPE = "application/ai-catalog+json";

/** One catalog entry, limited to the members this server fills. */
interface AiCatalogEntry {
	identifier: string;
	displayName: string;
	description: string;
	version: string;
	type: typeof SERVER_CARD_MEDIA_TYPE;
	data: ReturnType<typeof buildServerCard>;
}

/** An AI Catalog document, limited to the members this server fills. */
interface AiCatalog {
	specVersion: typeof AI_CATALOG_SPEC_VERSION;
	entries: AiCatalogEntry[];
}

/**
 * The entry's `urn:air:{publisher}:{name}:{kind}` identifier. The publisher is the deployment's own
 * host, as the specification asks ("its own domain in the {publisher} segment"): Alethia Cloud
 * publishes `urn:air:alethialabs.io:alethia:mcp`, and a self-hosted control plane names its own
 * domain rather than claiming ours.
 */
export function aiCatalogIdentifier(mcpUrl: string): string {
	return `urn:air:${new URL(mcpUrl).hostname}:alethia:mcp`;
}

/** Builds the catalog for a deployment whose MCP endpoint is `mcpUrl`. */
export function buildAiCatalog(mcpUrl: string): AiCatalog {
	const card = buildServerCard(mcpUrl);
	return {
		specVersion: AI_CATALOG_SPEC_VERSION,
		entries: [
			{
				identifier: aiCatalogIdentifier(mcpUrl),
				displayName: REGISTRY_LISTING.title,
				description: REGISTRY_LISTING.description,
				version: REGISTRY_LISTING.version,
				type: SERVER_CARD_MEDIA_TYPE,
				data: card,
			},
		],
	};
}
