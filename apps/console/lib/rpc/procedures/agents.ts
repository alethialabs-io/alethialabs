// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import "server-only";

// THE AGENT SETTINGS READS (AGT-L2): the org's agent policy, its service tokens and the environments
// their auto-approve picker offers, and the signed-in person's connected agents. Each answer carries
// the capability flags the page needs to decide editability — the page never guesses a permission.
//
//   · policy        — needs `org:view`; `canManage` is `org:manage_agents`. It also carries what the
//                     page draws from the first server render: the org's name, whether its plan has
//                     the Enterprise agent controls, and — only for a viewer WITHOUT the verb — who
//                     holds it (`decidersFor`: the PDP asked per member, names only to a viewer who
//                     may see members), so the read-only notice can name a person.
//   · serviceTokens — needs `org:manage_tokens`; one keyset page of the org's tokens under the
//                     list's filters, with the facets on the first page (lib/queries/service-tokens.ts).
//                     The picker's `org:manage_agents` flag is `readServiceTokenPermissions`, asked by
//                     the route, because a keyset page carries rows and facets only. When the viewer
//                     lacks a verb, the same read names who holds it (`decidersFor`, the PDP asked per
//                     member, names only to a viewer who may see members) so the page can say who can help.
//   · tokenEnvironments — needs `org:manage_tokens`.
//   · connected     — needs `org:view`; only the person's own grants, plus the app catalogue.

import { eq } from "drizzle-orm";
import { z } from "zod";
import { AGENT_APPS, type AgentApp } from "@/lib/agents/catalog";
import { type ConnectedAgent, listConnectedAgents } from "@/lib/agents/grants";
import { type AgentPolicySettings, APPROVAL_TTL_PRESETS, readAgentPolicySettings } from "@/lib/agents/policy";
import { type TokenProjectChoices, tokenEnvironmentChoices } from "@/lib/agents/service-tokens";
import { readAgentPolicy } from "@/lib/approvals/context";
import { decidersFor } from "@/lib/approvals/deciders";
import { getPdp } from "@/lib/authz";
import { getEntitlements } from "@/lib/authz/entitlements";
import { authorizeQuiet } from "@/lib/authz/guard";
import type { Action } from "@/lib/authz/registry";
import type { Actor } from "@/lib/authz/types";
import { getServiceDb, withActorScope } from "@/lib/db";
import { organization } from "@/lib/db/schema";
import { keysetPageInput } from "@/lib/queries/keyset";
import { queryServiceTokensPage, type ServiceTokenPage } from "@/lib/queries/service-tokens";
import { query } from "@/lib/rpc/base";

/** The policy page's answer. */
export interface AgentPolicyRead {
	settings: AgentPolicySettings;
	/** The viewer holds `org:manage_agents`: every core control is editable. */
	canManage: boolean;
	/** The TTL presets offered, in minutes. */
	ttlPresets: readonly number[];
	/** The organization's name; null for a personal scope, which has no organization row. */
	orgName: string | null;
	/**
	 * The plan includes the Enterprise agent controls (the `agentPolicy` entitlement). Read on the
	 * server so the first paint and the hydrating browser draw the same rows.
	 */
	entitled: boolean;
	/**
	 * Who holds `org:manage_agents`, asked only when the viewer does not; null for a viewer who does.
	 * `names` is empty when the viewer may not see member names (then `more` is the whole count).
	 */
	managers: PermissionHolders | null;
}

/**
 * The people who hold a permission the viewer lacks: up to three names, and how many more. `names` is
 * empty when the viewer may not see member names (then `more` is the whole count) or nobody holds it.
 */
export interface PermissionHolders {
	names: string[];
	more: number;
}

/** What the service tokens page may show and change, from the PDP. */
export interface ServiceTokenPermissions {
	/** The viewer holds `org:manage_tokens`: the page lists, creates and revokes tokens. */
	canManageTokens: boolean;
	/** The viewer holds `org:manage_agents`: the auto-approve picker is editable. */
	canManageAgents: boolean;
	/** Who holds `org:manage_tokens`, asked only when the viewer does not; null otherwise. */
	manageTokensHolders: PermissionHolders | null;
	/** Who holds `org:manage_agents`, asked only when the viewer does not; null otherwise. */
	manageAgentsHolders: PermissionHolders | null;
}

/**
 * The people who hold a permission the viewer lacks: up to three names, and how many more. `names` is
 * empty when the viewer may not see member names (then `more` is the whole count) or nobody holds it.
 */
export interface PermissionHolders {
	names: string[];
	more: number;
}

/** The connected-agents board's answer. */
export interface ConnectedAgentsRead {
	connected: ConnectedAgent[];
	/** Every known app, connected or not, in board order. */
	catalog: readonly AgentApp[];
	/** The org's kill switch: off pauses every connected agent. */
	agentAccessEnabled: boolean;
}

/** Whether `actor` holds `org:manage_agents`. A capability flag: asked quietly, recorded nowhere. */
async function holdsManageAgents(actor: Actor): Promise<boolean> {
	return (await getPdp().can(actor, "manage_agents", { type: "org" })).allowed;
}

/**
 * The service tokens route's capability flags, asked quietly (recorded nowhere). Needs `org:view`
 * to ask at all; a viewer without `org:manage_tokens` gets the page's no-access render.
 */
export async function readServiceTokenPermissions(): Promise<ServiceTokenPermissions> {
	const actor = await authorizeQuiet("view", { type: "org" });
	const pdp = getPdp();
	const [tokens, agents] = await Promise.all([
		pdp.can(actor, "manage_tokens", { type: "org" }),
		pdp.can(actor, "manage_agents", { type: "org" }),
	]);
	// Only the verbs the viewer lacks are asked about, and only what the page will say: a viewer
	// without manage_tokens sees the no-access render alone, so the agents question is not asked.
	const ask: Action[] = !tokens.allowed ? ["manage_tokens"] : !agents.allowed ? ["manage_agents"] : [];
	const answers = await decidersFor(
		actor,
		ask.map((action) => ({ key: action, action, resource: { type: "org" }, exclude: null })),
	);
	/** The answer for one asked verb, as the page uses it; null when it was not asked. */
	const holders = (key: string): PermissionHolders | null => {
		const d = answers.get(key);
		return d ? { names: d.names, more: d.more } : null;
	};
	return {
		canManageTokens: tokens.allowed,
		canManageAgents: agents.allowed,
		manageTokensHolders: holders("manage_tokens"),
		manageAgentsHolders: holders("manage_agents"),
	};
}

/**
 * The connected-agents board's read for `actor`, who passed `org:view`: only their own live grants in
 * the addressed org, in their row scope. `alethia agent connections list` reads the same function.
 */
export async function readConnectedAgents(actor: Actor): Promise<ConnectedAgentsRead> {
	return withActorScope(actor, async (tx) => ({
		connected: await listConnectedAgents(tx, actor.orgId, actor.userId),
		catalog: AGENT_APPS,
		agentAccessEnabled: (await readAgentPolicy(tx, actor.orgId)).agentAccessEnabled,
	}));
}

/** The organization's name, bound to the actor's own org; null when it has no organization row. */
async function orgNameOf(orgId: string): Promise<string | null> {
	const [row] = await getServiceDb()
		.select({ name: organization.name })
		.from(organization)
		.where(eq(organization.id, orgId))
		.limit(1);
	return row?.name ?? null;
}

/**
 * The agent policy read for `actor`, who passed `org:view`: the settings in their row scope, the
 * capability flag, the org's name and entitlement, and — only when the actor lacks
 * `org:manage_agents` — who holds it. The settings page and `alethia agent policy` read this one
 * function, so the CLI can never show a field the page would not.
 */
export async function readAgentPolicyFor(actor: Actor): Promise<AgentPolicyRead> {
	const [settings, canManage, orgName] = await Promise.all([
		withActorScope(actor, (tx) => readAgentPolicySettings(tx, actor.orgId)),
		holdsManageAgents(actor),
		orgNameOf(actor.orgId),
	]);
	let managers: PermissionHolders | null = null;
	if (!canManage) {
		const answer = (
			await decidersFor(actor, [{ key: "manage_agents", action: "manage_agents", resource: { type: "org" }, exclude: null }])
		).get("manage_agents");
		managers = answer ? { names: answer.names, more: answer.more } : { names: [], more: 0 };
	}
	return {
		settings,
		canManage,
		ttlPresets: APPROVAL_TTL_PRESETS,
		orgName,
		entitled: getEntitlements(actor).agentPolicy,
		managers,
	};
}

/** A facet's selected values, as the URL carries them. */
const facetValues = z.array(z.string().max(64)).max(20).optional();

/** The agent settings domain's reads. */
export const agentsRouter = {
	policy: query.handler(async (): Promise<AgentPolicyRead> => {
		const actor = await authorizeQuiet("view", { type: "org" });
		return readAgentPolicyFor(actor);
	}),
	serviceTokens: query
		.input(z.object({ status: facetValues, search: z.string().max(200).optional(), ...keysetPageInput() }))
		.handler(async ({ input }): Promise<ServiceTokenPage> => {
			const actor = await authorizeQuiet("manage_tokens", { type: "org" });
			return queryServiceTokensPage(
				actor.orgId,
				{ status: input.status, search: input.search },
				{ cursor: input.cursor, limit: input.limit },
			);
		}),
	tokenEnvironments: query
		.input(z.object({ projectIds: z.array(z.string().uuid()).min(1).max(200).nullish() }))
		.handler(async ({ input }): Promise<TokenProjectChoices[]> => {
			const actor = await authorizeQuiet("manage_tokens", { type: "org" });
			return tokenEnvironmentChoices(actor.orgId, input.projectIds ?? null);
		}),
	connected: query.handler(async (): Promise<ConnectedAgentsRead> => {
		const actor = await authorizeQuiet("view", { type: "org" });
		return readConnectedAgents(actor);
	}),
};
