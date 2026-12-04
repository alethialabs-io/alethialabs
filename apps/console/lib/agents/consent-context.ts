// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import "server-only";

// Everything the consent screen shows before the person decides (AGT-L2, SPEC §5b), read for the
// signed-in person: which app is asking and whether Alethia could confirm who publishes it, what it
// asked for (split into the agent scopes, sign-in scopes and scopes Alethia has no such permission
// for), and per organization the person belongs to — whether the org refuses the app outright, what
// the person's role there lets them grant, its projects, and the connection they already have there.
//
// An organization whose sign-in policy this request's session does not meet (lib/auth/step-up.ts) is
// left out, before anything of it is read: the screen never shows its projects, and the person cannot
// pick it. The answer action asks the gate again for the org it is handed (`authorizeInOrg`).
//
// It reads; it grants nothing. The answer is the `answerAgentConsent` server action.

import { eq, inArray, and } from "drizzle-orm";
import { readAgentPolicy } from "@/lib/approvals/context";
import type { AgentScope } from "@/lib/approvals/types";
import { findOwnerScope } from "@/lib/auth/owner";
import { getActiveScope } from "@/lib/auth/scope";
import { signInPolicyDecision } from "@/lib/auth/step-up";
import { actorWithCredential } from "@/lib/authz/actor-credential";
import { type AgentAppIdentity, agentAppIdentity } from "@/lib/agents/catalog";
import {
	consentAlreadyAnswered,
	existingGrant,
	grantableScopes,
	type OrgConsentRefusal,
	orgConsentRefusal,
	parseConsentRequest,
	partitionRequestedScopes,
	type RequestedScopes,
	scopesRoleAllows,
} from "@/lib/agents/consent";
import { getServiceDb, withActorScope } from "@/lib/db";
import { member, oauthClient, organization, projects } from "@/lib/db/schema";
import { getEnterprise } from "@/lib/enterprise";
import { viewableProjectIds } from "@/lib/jobs/visibility";
import { log } from "@/lib/observability/log";

/** One organization the person could connect the app in. */
export interface ConsentOrg {
	id: string;
	name: string;
	/** The org's URL segment, shown beside the name so two orgs with one name differ; null for the
	 * personal workspace and for an org that has none (`organization.slug` is nullable). */
	slug: string | null;
	/** The person's role there, as the membership row names it (`owner`, `admin`, …, or a custom role). */
	role: string;
	/** True for the person's own workspace (no organization). */
	personal: boolean;
	/** Why this org refuses the app outright, or null. */
	refusal: OrgConsentRefusal | null;
	/** Informational: the org keeps agents off production. */
	agentsKeptOffProduction: boolean;
	/** The agent scopes the person's role there allows. */
	roleAllows: AgentScope[];
	/** requested ∩ roleAllows: what may be ticked. */
	grantable: AgentScope[];
	/** The projects the person may view there, by name. */
	projects: { id: string; name: string }[];
	/** The person's live connection to this app there, for the re-consent diff. */
	existing: { scopes: AgentScope[]; projectIds: string[] | null; createdAt: string } | null;
}

/** The consent screen's read. */
export type ConsentContext =
	| { state: "missing" | "malformed" | "expired" | "answered" }
	| {
			state: "ready";
			clientId: string;
			identity: AgentAppIdentity;
			/** Alethia fetched the app's identity from its own published metadata document (CIMD). */
			verified: boolean;
			/** The host the app sends the person back to once they answer. */
			redirectHost: string | null;
			requested: RequestedScopes;
			orgs: ConsentOrg[];
	  };

/** The host of the request's redirect URI, or null. */
function redirectHostOf(oauthQuery: string): string | null {
	const uri = new URLSearchParams(oauthQuery).get("redirect_uri");
	if (!uri) return null;
	try {
		return new URL(uri).host;
	} catch {
		return null;
	}
}

/** One membership the read starts from. */
interface Membership {
	id: string;
	name: string;
	slug: string | null;
	role: string;
	personal: boolean;
}

/** The organizations `userId` is a member of, or their personal workspace when they have none. */
async function membershipsOf(userId: string): Promise<Membership[]> {
	const rows = await getServiceDb()
		.select({ id: organization.id, name: organization.name, slug: organization.slug, role: member.role })
		.from(member)
		.innerJoin(organization, eq(member.organizationId, organization.id))
		.where(eq(member.userId, userId));
	if (rows.length === 0) return [{ id: userId, name: "Personal", slug: null, role: "owner", personal: true }];
	return rows.map((r) => ({ id: r.id, name: r.name, slug: r.slug, role: r.role, personal: false }));
}

/**
 * The id of `userId`'s session on this request, for the sign-in policy gate: null when the request
 * carries none, carries another person's, or the lookup failed. Null hands the gate no facts, so a
 * policy that asks anything leaves the org out — a failed lookup is never read as a pass.
 */
async function consentSessionId(userId: string): Promise<string | null> {
	try {
		const scope = await findOwnerScope();
		return scope && scope.userId === userId && scope.sessionId ? scope.sessionId : null;
	} catch (err) {
		log.warn("[consent] the session could not be read; asking the sign-in policy with no session", { err });
		return null;
	}
}

/**
 * One org's half of the read, for `userId` on session `sessionId`; null when the person is not an
 * active member there, or the org's sign-in policy is not met by the session.
 */
async function consentOrg(
	userId: string,
	sessionId: string | null,
	org: Membership,
	clientId: string,
	requested: readonly AgentScope[],
): Promise<ConsentOrg | null> {
	const actor = actorWithCredential(await getActiveScope(userId, org.id), "session");
	if (actor.orgId !== org.id) return null;
	const policyDecision = await signInPolicyDecision({ userId, organizationId: org.id, sessionId });
	if (policyDecision.kind !== "ok") return null;
	const db = getServiceDb();
	const [policy, refusal, roleAllows, viewable] = await Promise.all([
		readAgentPolicy(db, org.id),
		orgConsentRefusal(db, org.id, clientId),
		scopesRoleAllows(actor),
		viewableProjectIds(actor),
	]);
	const projectRows = viewable.length
		? await db
				.select({ id: projects.id, name: projects.project_name })
				.from(projects)
				.where(and(eq(projects.org_id, org.id), inArray(projects.id, viewable)))
		: [];
	const existing = await withActorScope(actor, (tx) => existingGrant(tx, org.id, userId, clientId));
	return {
		id: org.id,
		name: org.name,
		slug: org.slug,
		role: org.role,
		personal: org.personal,
		refusal,
		agentsKeptOffProduction: policy.agentsMayNotApplyToProduction,
		roleAllows,
		grantable: grantableScopes(requested, roleAllows),
		projects: projectRows.sort((a, b) => a.name.localeCompare(b.name)),
		existing,
	};
}

/** The consent screen's read for the signed-in `userId` and the page's query string. */
export async function readConsentContext(userId: string, oauthQuery: string, now: Date = new Date()): Promise<ConsentContext> {
	const reading = parseConsentRequest(oauthQuery, now);
	if (!reading.ok) return { state: reading.reason };
	const { request } = reading;
	if (await consentAlreadyAnswered(request.key, now)) return { state: "answered" };
	const [client] = await getServiceDb()
		.select({ name: oauthClient.name, icon: oauthClient.icon, discovery: oauthClient.clientDiscoveryId })
		.from(oauthClient)
		.where(eq(oauthClient.clientId, request.clientId))
		.limit(1);
	const requested = partitionRequestedScopes(request.requestedScopes);
	const memberships = await membershipsOf(userId);
	// The session is read only when there is a gate and an organization to ask it about.
	const asksGate = memberships.some((m) => !m.personal) && Boolean(getEnterprise()?.signInPolicyGate);
	const sessionId = asksGate ? await consentSessionId(userId) : null;
	const orgs = (
		await Promise.all(memberships.map((m) => consentOrg(userId, sessionId, m, request.clientId, requested.agent)))
	).filter(
		(o): o is ConsentOrg => o !== null,
	);
	return {
		state: "ready",
		clientId: request.clientId,
		identity: agentAppIdentity({ clientId: request.clientId, name: client?.name ?? null, icon: client?.icon ?? null }),
		verified: !!client?.discovery,
		redirectHost: redirectHostOf(oauthQuery),
		requested,
		orgs,
	};
}
