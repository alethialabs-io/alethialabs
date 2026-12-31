// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The activity domain's MCP contract: the tools it declares and the `list_resources` / `get_resource`
// kinds it adds. Empty: the beta seams change (#10663) created it so TEAM-VIEWS owns
// lib/ai/mcp/domains/activity/** alone and never edits surface.ts. surface.ts spreads ACTIVITY_TOOLS into
// EXTERNAL_TOOLS after the core tools; lib/ai/mcp/domains/kinds.ts appends the kinds to the composed
// lists. A kind added here needs its shape in the matching schemas table in the same change.
//
// This module may import zod, the shared pieces (lib/ai/mcp/domains/core/schemas.ts) and pure
// contract modules only. It must not import surface.ts or lib/ai/mcp/domains/kinds.ts other than as a
// type: both import it.

import type { z } from "zod";
import type { ExternalToolContract } from "@/lib/ai/mcp/surface";

/** The tools the activity domain declares, listed after the core tools. */
export const ACTIVITY_TOOLS = {} satisfies Record<string, ExternalToolContract>;

/** The `list_resources` kinds the activity domain adds. */
export const ACTIVITY_LIST_KINDS = [] as const;

/** The item shape of each of {@link ACTIVITY_LIST_KINDS}. */
export const ACTIVITY_LIST_ITEM_SCHEMAS = {} satisfies Record<(typeof ACTIVITY_LIST_KINDS)[number], z.ZodObject>;

/** The `get_resource` kinds the activity domain adds. */
export const ACTIVITY_GET_KINDS = [] as const;

/** The resource shape of each of {@link ACTIVITY_GET_KINDS}. */
export const ACTIVITY_RESOURCE_SCHEMAS = {} satisfies Record<(typeof ACTIVITY_GET_KINDS)[number], z.ZodObject>;
