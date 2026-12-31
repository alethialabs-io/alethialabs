// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The CLI wire contract for the organization's agent policy (org-settings design 2026-12-31): the
// JSON `GET /api/cli/agent-policy` answers and `alethia agent policy` decodes. READ-ONLY on purpose:
// changing the policy stays a person's job in the console, and no CLI or MCP route writes it — an
// agent must not change its own limits.
//
// `lib/validations/cli-contract.ts` re-exports this module and spreads the two maps below into its
// own. A route imports its response schema from `@/lib/validations/cli-contract` (the OpenAPI drift
// test counts an answer as contracted only through that specifier). Import nothing at runtime from
// cli-contract.ts: it imports this module, and the cycle would leave this module's imports undefined
// while it loads.
//
// The shape is the settings page's own read (`readAgentPolicyFor`, lib/rpc/procedures/agents.ts),
// flattened to snake_case, and it carries only what that page shows: the two Enterprise controls
// whose write path has not shipped are not drawn there, so they are not carried here either.

import { z } from "zod";
import type { AgentPolicyRead } from "@/lib/rpc/procedures/agents";

/** The agent policy as the Settings › Agents page shows it, to the caller who asked. */
export const agentPolicyWire = z.object({
	/** The organization's name; null for a personal scope. */
	organization: z.string().nullable(),
	/** Connected agents and the Alethia assistant may act at all. Off refuses every agent request. */
	agent_access_enabled: z.boolean(),
	/** An agent's request to deploy or destroy production is refused before anyone is asked. */
	agents_kept_off_production: z.boolean(),
	/** How long a request may wait to be approved and used, in minutes. */
	approval_ttl_minutes: z.number().int().positive(),
	/** The plan includes the Enterprise agent controls. */
	enterprise_controls: z.boolean(),
	/** The caller holds `org:manage_agents`, so they can change the policy in the console. */
	can_manage: z.boolean(),
	/**
	 * Who holds `org:manage_agents`, for a caller who does not; null for one who does. `names` is empty
	 * when the caller may not see member names, and `more` counts the holders not named.
	 */
	managed_by: z.object({ names: z.array(z.string()), more: z.number().int().nonnegative() }).nullable(),
	/** When the policy last changed (ISO 8601); null when it was never changed from the defaults. */
	updated_at: z.iso.datetime().nullable(),
	/** Who changed it last, by name; null when unknown or never changed. */
	updated_by: z.string().nullable(),
});

/** GET /api/cli/agent-policy result. */
export const cliAgentPolicyResponse = z.object({ policy: agentPolicyWire });

/** The settings page's read as the wire carries it. */
export function agentPolicyWireOf(read: AgentPolicyRead): z.input<typeof agentPolicyWire> {
	const { settings } = read;
	return {
		organization: read.orgName,
		agent_access_enabled: settings.agentAccessEnabled,
		agents_kept_off_production: settings.agentsMayNotApplyToProduction,
		approval_ttl_minutes: settings.approvalTtlMinutes,
		enterprise_controls: read.entitled,
		can_manage: read.canManage,
		managed_by: read.managers === null ? null : { names: [...read.managers.names], more: read.managers.more },
		updated_at: settings.updatedAt,
		updated_by: settings.updatedBy?.name ?? null,
	};
}

/** This feature's entries in `cliContract`, keyed by the Go struct name each one mirrors. */
export const agentPolicyCliContract = {
	AgentPolicyResponse: cliAgentPolicyResponse,
} as const;

/** The fixture file in packages/core/api/testdata/ that each entry above is generated into. */
export const agentPolicyCliFixtures: Record<keyof typeof agentPolicyCliContract, string> = {
	AgentPolicyResponse: "agent_policy.json",
};
