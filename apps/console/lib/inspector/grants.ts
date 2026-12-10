// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Inspector grants (#9136; Наредба Н-18, чл. 52с, ал. 3). A platform admin records a grant naming
// the inspector, the requesting authority, the authority's reference and an expiry; the grant opens
// the read views (lib/inspector/views.ts) to that inspector until it expires or an admin revokes it.
//
// TIME. Whether a grant is open is decided by {@link grantStateAt} against a clock the caller passes,
// never by a value written when the grant ends: nothing sweeps an expired grant, the read simply
// stops being admitted. The routes pass `new Date()`; the tests pass a fixed instant.
//
// WHO IS AN INSPECTOR. Any email that has EVER held a grant and is not a platform admin. An expired
// or revoked grant does not hand its holder back an ordinary staff role: the platform guard
// (lib/inspector/guard.ts) keeps refusing them everything outside the read views, and the views
// refuse them once no grant is open.

import { and, desc, eq, isNull } from "drizzle-orm";
import { z } from "zod";
import { getServiceDb } from "@/lib/db";
import { type InspectorGrant, inspectorGrant, platformAudit } from "@/lib/db/schema";

/** The longest a single grant may run. A longer procedure is a second grant, recorded with its own reference. */
export const INSPECTOR_GRANT_MAX_DAYS = 90;

const DAY_MS = 86_400_000;

/** Where a grant stands at an instant. */
export type GrantState = "active" | "expired" | "revoked";

/** Where `grant` stands at `now`. Revocation wins over expiry: it is the more specific fact. */
export function grantStateAt(grant: Pick<InspectorGrant, "expiresAt" | "revokedAt">, now: Date): GrantState {
	if (grant.revokedAt !== null && grant.revokedAt.getTime() <= now.getTime()) return "revoked";
	if (grant.expiresAt.getTime() <= now.getTime()) return "expired";
	return "active";
}

/** The open grant among `grants` at `now` — the one that runs longest — or null when none is open. */
export function openGrantAt<G extends Pick<InspectorGrant, "expiresAt" | "revokedAt">>(grants: readonly G[], now: Date): G | null {
	let best: G | null = null;
	for (const g of grants) {
		if (grantStateAt(g, now) !== "active") continue;
		if (best === null || g.expiresAt.getTime() > best.expiresAt.getTime()) best = g;
	}
	return best;
}

/** A non-empty, trimmed line of text of at most `max` characters. */
function named(what: string, max: number) {
	return z
		.string({ error: `${what} is required` })
		.trim()
		.min(1, `${what} is required`)
		.max(max, `${what} is at most ${max} characters`);
}

/**
 * The body of a new grant, checked against `now`. Every field is required: a grant without a named
 * person, an authority, the authority's reference or an expiry is refused. The expiry must be in
 * the future and at most {@link INSPECTOR_GRANT_MAX_DAYS} days away.
 */
export function grantInputSchema(now: Date) {
	return z
		.object({
			email: z
				.string({ error: "email is required" })
				.trim()
				.toLowerCase()
				.pipe(z.email("email must be the inspector's email address")),
			personName: named("personName", 200),
			authority: named("authority", 200),
			authorityReference: named("authorityReference", 200),
			expiresAt: z.iso.datetime({ offset: true, error: "expiresAt is required, as an ISO 8601 instant" }).transform((s) => new Date(s)),
		})
		.strict()
		.refine((b) => b.expiresAt.getTime() > now.getTime(), { message: "expiresAt must be in the future", path: ["expiresAt"] })
		.refine((b) => b.expiresAt.getTime() <= now.getTime() + INSPECTOR_GRANT_MAX_DAYS * DAY_MS, {
			message: `expiresAt is at most ${INSPECTOR_GRANT_MAX_DAYS} days away`,
			path: ["expiresAt"],
		});
}

/** A grant body as {@link grantInputSchema} delivers it. */
export type GrantInput = z.output<ReturnType<typeof grantInputSchema>>;

/** A grant as the staff app reads it, with its state at the instant it was read. */
export interface GrantView {
	id: string;
	email: string;
	personName: string;
	authority: string;
	authorityReference: string;
	expiresAt: string;
	grantedBy: string;
	createdAt: string;
	revokedAt: string | null;
	revokedBy: string | null;
	state: GrantState;
}

/** `grant` as the staff app reads it at `now`. */
export function grantView(grant: InspectorGrant, now: Date): GrantView {
	return {
		id: grant.id,
		email: grant.email,
		personName: grant.personName,
		authority: grant.authority,
		authorityReference: grant.authorityReference,
		expiresAt: grant.expiresAt.toISOString(),
		grantedBy: grant.grantedBy,
		createdAt: grant.createdAt.toISOString(),
		revokedAt: grant.revokedAt?.toISOString() ?? null,
		revokedBy: grant.revokedBy,
		state: grantStateAt(grant, now),
	};
}

/** The operator-log actions a grant's life is recorded under. */
const INSPECTOR_AUDIT_ACTIONS = { grant: "grant_inspector", revoke: "revoke_inspector" } as const;

/** The operator-log line describing `grant`. */
function grantDetail(grant: InspectorGrant): string {
	return `inspector grant ${grant.id} for ${grant.personName} <${grant.email}>, ${grant.authority} ref. ${grant.authorityReference}, until ${grant.expiresAt.toISOString()}`;
}

/**
 * Records a grant made by the admin `grantedBy`, created at `now`, and its operator-log row in the
 * same transaction, so a grant never exists without the record of who made it.
 */
export async function createGrant(input: GrantInput, grantedBy: string, now: Date): Promise<InspectorGrant> {
	return getServiceDb().transaction(async (tx) => {
		const [row] = await tx
			.insert(inspectorGrant)
			.values({ ...input, grantedBy, createdAt: now })
			.returning();
		await tx.insert(platformAudit).values({
			actorEmail: grantedBy,
			action: INSPECTOR_AUDIT_ACTIONS.grant,
			targetOrgId: null,
			reason: `${input.authority} ref. ${input.authorityReference}`,
			phase: "result",
			outcome: "ok",
			detail: grantDetail(row),
		});
		return row;
	});
}

/** Every grant, newest first. Grants are few: one per control procedure. */
export async function listGrants(): Promise<InspectorGrant[]> {
	return getServiceDb().select().from(inspectorGrant).orderBy(desc(inspectorGrant.createdAt));
}

/** What a revocation did. */
export type RevokeResult = { ok: true; grant: InspectorGrant } | { ok: false; reason: "not_found" | "already_revoked" };

/**
 * Ends grant `id` at `now`, by the admin `revokedBy`, with its operator-log row in the same
 * transaction. A grant is revoked at most once.
 */
export async function revokeGrant(id: string, revokedBy: string, now: Date): Promise<RevokeResult> {
	return getServiceDb().transaction(async (tx): Promise<RevokeResult> => {
		const [row] = await tx
			.update(inspectorGrant)
			.set({ revokedAt: now, revokedBy })
			.where(and(eq(inspectorGrant.id, id), isNull(inspectorGrant.revokedAt)))
			.returning();
		if (!row) {
			const [existing] = await tx.select({ id: inspectorGrant.id }).from(inspectorGrant).where(eq(inspectorGrant.id, id)).limit(1);
			return { ok: false, reason: existing ? "already_revoked" : "not_found" };
		}
		await tx.insert(platformAudit).values({
			actorEmail: revokedBy,
			action: INSPECTOR_AUDIT_ACTIONS.revoke,
			targetOrgId: null,
			reason: `${row.authority} ref. ${row.authorityReference}`,
			phase: "result",
			outcome: "ok",
			detail: grantDetail(row),
		});
		return { ok: true, grant: row };
	});
}

/** Every grant `email` has held, open or not. */
export async function grantsForEmail(email: string): Promise<InspectorGrant[]> {
	return getServiceDb()
		.select()
		.from(inspectorGrant)
		.where(eq(inspectorGrant.email, email.trim().toLowerCase()));
}

/** Whether `email` has ever held a grant — which makes it an inspector for good (see the header). */
export async function hasEverHeldGrant(email: string): Promise<boolean> {
	const [row] = await getServiceDb()
		.select({ id: inspectorGrant.id })
		.from(inspectorGrant)
		.where(eq(inspectorGrant.email, email.trim().toLowerCase()))
		.limit(1);
	return row !== undefined;
}
