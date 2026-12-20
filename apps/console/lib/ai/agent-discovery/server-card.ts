// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The MCP Server Card (SEP-2127, the Server Card extension, schema v1): a static document that tells
// a client, before it connects, which server this is and where to connect. It is served at
// `<mcp url>/server-card`, the location the extension reserves, and at `/.well-known/mcp.json`, where
// clients that follow the earlier proposal (SEP-1649) look.
//
// The identity comes from the registry listing (`server.json`), so the card and the MCP Registry name
// the same server. The remote is THIS deployment's MCP endpoint, not the hosted one the listing
// names, so a self-hosted control plane advertises itself. By the extension's design the card
// carries no tools, resources or capabilities: those are listed at run time, per token.

import { REGISTRY_LISTING } from "./registry-listing";

/** The Server Card JSON Schema the document declares (the extension's v1 family). */
export const SERVER_CARD_SCHEMA = "https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json";

/** The media type the extension defines for a Server Card. */
export const SERVER_CARD_MEDIA_TYPE = "application/mcp-server-card+json";

/** A Server Card, limited to the fields this server fills. */
interface ServerCard {
	$schema: string;
	name: string;
	version: string;
	description: string;
	title: string;
	websiteUrl: string;
	repository: { url: string; source: string; subfolder?: string };
	remotes: { type: "streamable-http"; url: string }[];
}

/** Builds the card for a deployment whose MCP endpoint is `mcpUrl`. */
export function buildServerCard(mcpUrl: string): ServerCard {
	const { name, version, description, title, websiteUrl, repository } = REGISTRY_LISTING;
	return {
		$schema: SERVER_CARD_SCHEMA,
		name,
		version,
		description,
		title,
		websiteUrl,
		repository,
		remotes: [{ type: "streamable-http", url: mcpUrl }],
	};
}
