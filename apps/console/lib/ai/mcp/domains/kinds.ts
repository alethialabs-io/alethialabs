// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The `list_resources` and `get_resource` kinds, composed from every domain (beta seams, #10663): the
// core domain's first, in the order they were declared before the split, then each domain's in the
// fixed order below. `list_resources` and `get_resource` (lib/ai/mcp/domains/core/tools.ts) read their
// kind enums and result unions from here, so a domain adds a kind in its own contract.ts and nothing
// else. Every domain is already listed; a new domain is the one reason to edit this file.
//
// It imports nothing at runtime but the domains' pure contract modules. It must not import surface.ts
// or any domain's tools: core/tools.ts imports it.

import type { z } from "zod";
import { CORE_GET_KINDS, CORE_LIST_ITEM_SCHEMAS, CORE_LIST_KINDS, CORE_RESOURCE_SCHEMAS } from "@/lib/ai/mcp/domains/core/kinds";
import { HANDOFF_GET_KINDS, HANDOFF_LIST_ITEM_SCHEMAS, HANDOFF_LIST_KINDS, HANDOFF_RESOURCE_SCHEMAS } from "@/lib/ai/mcp/domains/handoff/contract";
import { PROJECTS_GET_KINDS, PROJECTS_LIST_ITEM_SCHEMAS, PROJECTS_LIST_KINDS, PROJECTS_RESOURCE_SCHEMAS } from "@/lib/ai/mcp/domains/projects/contract";
import { ENVIRONMENTS_GET_KINDS, ENVIRONMENTS_LIST_ITEM_SCHEMAS, ENVIRONMENTS_LIST_KINDS, ENVIRONMENTS_RESOURCE_SCHEMAS } from "@/lib/ai/mcp/domains/environments/contract";
import { DEPLOYMENTS_GET_KINDS, DEPLOYMENTS_LIST_ITEM_SCHEMAS, DEPLOYMENTS_LIST_KINDS, DEPLOYMENTS_RESOURCE_SCHEMAS } from "@/lib/ai/mcp/domains/deployments/contract";
import { LOGS_GET_KINDS, LOGS_LIST_ITEM_SCHEMAS, LOGS_LIST_KINDS, LOGS_RESOURCE_SCHEMAS } from "@/lib/ai/mcp/domains/logs/contract";
import { METRICS_GET_KINDS, METRICS_LIST_ITEM_SCHEMAS, METRICS_LIST_KINDS, METRICS_RESOURCE_SCHEMAS } from "@/lib/ai/mcp/domains/metrics/contract";
import { ACTIVITY_GET_KINDS, ACTIVITY_LIST_ITEM_SCHEMAS, ACTIVITY_LIST_KINDS, ACTIVITY_RESOURCE_SCHEMAS } from "@/lib/ai/mcp/domains/activity/contract";
import { UPGRADES_GET_KINDS, UPGRADES_LIST_ITEM_SCHEMAS, UPGRADES_LIST_KINDS, UPGRADES_RESOURCE_SCHEMAS } from "@/lib/ai/mcp/domains/upgrades/contract";
import { BACKUPS_GET_KINDS, BACKUPS_LIST_ITEM_SCHEMAS, BACKUPS_LIST_KINDS, BACKUPS_RESOURCE_SCHEMAS } from "@/lib/ai/mcp/domains/backups/contract";
import { DRIFT_GET_KINDS, DRIFT_LIST_ITEM_SCHEMAS, DRIFT_LIST_KINDS, DRIFT_RESOURCE_SCHEMAS } from "@/lib/ai/mcp/domains/drift/contract";

/** The kinds `list_resources` lists, in the order its enum and its result union name them. */
export const LIST_KINDS = [
	...CORE_LIST_KINDS,
	...HANDOFF_LIST_KINDS,
	...PROJECTS_LIST_KINDS,
	...ENVIRONMENTS_LIST_KINDS,
	...DEPLOYMENTS_LIST_KINDS,
	...LOGS_LIST_KINDS,
	...METRICS_LIST_KINDS,
	...ACTIVITY_LIST_KINDS,
	...UPGRADES_LIST_KINDS,
	...BACKUPS_LIST_KINDS,
	...DRIFT_LIST_KINDS,
] as const;

/**
 * The item shape for each `list_resources` kind. Strict objects with distinct key sets, so an item
 * matches exactly one member of the union the tool advertises.
 */
export const LIST_ITEM_SCHEMAS = {
	...CORE_LIST_ITEM_SCHEMAS,
	...HANDOFF_LIST_ITEM_SCHEMAS,
	...PROJECTS_LIST_ITEM_SCHEMAS,
	...ENVIRONMENTS_LIST_ITEM_SCHEMAS,
	...DEPLOYMENTS_LIST_ITEM_SCHEMAS,
	...LOGS_LIST_ITEM_SCHEMAS,
	...METRICS_LIST_ITEM_SCHEMAS,
	...ACTIVITY_LIST_ITEM_SCHEMAS,
	...UPGRADES_LIST_ITEM_SCHEMAS,
	...BACKUPS_LIST_ITEM_SCHEMAS,
	...DRIFT_LIST_ITEM_SCHEMAS,
} satisfies Record<(typeof LIST_KINDS)[number], z.ZodObject>;

/** The kinds `get_resource` reads, in the order its enum and its result union name them. */
export const GET_KINDS = [
	...CORE_GET_KINDS,
	...HANDOFF_GET_KINDS,
	...PROJECTS_GET_KINDS,
	...ENVIRONMENTS_GET_KINDS,
	...DEPLOYMENTS_GET_KINDS,
	...LOGS_GET_KINDS,
	...METRICS_GET_KINDS,
	...ACTIVITY_GET_KINDS,
	...UPGRADES_GET_KINDS,
	...BACKUPS_GET_KINDS,
	...DRIFT_GET_KINDS,
] as const;

/** The resource shape for each `get_resource` kind. Strict objects with distinct key sets. */
export const RESOURCE_SCHEMAS = {
	...CORE_RESOURCE_SCHEMAS,
	...HANDOFF_RESOURCE_SCHEMAS,
	...PROJECTS_RESOURCE_SCHEMAS,
	...ENVIRONMENTS_RESOURCE_SCHEMAS,
	...DEPLOYMENTS_RESOURCE_SCHEMAS,
	...LOGS_RESOURCE_SCHEMAS,
	...METRICS_RESOURCE_SCHEMAS,
	...ACTIVITY_RESOURCE_SCHEMAS,
	...UPGRADES_RESOURCE_SCHEMAS,
	...BACKUPS_RESOURCE_SCHEMAS,
	...DRIFT_RESOURCE_SCHEMAS,
} satisfies Record<(typeof GET_KINDS)[number], z.ZodObject>;
