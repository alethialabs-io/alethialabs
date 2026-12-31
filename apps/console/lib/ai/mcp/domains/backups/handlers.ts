// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The handlers behind the backups domain's declared tools (./contract.ts). Empty: the beta seams change
// (#10663) created it so BAK-PARITY owns lib/ai/mcp/domains/backups/** alone. lib/ai/mcp/handlers.ts adds
// BACKUPS_TOOL_NAMES to HANDLED_TOOL_NAMES and serves createBackupsHandlers() with the operation handlers, so a
// handler added here is served without editing handlers.ts or server.ts.

import type { HandledTool } from "@/lib/ai/mcp/served";
import type { ExternalToolName } from "@/lib/ai/mcp/surface";

/** The backups domain's tools that have a handler here. */
export const BACKUPS_TOOL_NAMES = [] as const satisfies readonly ExternalToolName[];

/** The handlers of {@link BACKUPS_TOOL_NAMES}. */
export function createBackupsHandlers(): Record<(typeof BACKUPS_TOOL_NAMES)[number], HandledTool> {
	return {};
}
