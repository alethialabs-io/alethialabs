// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The projects domain's MCP contract: the tools it declares and the `list_resources` / `get_resource`
// kinds it adds. Empty: the beta seams change (#10663) created it so SHIP-RULE owns
// lib/ai/mcp/domains/projects/** alone and never edits surface.ts. surface.ts spreads PROJECTS_TOOLS into
// EXTERNAL_TOOLS after the core tools; lib/ai/mcp/domains/kinds.ts appends the kinds to the composed
// lists. A kind added here needs its shape in the matching schemas table in the same change.
//
// This module may import zod, the shared pieces (lib/ai/mcp/domains/core/schemas.ts) and pure
// contract modules only. It must not import surface.ts or lib/ai/mcp/domains/kinds.ts other than as a
// type: both import it.

import type { z } from "zod";
import type { ExternalToolContract } from "@/lib/ai/mcp/surface";

/** The tools the projects domain declares, listed after the core tools. */
export const PROJECTS_TOOLS = {} satisfies Record<string, ExternalToolContract>;

/** The `list_resources` kinds the projects domain adds. */
export const PROJECTS_LIST_KINDS = [] as const;

/** The item shape of each of {@link PROJECTS_LIST_KINDS}. */
export const PROJECTS_LIST_ITEM_SCHEMAS = {} satisfies Record<(typeof PROJECTS_LIST_KINDS)[number], z.ZodObject>;

/** The `get_resource` kinds the projects domain adds. */
export const PROJECTS_GET_KINDS = [] as const;

/** The resource shape of each of {@link PROJECTS_GET_KINDS}. */
export const PROJECTS_RESOURCE_SCHEMAS = {} satisfies Record<(typeof PROJECTS_GET_KINDS)[number], z.ZodObject>;
