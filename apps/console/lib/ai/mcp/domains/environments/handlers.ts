// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The handlers behind the environments domain's declared tools (./contract.ts). Empty: the beta seams change
// (#10663) created it so AGT-STATUS owns lib/ai/mcp/domains/environments/** alone. lib/ai/mcp/handlers.ts adds
// ENVIRONMENTS_TOOL_NAMES to HANDLED_TOOL_NAMES and serves createEnvironmentsHandlers() with the operation handlers, so a
// handler added here is served without editing handlers.ts or server.ts.

import type { HandledTool } from "@/lib/ai/mcp/served";
import type { ExternalToolName } from "@/lib/ai/mcp/surface";

/** The environments domain's tools that have a handler here. */
export const ENVIRONMENTS_TOOL_NAMES = [] as const satisfies readonly ExternalToolName[];

/** The handlers of {@link ENVIRONMENTS_TOOL_NAMES}. */
export function createEnvironmentsHandlers(): Record<(typeof ENVIRONMENTS_TOOL_NAMES)[number], HandledTool> {
	return {};
}
