// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The one writer of the Activity log (#10665, STD-07 E2). Every event answers who acted, for whom,
// through what, what, where, when, and whether a person approved it — the row's columns, set here from
// a typed actor (lib/events/actor.ts) and a typed place.
//
// lib/authz/activity.ts `recordActivity` (fire-and-forget, the PDP's path) and `recordSystemActivity`
// (awaited) both write through `activityEventValues`. A caller that must write in its own transaction
// passes its `tx` to `recordActivityEvent`.

import type { SQL } from "drizzle-orm";
import type { PgInsertValue } from "drizzle-orm/pg-core";
import { getServiceDb } from "@/lib/db";
import { authzActivityLog } from "@/lib/db/schema";
import type { EventDetails } from "@/types/jsonb.types";
import type { EventActor } from "@/lib/events/actor";
import { legacyEventId } from "@/lib/events/catalogue";

/** Where an event happened, and what it is linked to. Every id is optional. */
export interface EventPlace {
	projectId?: string | null;
	environmentId?: string | null;
	jobId?: string | null;
	/** The approval a person gave for it; the reader shows "Approved by …" from it. */
	approvalId?: string | null;
	/** The design component's stable id (A-37). */
	componentId?: string | null;
}

/** One event to record. */
export interface ActivityEventInput {
	orgId: string;
	actor: EventActor;
	/** The verb as the PDP and the existing readers know it (`deploy`, `verify_exception.created`). */
	action: string;
	resource: { type: string; id?: string | null };
	/**
	 * The catalogued event name. Omitted, the row records the legacy name of `action` on `resource.type`
	 * ({@link legacyEventId}), so every new row carries one.
	 */
	event?: string;
	/** The resource's display name as it is now, or a SQL expression that reads it in the insert. */
	resourceName?: string | SQL | null;
	place?: EventPlace;
	decision?: boolean;
	reason?: string | null;
	details?: EventDetails | null;
}

/**
 * The place an event implies when the caller named none: a project, job or environment resource is its
 * own place. A caller's explicit place always wins, field by field.
 */
function placeOf(input: ActivityEventInput): Required<EventPlace> {
	const id = input.resource.id ?? null;
	const type = input.resource.type;
	const p = input.place ?? {};
	return {
		projectId: p.projectId ?? (type === "project" ? id : null),
		environmentId: p.environmentId ?? (type === "environment" ? id : null),
		jobId: p.jobId ?? (type === "job" ? id : null),
		approvalId: p.approvalId ?? null,
		componentId: p.componentId ?? null,
	};
}

/** The row an event becomes. Pure, so the mapping is tested without a database. */
export function activityEventValues(input: ActivityEventInput): PgInsertValue<typeof authzActivityLog> {
	const place = placeOf(input);
	return {
		org_id: input.orgId,
		actor_id: input.actor.personId,
		action: input.action,
		resource_type: input.resource.type,
		resource_id: input.resource.id ?? null,
		resource_name: input.resourceName ?? null,
		decision: input.decision ?? true,
		reason: input.reason ?? null,
		details: input.details ?? null,
		actor_kind: input.actor.kind,
		via: input.actor.via,
		client: input.actor.client,
		credential_ref: input.actor.credentialRef,
		request_id: input.actor.requestId,
		project_id: place.projectId,
		environment_id: place.environmentId,
		job_id: place.jobId,
		approval_id: place.approvalId,
		component_id: place.componentId,
		event: input.event ?? legacyEventId(input.action, input.resource.type),
	};
}

/** A connection or transaction that can insert into the Activity log. */
export type ActivityWriter = Pick<ReturnType<typeof getServiceDb>, "insert">;

/**
 * Records one event, awaited. Throws on a failed write; the caller decides what that means. Pass `db`
 * to write inside the caller's own transaction, so the event commits with the change it records.
 */
export async function recordActivityEvent(input: ActivityEventInput, db: ActivityWriter = getServiceDb()): Promise<void> {
	await db.insert(authzActivityLog).values(activityEventValues(input));
}
