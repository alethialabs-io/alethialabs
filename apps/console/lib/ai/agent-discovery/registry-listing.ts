// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The hosted MCP server's listing in the official MCP Registry: the repository's root `server.json`,
// which `.github/workflows/publish-mcp-registry.yml` publishes. It is read here, not retyped, so the
// server card the console serves (`server-card.ts`) names the server the way the registry does.

import { z } from "zod";
import serverJson from "../../../../../server.json";

/**
 * The registry schema's limit on `title` and `description`. A description over it failed the
 * publish workflow's validate step on 2026-12-10, which left the registry on v0.1.0.
 */
export const REGISTRY_TEXT_MAX = 100;

/** The fields of `server.json` the console reads. Parsed, so a malformed file fails at load. */
const RegistryListingSchema = z.object({
	name: z.string().regex(/^[a-zA-Z0-9.-]+\/[a-zA-Z0-9._-]+$/),
	title: z.string().min(1).max(REGISTRY_TEXT_MAX),
	description: z.string().min(1).max(REGISTRY_TEXT_MAX),
	version: z.string().min(1),
	websiteUrl: z.string().url(),
	repository: z.object({
		url: z.string().url(),
		source: z.string(),
		subfolder: z.string().optional(),
	}),
	remotes: z.array(z.object({ type: z.literal("streamable-http"), url: z.string().url() })).min(1),
});

/** The registry listing, as `server.json` declares it. */
type RegistryListing = z.infer<typeof RegistryListingSchema>;

/** The parsed `server.json`. */
export const REGISTRY_LISTING: RegistryListing = RegistryListingSchema.parse(serverJson);
