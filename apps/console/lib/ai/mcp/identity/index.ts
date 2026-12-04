// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The handlers of the `access` MCP tool group (EDN-P0, #8649): one dispatch over the five feature
// modules, so the server (lib/ai/mcp/server.ts) and the handled-name list (lib/ai/mcp/handlers.ts)
// each name the group once and never a feature. The declarations are spread into `EXTERNAL_TOOLS` by
// lib/ai/mcp/surface.ts; the rule every one of them follows is in ./contract.ts.

import "server-only";
import type { HandledTool } from "@/lib/ai/mcp/served";
import { McpToolRefusal } from "@/lib/ai/mcp/served";
import { AUDIT_STREAM_TOOLS, type AuditStreamToolName, createAuditStreamHandlers } from "./audit-stream";
import { createGroupMappingHandlers, GROUP_MAPPING_TOOLS, type GroupMappingToolName } from "./group-mapping";
import { createScimHandlers, SCIM_TOOLS, type ScimToolName } from "./scim";
import type { AccessHandlerDeps } from "./served";
import { createSignInPolicyHandlers, SIGN_IN_POLICY_TOOLS, type SignInPolicyToolName } from "./sign-in-policy";
import { createSsoPolicyHandlers, SSO_POLICY_TOOLS, type SsoPolicyToolName } from "./sso-policy";

/** The name of any tool of the `access` group. */
export type AccessToolName =
	| SsoPolicyToolName
	| GroupMappingToolName
	| ScimToolName
	| AuditStreamToolName
	| SignInPolicyToolName;

/** The keys of a declaration table, typed as its tool names. */
function toolNames<T extends object>(tools: T): (keyof T & string)[] {
	return Object.keys(tools).filter((name): name is keyof T & string => name in tools);
}

/** Every tool of the `access` group, in listing order (the order surface.ts spreads them in). */
export const ACCESS_TOOL_NAMES: readonly AccessToolName[] = [
	...toolNames(SSO_POLICY_TOOLS),
	...toolNames(GROUP_MAPPING_TOOLS),
	...toolNames(SCIM_TOOLS),
	...toolNames(AUDIT_STREAM_TOOLS),
	...toolNames(SIGN_IN_POLICY_TOOLS),
];

/**
 * The default dependencies. No store records an access change request yet, so a change request is
 * refused rather than made: the refusal is the only answer an agent can get until a person-approved
 * change request exists. Nothing here may fall back to making the change directly.
 */
export const defaultAccessDeps: AccessHandlerDeps = {
	requestChange: async () => {
		throw new McpToolRefusal(
			"approval_unavailable",
			"Changing access settings from an agent needs a person's approval, and this server cannot record one yet. Make the change in the console.",
		);
	},
};

/** The handler of every `access` tool, over `deps`. */
export function createAccessHandlers(
	deps: AccessHandlerDeps = defaultAccessDeps,
): Record<AccessToolName, HandledTool> {
	return {
		...createSsoPolicyHandlers(deps),
		...createGroupMappingHandlers(deps),
		...createScimHandlers(deps),
		...createAuditStreamHandlers(deps),
		...createSignInPolicyHandlers(deps),
	};
}
