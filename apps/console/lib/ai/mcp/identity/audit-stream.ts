// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The `access` MCP tools for audit-log streaming: destinations (never their secret), pause and
// resume, a test delivery, the delivery state, gaps and the egress addresses.
//
// Empty on purpose (EDN-P0, #8649): `lib/ai/mcp/surface.ts` spreads AUDIT_STREAM_TOOLS into the
// declared surface and `lib/ai/mcp/identity/index.ts` dispatches createAuditStreamHandlers below,
// so EDN-P-audit-stream (#8660) adds its tools here and edits no shared file. Every tool follows
// the scope rule in ./contract.ts:
//
//   - a read is declared with `kind: "read"`, `scope: ACCESS_READ_SCOPE`, `annotations:
//     ACCESS_READ`, and served with `served` over the same server-side reads the console's
//     `audit-stream` page uses;
//   - a write is declared with `kind: "write"`, `scope: ACCESS_CHANGE_SCOPE`, `annotations:
//     ACCESS_CHANGE_REQUEST`, an `inputSchema` from `accessChangeInput` and `outputSchema:
//     accessChangeRequestOutput`, and served with `servedAccessChange` — it records a change
//     request for a person to approve and never calls a server action that changes the setting;
//   - no field of either is named for a secret.
//
// Every tool is in the `ACCESS_GROUP` group. tests/lib/ai/mcp/surface.test.ts holds each one to
// `accessContractViolations`. Import nothing from surface.ts except types: it imports this module.

import type { ExternalToolContract } from "@/lib/ai/mcp/surface";
import type { HandledTool } from "@/lib/ai/mcp/served";
import type { AccessHandlerDeps } from "./served";

/** The declared tools of this feature, in listing order. */
export const AUDIT_STREAM_TOOLS = {} satisfies Record<string, ExternalToolContract>;

/** The name of one of this feature's tools. */
export type AuditStreamToolName = keyof typeof AUDIT_STREAM_TOOLS;

/** The handler of each of this feature's tools, over `deps`. */
export function createAuditStreamHandlers(deps: AccessHandlerDeps): Record<AuditStreamToolName, HandledTool> {
	// The writes are served over `deps` (servedAccessChange); there are none yet.
	void deps;
	return {};
}
