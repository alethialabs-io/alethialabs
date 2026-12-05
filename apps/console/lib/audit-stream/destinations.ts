// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import "server-only";

// THE ONE READ AND WRITE PATH for an organization's audit-stream destinations (EDN-E8; editions
// identity spec §3.7, §7). The console's server actions (app/server/actions/audit-stream.ts) and RPC
// reads (lib/rpc/procedures/audit-stream.ts) call these, and so should the CLI and MCP surfaces, so
// the surfaces cannot drift.
//
// What the CALLER does first, and these do not: the PDP check (`member:manage_members`, the identity
// settings' permission). These add, behind it:
//
//   1. the `auditStream` entitlement, for everything that starts or changes delivery (create, edit,
//      re-validate, resume). Pausing and deleting are always allowed: an owner of a lapsed
//      organization can still stop a stream, while one that is left alone keeps streaming (Q20, Q36);
//   2. at most three destinations per organization (Q28), counted under a per-organization lock;
//   3. the destination's address is checked when it is saved: HTTPS, and public addresses only
//      unless this self-managed instance allows private ones (Q27) — the same rule the worker applies
//      on every send; an S3 destination needs this instance's OIDC issuer;
//   4. the secret is sealed (lib/crypto/secrets.ts) and is WRITE-ONLY: no function here returns it,
//      and the view says only whether one is stored.
//
// Every write records an activity event, which the organization's streams then deliver themselves.
//
// The behaviour — delivering — is the enterprise module's (ee/src/audit-stream/). In the community
// edition the entitlement is off, so nothing can be created and these tables stay empty.

import { and, asc, count, eq, sql } from "drizzle-orm";
import { ActionRefusal } from "@/lib/actions/result";
import { recordActivity } from "@/lib/authz/activity";
import { getEntitlements } from "@/lib/authz/entitlements";
import type { Actor } from "@/lib/authz/types";
import { encryptSecret } from "@/lib/crypto/secrets";
import { getServiceDb } from "@/lib/db";
import { auditStreamDestination } from "@/lib/db/schema";
import type { AuditStreamKind, AuditStreamState } from "@/lib/db/schema/enterprise-identity";
import { assertSafeUrl, SsrfError } from "@/lib/net/ssrf-guard";
import { oidcIssuerConfigured } from "@/lib/oidc/issuer";
import type { AuditStreamConfig } from "@/types/jsonb.types";
import {
	AUDIT_STREAM_MAX_DESTINATIONS,
	AUDIT_STREAM_SECRET_FIELD,
	privateDestinationsAllowed,
} from "@/lib/validations/audit-stream";

/** The refusal an organization without audit-log streaming is given. */
export const AUDIT_STREAM_UPSELL = "Audit-log streaming requires an Enterprise plan.";

/** The refusal for a destination id that is not the caller's organization's. */
export const AUDIT_STREAM_NOT_FOUND = "Destination not found";

/** The activity-log resource type of a destination. */
const RESOURCE = "audit_stream_destination";

/** A destination as every read returns it. Never the secret: only whether one is stored. */
export interface AuditStreamDestinationView {
	id: string;
	name: string;
	kind: AuditStreamKind;
	config: AuditStreamConfig;
	/** Whether a secret is stored (always false for S3, which is keyless). The secret itself is never returned. */
	hasSecret: boolean;
	enabled: boolean;
	state: AuditStreamState;
	consecutiveFailures: number;
	/** The last delivery error, redacted, at most 500 characters. */
	lastError: string | null;
	/** Nothing written before this instant is streamed (Q25). ISO 8601. */
	startsAt: string;
	lastAttemptAt: string | null;
	lastSuccessAt: string | null;
	nextAttemptAt: string | null;
	stateChangedAt: string | null;
	createdAt: string;
	updatedAt: string;
}

/** An instant as ISO 8601, or null. */
function iso(value: Date | null): string | null {
	return value ? value.toISOString() : null;
}

/** The columns a view is built from — every column but `secret`, plus whether it is set. */
const viewColumns = {
	id: auditStreamDestination.id,
	name: auditStreamDestination.name,
	kind: auditStreamDestination.kind,
	config: auditStreamDestination.config,
	hasSecret: sql<boolean>`${auditStreamDestination.secret} is not null`,
	enabled: auditStreamDestination.enabled,
	state: auditStreamDestination.state,
	consecutiveFailures: auditStreamDestination.consecutive_failures,
	lastError: auditStreamDestination.last_error,
	startsAt: auditStreamDestination.starts_at,
	lastAttemptAt: auditStreamDestination.last_attempt_at,
	lastSuccessAt: auditStreamDestination.last_success_at,
	nextAttemptAt: auditStreamDestination.next_attempt_at,
	stateChangedAt: auditStreamDestination.state_changed_at,
	createdAt: auditStreamDestination.created_at,
	updatedAt: auditStreamDestination.updated_at,
};

/** One selected row as its view. */
function toView(row: {
	id: string;
	name: string;
	kind: AuditStreamKind;
	config: AuditStreamConfig;
	hasSecret: boolean;
	enabled: boolean;
	state: AuditStreamState;
	consecutiveFailures: number;
	lastError: string | null;
	startsAt: Date;
	lastAttemptAt: Date | null;
	lastSuccessAt: Date | null;
	nextAttemptAt: Date | null;
	stateChangedAt: Date | null;
	createdAt: Date;
	updatedAt: Date;
}): AuditStreamDestinationView {
	return {
		id: row.id,
		name: row.name,
		kind: row.kind,
		config: row.config,
		hasSecret: row.hasSecret,
		enabled: row.enabled,
		state: row.state,
		consecutiveFailures: row.consecutiveFailures,
		lastError: row.lastError,
		startsAt: row.startsAt.toISOString(),
		lastAttemptAt: iso(row.lastAttemptAt),
		lastSuccessAt: iso(row.lastSuccessAt),
		nextAttemptAt: iso(row.nextAttemptAt),
		stateChangedAt: iso(row.stateChangedAt),
		createdAt: row.createdAt.toISOString(),
		updatedAt: row.updatedAt.toISOString(),
	};
}

/** Every destination of organization `orgId`, oldest first. Never the secret. */
export async function listAuditStreamDestinations(orgId: string): Promise<AuditStreamDestinationView[]> {
	const rows = await getServiceDb()
		.select(viewColumns)
		.from(auditStreamDestination)
		.where(eq(auditStreamDestination.org_id, orgId))
		// ORDERED and total: the list is re-read on every hint.
		.orderBy(asc(auditStreamDestination.created_at), asc(auditStreamDestination.id));
	return rows.map(toView);
}

/** One destination of `orgId`, or a not-found refusal (another org's id is answered as an unknown one). */
async function ownedDestination(orgId: string, id: string): Promise<AuditStreamDestinationView> {
	const [row] = await getServiceDb()
		.select(viewColumns)
		.from(auditStreamDestination)
		.where(and(eq(auditStreamDestination.id, id), eq(auditStreamDestination.org_id, orgId)))
		.limit(1);
	if (!row) throw new ActionRefusal("not-found", AUDIT_STREAM_NOT_FOUND);
	return toView(row);
}

/** Refuses unless the actor's organization has the `auditStream` entitlement. */
function requireEntitled(actor: Actor): void {
	if (!getEntitlements(actor).auditStream) {
		throw new ActionRefusal("entitlement", AUDIT_STREAM_UPSELL, "auditStream");
	}
}

/**
 * The save-time checks of a destination's settings (spec §7.1): its URL is HTTPS and resolves to
 * public addresses only (unless this self-managed instance allows private ones); an S3 destination
 * needs this instance's OIDC issuer. A failure is a `conflict` refusal naming the problem.
 */
export async function checkDestinationConfig(config: AuditStreamConfig): Promise<void> {
	if (config.kind === "s3") {
		if (!oidcIssuerConfigured()) {
			throw new ActionRefusal(
				"conflict",
				"This instance has no OIDC issuer, so it cannot assume an AWS role. Ask its operator to configure one.",
			);
		}
		return;
	}
	// Datadog's intake is a fixed Datadog host chosen from a list; only a URL the owner typed is checked.
	if (config.kind === "datadog") return;
	if (privateDestinationsAllowed()) return;
	try {
		await assertSafeUrl(config.url);
	} catch (err) {
		if (err instanceof SsrfError) {
			throw new ActionRefusal("conflict", `That address cannot be used: ${err.message}`);
		}
		throw err;
	}
}

/** The sealed form of a plaintext secret, or null for a keyless kind. */
function sealed(secret: string | undefined): ReturnType<typeof encryptSecret> | null {
	return secret === undefined ? null : encryptSecret({ [AUDIT_STREAM_SECRET_FIELD]: secret });
}

/** Creates a destination in the actor's organization. Streaming starts now, with no backfill (Q25). */
export async function createAuditStreamDestinationAs(
	actor: Actor,
	input: { name: string; config: AuditStreamConfig; secret?: string },
): Promise<AuditStreamDestinationView> {
	requireEntitled(actor);
	await checkDestinationConfig(input.config);
	const db = getServiceDb();
	const id = await db.transaction(async (tx) => {
		// One count-then-insert at a time per organization, so two saves cannot both be the third.
		await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`audit_stream:${actor.orgId}`}))`);
		const [{ n } = { n: 0 }] = await tx
			.select({ n: count() })
			.from(auditStreamDestination)
			.where(eq(auditStreamDestination.org_id, actor.orgId));
		if (n >= AUDIT_STREAM_MAX_DESTINATIONS) {
			throw new ActionRefusal(
				"conflict",
				`An organization can have at most ${AUDIT_STREAM_MAX_DESTINATIONS} audit-stream destinations. Remove one first.`,
			);
		}
		const [row] = await tx
			.insert(auditStreamDestination)
			.values({
				org_id: actor.orgId,
				name: input.name,
				kind: input.config.kind,
				config: input.config,
				secret: sealed(input.secret),
				created_by: actor.userId,
			})
			.returning({ id: auditStreamDestination.id });
		if (!row) throw new Error("audit-stream: the insert returned no row");
		return row.id;
	});
	recordActivity(actor, "audit_stream.created", { type: RESOURCE, id }, { resourceName: input.name });
	return ownedDestination(actor.orgId, id);
}

/**
 * Edits a destination of the actor's organization. Fields left out are kept, and so is the secret
 * unless a new one is given. Every edit re-validates the destination: it becomes `active` with its
 * failure count cleared and is tried again at once, from its cursor (Q29).
 */
export async function updateAuditStreamDestinationAs(
	actor: Actor,
	input: { id: string; name?: string; config?: AuditStreamConfig; secret?: string },
): Promise<AuditStreamDestinationView> {
	requireEntitled(actor);
	const current = await ownedDestination(actor.orgId, input.id);
	const config = input.config ?? current.config;
	if (config.kind !== current.kind) {
		throw new ActionRefusal("conflict", "A destination's kind cannot change. Create a new destination instead.");
	}
	if (current.kind !== "s3" && input.secret === undefined && !current.hasSecret) {
		throw new ActionRefusal("conflict", "Enter the destination's secret.");
	}
	await checkDestinationConfig(config);
	await revalidate(actor.orgId, input.id, {
		...(input.name !== undefined ? { name: input.name } : {}),
		config,
		...(input.secret !== undefined ? { secret: sealed(input.secret) } : {}),
	});
	recordActivity(actor, "audit_stream.updated", { type: RESOURCE, id: input.id }, {
		resourceName: input.name ?? current.name,
		reason: input.secret !== undefined ? "secret replaced" : undefined,
	});
	return ownedDestination(actor.orgId, input.id);
}

/**
 * Re-validates a destination without changing it — what an owner does once the receiving end is
 * fixed. Its settings are checked again; it becomes `active` and is tried at once (Q29).
 */
export async function revalidateAuditStreamDestinationAs(
	actor: Actor,
	id: string,
): Promise<AuditStreamDestinationView> {
	requireEntitled(actor);
	const current = await ownedDestination(actor.orgId, id);
	await checkDestinationConfig(current.config);
	await revalidate(actor.orgId, id, {});
	recordActivity(actor, "audit_stream.revalidated", { type: RESOURCE, id }, {
		resourceName: current.name,
		reason: current.state === "active" ? undefined : `${current.state} → active`,
	});
	return ownedDestination(actor.orgId, id);
}

/** Writes an owner's change and puts the destination back to `active`, due now. */
async function revalidate(
	orgId: string,
	id: string,
	change: { name?: string; config?: AuditStreamConfig; secret?: ReturnType<typeof encryptSecret> | null },
): Promise<void> {
	await getServiceDb()
		.update(auditStreamDestination)
		.set({
			...change,
			state: "active",
			consecutive_failures: 0,
			last_error: null,
			// Due now. Changing `updated_at` also ends any claim in flight: the worker's end-of-claim
			// write is conditional on it, so an edit is never overwritten by the old settings' result.
			next_attempt_at: sql`now()`,
			state_changed_at: sql`case when ${auditStreamDestination.state} <> 'active' then now() else ${auditStreamDestination.state_changed_at} end`,
			updated_at: sql`clock_timestamp()`,
		})
		.where(and(eq(auditStreamDestination.id, id), eq(auditStreamDestination.org_id, orgId)));
}

/**
 * Pauses or resumes a destination. Resuming continues from its cursor — events written while it was
 * paused are sent, for as long as the activity log keeps them (Q26) — and needs the entitlement;
 * pausing never does.
 */
export async function setAuditStreamDestinationEnabledAs(
	actor: Actor,
	input: { id: string; enabled: boolean },
): Promise<AuditStreamDestinationView> {
	if (input.enabled) requireEntitled(actor);
	const current = await ownedDestination(actor.orgId, input.id);
	if (current.enabled !== input.enabled) {
		await getServiceDb()
			.update(auditStreamDestination)
			.set({
				enabled: input.enabled,
				next_attempt_at: input.enabled ? sql`now()` : null,
				updated_at: sql`clock_timestamp()`,
			})
			.where(and(eq(auditStreamDestination.id, input.id), eq(auditStreamDestination.org_id, actor.orgId)));
		recordActivity(
			actor,
			input.enabled ? "audit_stream.resumed" : "audit_stream.paused",
			{ type: RESOURCE, id: input.id },
			{ resourceName: current.name },
		);
	}
	return ownedDestination(actor.orgId, input.id);
}

/** Deletes a destination of the actor's organization, with its sealed secret. Always allowed. */
export async function deleteAuditStreamDestinationAs(actor: Actor, id: string): Promise<{ id: string }> {
	const current = await ownedDestination(actor.orgId, id);
	await getServiceDb()
		.delete(auditStreamDestination)
		.where(and(eq(auditStreamDestination.id, id), eq(auditStreamDestination.org_id, actor.orgId)));
	recordActivity(actor, "audit_stream.deleted", { type: RESOURCE, id }, { resourceName: current.name });
	return { id };
}
