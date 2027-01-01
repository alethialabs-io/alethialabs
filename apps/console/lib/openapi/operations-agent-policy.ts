// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { forbidden, type OpenApiOperation, ok, serverError } from "@/lib/openapi/operation-kit";
import { cliAgentPolicyResponse } from "@/lib/validations/cli-contract";

/**
 * The `/api/cli/agent-policy` operation: the organization's agent policy, read by the Settings ›
 * Agents page's own reader (`readAgentPolicyFor`). Read-only: there is no write operation, because
 * changing the policy stays a person's job in the console. Spread into `OPERATIONS` by
 * lib/openapi/operations.ts.
 */
export const AGENT_POLICY_OPERATIONS: readonly OpenApiOperation[] = [
	{
		method: "get",
		path: "/api/cli/agent-policy",
		operationId: "getAgentPolicy",
		tag: "Account",
		summary: "Get the agent policy",
		description:
			"What agents may do in the organization, as Settings › Agents shows it: whether connected agents and the Alethia assistant may act at all, whether an agent's request to deploy or destroy production is refused at once, and how long a request may wait to be approved and used. Any member may read it (`org:view`), and so may a service token within its scopes. `can_manage` says whether the caller holds `org:manage_agents`; for a caller who does not, `managed_by` names who does (names only to a caller who may see members). Read-only: the policy is changed in the console.",
		permission: { action: "view", resource: "org" },
		responses: [ok(cliAgentPolicyResponse, "The agent policy."), forbidden, serverError],
	},
];
