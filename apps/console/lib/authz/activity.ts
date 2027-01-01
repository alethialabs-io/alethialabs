// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Shared Activity recording + authorization enforcement, used by BOTH PDP engines (the
// community PostgresRbacPDP and the enterprise OpenFgaPdp), so the Activity log is
// engine-agnostic and a single ForbiddenError flows to the call-site guards.
//
// What's recorded: every DENIAL, and every successful action that ISN'T a pure read
// (READ_ONLY) — so the log captures all mutations without a row per page view. Actions
// that don't flow through the PDP (custom roles, access grants, member lifecycle) call
// `recordActivity` directly. Personal-scope mutations (agent threads, provider-token
// unlink) are intentionally NOT logged here — they aren't org activity.
//
// Every row goes through the event contract's one writer (lib/events/record.ts, #10665): it carries the
// typed actor (person, agent for a person, token and its minter, git, system, staff), the surface, the
// place (project, environment, job, approval, component) and the catalogued event name.

import { and, eq, isNull, or, type SQL, sql } from "drizzle-orm";
import { emitActionEvent } from "@/lib/alerts/emit";
import { cloudIdentities, projects, role, runners } from "@/lib/db/schema";
import type { Action } from "@/lib/authz/registry";
import {
	type ResolvedScope,
	type Decision,
	ForbiddenError,
	type ResourceRef,
} from "@/lib/authz/types";
import { reportLostActivityWrite } from "@/lib/events/lost-write";
import { legacyEventId } from "@/lib/events/catalogue";
import { actorFromScope, systemActor, type EventActorOverride } from "@/lib/events/actor";
import { recordActivityEvent, type EventPlace } from "@/lib/events/record";
import type { EventDetails } from "@/types/jsonb.types";
import type { EventVia } from "@/lib/events/kinds";

// Successful reads are not recorded (they fire on every page load and would flood the
// log); their DENIALS still are. Everything else is recorded on allow.
const READ_ONLY: ReadonlySet<string> = new Set([
	"view",
	"view_activity",
	"view_alerts",
]);

/**
 * The resource's current display name as a scalar subquery, for the resource types that have one
 * and are not a person (#6735) — or `null` when the type carries no name here.
 *
 * Evaluated INSIDE the insert, so it costs no round trip and the write stays fire-and-forget. Every
 * lookup is scoped to `orgId` (the actor's org — the row's own `org_id`): a DENIED attempt on
 * another org's resource id must not copy that org's name into this org's log. A built-in role has
 * no organization and its name is the registry's, so it is the one exception to that scope.
 *
 * Members and invitations are deliberately absent: their names are personal data and this table is
 * WORM, so a copy could never be erased (lib/privacy/erasure-plan.ts).
 */
function liveNameOf(orgId: string, type: string, id: string): SQL | null {
	switch (type) {
		case "project":
			return sql`(select ${projects.project_name} from ${projects} where ${and(eq(projects.id, id), eq(projects.org_id, orgId))})`;
		case "runner":
			return sql`(select ${runners.name} from ${runners} where ${and(eq(runners.id, id), eq(runners.org_id, orgId))})`;
		case "cloud_identity":
			return sql`(select ${cloudIdentities.name} from ${cloudIdentities} where ${and(eq(cloudIdentities.id, id), eq(cloudIdentities.org_id, orgId))})`;
		case "role":
			return sql`(select ${role.name} from ${role} where ${and(eq(role.id, id), or(eq(role.organization_id, orgId), isNull(role.organization_id)))})`;
		default:
			return null;
	}
}

/** What a recording call may say beyond the actor, the action and the resource. */
export interface RecordActivityOptions {
	decision?: boolean;
	reason?: string;
	resourceName?: string | null;
	/** The catalogued event name (lib/events/catalogue.json); omitted, the legacy `<type>.<action>`. */
	event?: string;
	/** Where it happened and what it links to; a project, job or environment resource is its own place. */
	place?: EventPlace;
	details?: EventDetails | null;
	/**
	 * What the caller knows about the actor that the scope does not carry: the agent client's name, a
	 * token's name, the surface, the request id (lib/events/actor.ts `actorFromScope`).
	 */
	actor?: EventActorOverride;
}

/**
 * Fire-and-forget Activity record; never blocks the request. Free-form `action`/`type`
 * so non-registry governance events (role / grant / member) can be logged alongside the
 * PDP-enforced ones. `decision` defaults to true (an allowed action).
 *
 * The actor is TYPED from the scope (lib/events/actor.ts `actorFromScope`): its credential kind makes
 * it a person, an agent for that person, or a token minted by that person, and `opts.actor` adds what
 * the scope cannot know. `actor_id` stays the accountable person in every case.
 *
 * The resource's display name is recorded WITH the event (#6735), so the line still names the
 * thing once it is gone. `opts.resourceName` is the caller's own copy and wins; a caller recording
 * a deletion AFTER the row is gone must pass it, because the fallback — the resource's current
 * name, read in the same statement ({@link liveNameOf}) — can no longer find it.
 */
export function recordActivity(
	actor: ResolvedScope,
	action: string,
	resource: { type: string; id?: string | null },
	opts?: RecordActivityOptions,
): void {
	const resourceId = resource.id ?? null;
	const resourceName =
		opts?.resourceName ??
		(resourceId ? liveNameOf(actor.orgId, resource.type, resourceId) : null);
	void recordActivityEvent({
		orgId: actor.orgId,
		actor: actorFromScope(actor, opts?.actor),
		action,
		resource: { type: resource.type, id: resourceId },
		event: opts?.event,
		resourceName,
		place: opts?.place,
		decision: opts?.decision ?? true,
		reason: opts?.reason ?? null,
		details: opts?.details ?? null,
	}).catch((err: unknown) =>
		// Counted and alerted, never swallowed (#10688): a lost row is a hole in the team record.
		reportLostActivityWrite({ path: "pdp", event: opts?.event ?? legacyEventId(action, resource.type), orgId: actor.orgId }, err),
	);
}

/**
 * Records an event Alethia observed on its own, with nobody acting (#6736) — the actor is the system
 * actor (`actor_kind = system`). AWAITED, unlike {@link recordActivity}: a caller that dedupes on the row
 * (lib/clusters/missing.ts) must know it was written before it notifies, or a re-posted reading
 * could notify twice. Throws on a failed write; the caller decides what that means for it.
 */
export async function recordSystemActivity(
	orgId: string,
	action: string,
	resource: { type: string; id: string },
	opts: { reason: string; resourceName: string | null; event?: string; place?: EventPlace; via?: EventVia; details?: EventDetails | null },
): Promise<void> {
	await recordActivityEvent({
		orgId,
		actor: systemActor(opts.via ?? "schedule"),
		action,
		resource,
		event: opts.event,
		resourceName: opts.resourceName,
		place: opts.place,
		decision: true,
		reason: opts.reason,
		details: opts.details ?? null,
	});
}

/**
 * Records an ALLOWED action after it has happened, and emits it as an action event — the half of
 * {@link enforceDecision} that a caller using `authorizeDeferred` (lib/authz/guard.ts) owes once
 * its operation succeeded. `resourceName` is for a resource the operation just created (its id did
 * not exist at the check) or just deleted (its row is gone now).
 */
export function recordAllowed(
	actor: ResolvedScope,
	action: Action,
	resource: ResourceRef,
	opts?: { resourceName?: string | null; recordAs?: string } & Pick<RecordActivityOptions, "event" | "place" | "details" | "actor">,
): void {
	recordActivity(actor, opts?.recordAs ?? action, resource, {
		resourceName: opts?.resourceName,
		event: opts?.event,
		place: opts?.place,
		details: opts?.details,
		actor: opts?.actor,
	});
	emitActionEvent(actor, action, resource, true);
}

/**
 * Records a decision and enforces it: records every denial and every non-read allow,
 * then throws `ForbiddenError` on deny. The single enforce path for both engines.
 */
export function enforceDecision(
	actor: ResolvedScope,
	action: Action,
	resource: ResourceRef,
	decision: Decision,
): void {
	if (!decision.allowed) {
		recordActivity(actor, action, resource, {
			decision: false,
			reason: decision.reason,
		});
		// Universal action seam: every PDP decision is alertable by config. A cached
		// no-op unless the org has a rule whose pattern matches this event key.
		emitActionEvent(actor, action, resource, false);
		throw new ForbiddenError(action, resource, decision.reason);
	}
	if (!READ_ONLY.has(action)) recordActivity(actor, action, resource);
	emitActionEvent(actor, action, resource, true);
}
