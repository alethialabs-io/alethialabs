// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The handlers behind the logs domain's declared tools (./contract.ts). Empty: the beta seams change
// (#10663) created it so OBS-LOGS owns lib/ai/mcp/domains/logs/** alone. lib/ai/mcp/handlers.ts adds
// LOGS_TOOL_NAMES to HANDLED_TOOL_NAMES and serves createLogsHandlers() with the operation handlers, so a
// handler added here is served without editing handlers.ts or server.ts.

import type { HandledTool } from "@/lib/ai/mcp/served";
import type { ExternalToolName } from "@/lib/ai/mcp/surface";

/** The logs domain's tools that have a handler here. */
export const LOGS_TOOL_NAMES = [] as const satisfies readonly ExternalToolName[];

/** The handlers of {@link LOGS_TOOL_NAMES}. */
export function createLogsHandlers(): Record<(typeof LOGS_TOOL_NAMES)[number], HandledTool> {
	return {};
}
