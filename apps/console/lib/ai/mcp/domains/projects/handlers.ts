// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The handlers behind the projects domain's declared tools (./contract.ts). Empty: the beta seams change
// (#10663) created it so SHIP-RULE owns lib/ai/mcp/domains/projects/** alone. lib/ai/mcp/handlers.ts adds
// PROJECTS_TOOL_NAMES to HANDLED_TOOL_NAMES and serves createProjectsHandlers() with the operation handlers, so a
// handler added here is served without editing handlers.ts or server.ts.

import type { HandledTool } from "@/lib/ai/mcp/served";
import type { ExternalToolName } from "@/lib/ai/mcp/surface";

/** The projects domain's tools that have a handler here. */
export const PROJECTS_TOOL_NAMES = [] as const satisfies readonly ExternalToolName[];

/** The handlers of {@link PROJECTS_TOOL_NAMES}. */
export function createProjectsHandlers(): Record<(typeof PROJECTS_TOOL_NAMES)[number], HandledTool> {
	return {};
}
