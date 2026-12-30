// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The staff incident switch-off (founder ruling, 2026-12-29): staff may switch OFF a feature an
// organization's plan gives it only in an abuse or a security incident, with a recorded reason, the
// organization's owners emailed, and an operator audit-log entry. And the way back: revoking a STAFF
// grant (a switch-off included) early, with its own reason, record and email. A contract grant or an
// experiment grant is not staff's to take away here: a contract is changed by a contract, and an
// experiment ends by being stopped (./experiments.ts), which revokes its grants together.
//
// WHAT IS REFUSED, before anything is written:
//   - a feature the ledger does not route (./routed.ts): a protected feature (sign-in, offboarding,
//     audit, access revocation) never; a feature with a reader outside the resolver not yet, because
//     the switch-off would hide some screens and leave the feature working;
//   - a blank reason, a blank owner notice, an end that is not in the future;
//   - an organization that does not exist, and a feature already switched off for it for at least as
//     long as asked (a request reaching further is a renewal, and is recorded);
//   - a switch-off of bring-your-own runners with no end, or one more than 7 days ahead
//     (`END_REQUIRED`): it holds teardown too, so it must end by itself unless staff renew it;
//   - revoking a grant that is not staff's.
// The database refuses the same shapes again (lib/db/schema/entitlement-grant.ts), so a caller that
// skipped this module still cannot record one.
//
// TWO TEXTS. `reason` is staff's record: it goes to the grant and the operator log, never to the
// customer. `ownerNotice` is what the owners are told, written for them. An incident's internal detail
// (an attacker's address, a ticket) must not reach a customer's mailbox by default.
//
// THE RECORD (@repo/platform/audit's discipline). An `attempt` row is COMMITTED to `platform_audit`
// before the act, so every attempt is on record, a refused or failed one included. The act runs in
// its own transaction; then a `result` row says `ok`, or `error` with the refusal (`refused:
// already_off`) or the failure. A switch-off therefore never exists without the record of who asked
// for it. The owners are emailed after the commit (a mail outage must not undo a security response),
// and how many were reached is written to the operator log as a third row, so a switch-off nobody
// was told about is visible there.
//
// The service role writes; the organization id comes from the staff app's request, validated as a
// UUID and checked to exist. The acting staff member is the verified Access email, never the body.

import { withPlatformAudit } from "@repo/platform/audit";
import { currentPlanCatalogVersion, FEATURES } from "@repo/plan-catalog";
import { and, desc, eq, gt, isNull, lte, or } from "drizzle-orm";
import { z } from "zod";
import { getServiceDb, type Tx } from "@/lib/db";
import {
	type EntitlementGrant,
	entitlementGrant,
	organization,
	organizationBilling,
	platformAudit,
} from "@/lib/db/schema";
import { ENTITLEMENT_INCIDENT_KINDS, type EntitlementIncidentKind } from "@/lib/db/schema/entitlement-grant";
import { log } from "@/lib/observability/log";
import { LEDGER_SWITCH_KEYS, type LedgerSwitchKey } from "./routed";

/** The operator-log actions this module writes. */
export const ENTITLEMENT_AUDIT_ACTIONS = {
	switchOff: "entitlement_switch_off",
	revoke: "entitlement_grant_revoke",
	notice: "entitlement_owner_notice",
} as const;

/** What staff send to switch a feature off. */
export const switchOffInput = z.object({
	organizationId: z.uuid(),
	featureKey: z.enum(LEDGER_SWITCH_KEYS),
	incident: z.enum(ENTITLEMENT_INCIDENT_KINDS),
	/** Staff's record of why: the grant and the operator log. Never sent to the customer. */
	reason: z.string().trim().min(10).max(2000),
	/** What the organization's owners are told, in words written for them. */
	ownerNotice: z.string().trim().min(10).max(1000),
	/** When the switch-off ends by itself; absent, it lasts until revoked. */
	until: z.iso.datetime().optional(),
});

/** A validated switch-off request. */
export type SwitchOffInput = z.infer<typeof switchOffInput>;

/** What staff send to end a grant early. */
export const revokeGrantInput = z.object({
	grantId: z.uuid(),
	reason: z.string().trim().min(10).max(2000),
	/** What the owners are told when a switch-off ends; required only for a switch-off. */
	ownerNotice: z.string().trim().min(10).max(1000).optional(),
});

/** A validated revocation request. */
export type RevokeGrantInput = z.infer<typeof revokeGrantInput>;

/**
 * Why a switch-off was refused. `until_required` / `until_too_far`: a switch-off of a feature with an
 * {@link END_REQUIRED} bound needs an end within it (a new call renews it).
 */
export type SwitchOffRefusal = "org_not_found" | "already_off" | "until_not_future" | "until_required" | "until_too_far";

/**
 * What a switch-off did. `limits` says, for the operator, what the switch-off does NOT do, so nobody
 * reads it as more than it is.
 */
export type SwitchOffResult =
	| { ok: true; grant: EntitlementGrant; ownersEmailed: number; limits: readonly string[] }
	| { ok: false; reason: SwitchOffRefusal };

/** One day, in milliseconds. */
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * The features whose switch-off must end by itself, and the longest it may last before staff renew it
 * with a new call. A switch-off of bring-your-own runners holds TEARDOWN too (a compromised runner must
 * not act), so the customer cannot destroy what their cloud bills them for while it lasts: it can
 * never be left open by being forgotten.
 */
export const END_REQUIRED: Partial<Record<LedgerSwitchKey, number>> = { byoRunners: 7 * DAY_MS };

/**
 * What the owners must be told, in plain words, about what a switch-off of each feature stops, beyond
 * staff's own notice. Written per routed feature, so routing another one does not compile until it is.
 */
const CONSEQUENCE: Record<LedgerSwitchKey, string> = {
	teams: "Team management is unavailable while it is off.",
	alerting: "Alerts are not sent to your destinations while it is off; your rules and destinations are kept.",
	byoRunners:
		"Deploys AND teardowns on your own runners are paused until we lift this. Anything already deployed keeps running in your cloud account, and your cloud provider keeps billing you for it. Jobs that only your own runners can run stay queued and start when we lift the pause; jobs already running finish.",
};

/** What a switch-off of each feature does NOT do, for the operator's response. */
const LIMITS: Record<LedgerSwitchKey, readonly string[]> = {
	teams: [],
	alerting: [],
	byoRunners: [
		"Runner tokens stay valid: the organization's runners stay authenticated and finish the jobs they already claimed. Drain or deregister a compromised runner separately.",
		"Teardown on the organization's own runners is held too; the organization's cloud resources keep running and billing until the switch-off ends.",
	],
};

/** Why a revocation was refused. `not_staff_grant`: a contract or experiment grant (see the header). */
export type RevokeRefusal = "not_found" | "already_revoked" | "notice_required" | "not_staff_grant";

/**
 * What a revocation did. `ownersEmailed` is null when nobody was told: the grant was not a switch-off,
 * or another switch-off of the same feature is still in force (`stillOff` lists those grants' ids, so
 * the operator knows the feature is still off and the owners were not told it is back).
 */
export type RevokeResult =
	| { ok: true; grant: EntitlementGrant; ownersEmailed: number | null; stillOff: readonly string[] }
	| { ok: false; reason: RevokeRefusal };

/** How the owners are emailed: `emailOrgOwners` (lib/enterprise.ts) in production, a stand-in in tests. */
export type OwnerMailer = (organizationId: string, notice: { title: string; summary: string; link?: string }) => Promise<number>;

/** The production mailer, imported when first used so loading this file loads no email module. */
const emailOwners: OwnerMailer = async (organizationId, notice) => (await import("@/lib/enterprise")).emailOrgOwners(organizationId, notice);

/** The feature's name as the owners read it: the registry's one-line description. */
function featureLabel(key: LedgerSwitchKey): string {
	return FEATURES[key].description;
}

/** The organization's billing settings page, where its plan and what it includes are shown. */
function billingPath(slug: string | null, orgId: string): string {
	return `/${slug ?? orgId}/~/settings/billing`;
}

/** The organization's slug, or undefined when it does not exist. */
async function orgSlug(tx: Tx, orgId: string): Promise<{ slug: string | null } | undefined> {
	const [row] = await tx.select({ slug: organization.slug }).from(organization).where(eq(organization.id, orgId)).limit(1);
	return row;
}

/** The plan line the organization's billing row names (Hobby when it has none), at the version on sale now. */
async function catalogOf(tx: Tx, orgId: string): Promise<{ line: string; version: string }> {
	const [row] = await tx
		.select({ plan: organizationBilling.plan })
		.from(organizationBilling)
		.where(eq(organizationBilling.organizationId, orgId))
		.limit(1);
	const line = row?.plan ?? "community";
	return { line, version: currentPlanCatalogVersion(line).version };
}

/** Writes the owner-notice act to the operator log; a failure here is logged, never thrown. */
async function recordNotice(actor: string, orgId: string, grantId: string, sent: number | "failed"): Promise<void> {
	try {
		await getServiceDb()
			.insert(platformAudit)
			.values({
				actorEmail: actor,
				action: ENTITLEMENT_AUDIT_ACTIONS.notice,
				targetOrgId: orgId,
				reason: `Owners told about entitlement grant ${grantId}`,
				input: { grantId },
				phase: "result",
				outcome: sent === "failed" || sent === 0 ? "error" : "ok",
				detail: sent === "failed" ? "the owner email could not be sent" : `${sent} owner(s) emailed`,
			});
	} catch (err) {
		log.error("[entitlements] could not record the owner notice", { err, org_id: orgId, grant_id: grantId });
	}
}

/** Emails the owners and records how many were reached. Never throws: the act it reports has committed. */
async function tellOwners(
	mailer: OwnerMailer,
	actor: string,
	orgId: string,
	grantId: string,
	notice: { title: string; summary: string; link: string },
): Promise<number> {
	let sent: number | "failed";
	try {
		sent = await mailer(orgId, notice);
	} catch (err) {
		log.error("[entitlements] could not email the owners", { err, org_id: orgId, grant_id: grantId });
		sent = "failed";
	}
	await recordNotice(actor, orgId, grantId, sent);
	return sent === "failed" ? 0 : sent;
}

/** The incident kind in the owners' words. */
const INCIDENT_WORDS: Record<EntitlementIncidentKind, string> = {
	abuse: "an abuse incident",
	security: "a security incident",
};

/** A refusal carried through `withPlatformAudit` so its `result` row records it, then unwrapped. */
class AuditedRefusal<R> extends Error {
	readonly result: R;
	constructor(reason: string, result: R) {
		super(`refused: ${reason}`);
		this.name = "AuditedRefusal";
		this.result = result;
	}
}

/**
 * Runs `run` between a committed `attempt` row and a `result` row in `platform_audit`, both on their
 * own connection so neither rolls back with the act. An answer `refusalOf` names a reason for is
 * recorded as `error` with `refused: <reason>` and answered; a failure is recorded and rethrown.
 */
async function audited<R>(
	entry: Parameters<typeof withPlatformAudit>[1],
	run: () => Promise<R>,
	refusalOf: (answer: R) => string | null,
): Promise<R> {
	try {
		return await withPlatformAudit(
			(row) => getServiceDb().insert(platformAudit).values(row),
			entry,
			async () => {
				const out = await run();
				const refused = refusalOf(out);
				if (refused !== null) throw new AuditedRefusal(refused, out);
				return out;
			},
		);
	} catch (err) {
		if (err instanceof AuditedRefusal) return err.result;
		throw err;
	}
}

/**
 * Switches `input.featureKey` off for `input.organizationId`, by the staff member `actor`, at `now`:
 * the committed attempt row, the grant in its own transaction, the result row, then the owners' email. Answers the grant
 * and how many owners were reached (0 is answered, not thrown: staff must then reach them another way).
 */
export async function switchOffFeature(
	input: SwitchOffInput,
	actor: string,
	now: Date,
	mailer: OwnerMailer = emailOwners,
): Promise<SwitchOffResult> {
	const until = input.until ? new Date(input.until) : null;
	type Done = { ok: true; grant: EntitlementGrant; slug: string | null } | { ok: false; reason: SwitchOffRefusal };
	const done = await audited<Done>(
		{
			actor,
			action: ENTITLEMENT_AUDIT_ACTIONS.switchOff,
			orgId: input.organizationId,
			reason: input.reason,
			input: { featureKey: input.featureKey, incident: input.incident, termEnd: until?.toISOString() ?? null },
		},
		async () => {
			if (until && until.getTime() <= now.getTime()) return { ok: false, reason: "until_not_future" };
			const bound = END_REQUIRED[input.featureKey];
			if (bound !== undefined) {
				if (!until) return { ok: false, reason: "until_required" };
				if (until.getTime() - now.getTime() > bound) return { ok: false, reason: "until_too_far" };
			}
			return getServiceDb().transaction(async (tx): Promise<Done> => {
				const org = await orgSlug(tx, input.organizationId);
				if (!org) return { ok: false, reason: "org_not_found" };
				const live = await tx
					.select({ id: entitlementGrant.id, validUntil: entitlementGrant.validUntil })
					.from(entitlementGrant)
					.where(
						and(
							eq(entitlementGrant.organizationId, input.organizationId),
							eq(entitlementGrant.featureKey, input.featureKey),
							eq(entitlementGrant.effect, "disable"),
							isNull(entitlementGrant.revokedAt),
						),
					);
				// Already off for at least as long as asked: nothing to add. A request reaching further than
				// every live switch-off is a RENEWAL and is recorded (an overlap is harmless: a switch-off is
				// a switch-off, however many say so), which is how a bounded switch-off is extended.
				const covers = (g: { validUntil: Date | null }) =>
					g.validUntil === null ? true : until !== null && g.validUntil.getTime() >= until.getTime();
				const inForce = live.filter((g) => g.validUntil === null || g.validUntil.getTime() > now.getTime());
				if (inForce.some(covers)) return { ok: false, reason: "already_off" };
				const catalog = await catalogOf(tx, input.organizationId);
				const [grant] = await tx
					.insert(entitlementGrant)
					.values({
						organizationId: input.organizationId,
						featureKey: input.featureKey,
						effect: "disable",
						source: "staff",
						incident: input.incident,
						catalogLine: catalog.line,
						catalogVersion: catalog.version,
						validFrom: now,
						validUntil: until,
						reason: input.reason,
						createdBy: actor,
						createdAt: now,
					})
					.returning();
				return { ok: true, grant, slug: org.slug };
			});
		},
		(d) => (d.ok ? null : d.reason),
	);
	if (!done.ok) return done;

	await forgetCachedAnswers(input.organizationId, input.featureKey);
	const ownersEmailed = await tellOwners(mailer, actor, input.organizationId, done.grant.id, {
		title: `${featureLabel(input.featureKey)} was switched off`,
		summary: `We switched this feature off for your organization because of ${INCIDENT_WORDS[input.incident]}. ${CONSEQUENCE[input.featureKey]} ${input.ownerNotice}${
			until ? ` It switches back on by itself on ${until.toISOString().slice(0, 10)}.` : " It stays off until we switch it back on."
		} Reply to this email if you have questions.`,
		link: billingPath(done.slug, input.organizationId),
	});
	return { ok: true, grant: done.grant, ownersEmailed, limits: LIMITS[input.featureKey] };
}

/**
 * Ends STAFF grant `input.grantId` early, by `actor`, at `now`, between its operator-log attempt and
 * result rows (a contract or experiment grant is refused: see the header). Ending a switch-off emails the owners that the feature is back (so `ownerNotice` is
 * required for one); ending a staff enable tells nobody, as the grant itself told nobody.
 */
export async function revokeLedgerGrant(
	input: RevokeGrantInput,
	actor: string,
	now: Date,
	mailer: OwnerMailer = emailOwners,
): Promise<RevokeResult> {
	type Done =
		| { ok: true; grant: EntitlementGrant; slug: string | null; stillOff: string[] }
		| { ok: false; reason: RevokeRefusal };
	// The audit row names the grant's organization when the grant exists; it is read once, outside the act.
	const [target] = await getServiceDb()
		.select({ organizationId: entitlementGrant.organizationId, featureKey: entitlementGrant.featureKey })
		.from(entitlementGrant)
		.where(eq(entitlementGrant.id, input.grantId))
		.limit(1);
	const done = await audited<Done>(
		{
			actor,
			action: ENTITLEMENT_AUDIT_ACTIONS.revoke,
			orgId: target?.organizationId ?? null,
			reason: input.reason,
			input: { grantId: input.grantId, featureKey: target?.featureKey },
		},
		() =>
			getServiceDb().transaction(async (tx): Promise<Done> => {
				const [existing] = await tx.select().from(entitlementGrant).where(eq(entitlementGrant.id, input.grantId)).limit(1);
				if (!existing) return { ok: false, reason: "not_found" };
				if (existing.revokedAt) return { ok: false, reason: "already_revoked" };
				if (existing.source !== "staff") return { ok: false, reason: "not_staff_grant" };
				if (existing.effect === "disable" && !input.ownerNotice) return { ok: false, reason: "notice_required" };
				const [row] = await tx
					.update(entitlementGrant)
					.set({ revokedAt: now, revokedBy: actor, revokedReason: input.reason })
					.where(and(eq(entitlementGrant.id, existing.id), isNull(entitlementGrant.revokedAt)))
					.returning();
				if (!row) return { ok: false, reason: "already_revoked" };
				// Another switch-off of the same feature still in force (a renewal overlaps the one it
				// renews): read in this transaction, after the revocation, so the answer is this act's.
				const others =
					row.effect === "disable"
						? await tx
								.select({ id: entitlementGrant.id })
								.from(entitlementGrant)
								.where(
									and(
										eq(entitlementGrant.organizationId, row.organizationId),
										eq(entitlementGrant.featureKey, row.featureKey),
										eq(entitlementGrant.effect, "disable"),
										isNull(entitlementGrant.revokedAt),
										lte(entitlementGrant.validFrom, now),
										or(isNull(entitlementGrant.validUntil), gt(entitlementGrant.validUntil, now)),
									),
								)
						: [];
				const org = await orgSlug(tx, existing.organizationId);
				return { ok: true, grant: row, slug: org?.slug ?? null, stillOff: others.map((o) => o.id) };
			}),
		(d) => (d.ok ? null : d.reason),
	);
	if (!done.ok) return done;

	await forgetCachedAnswers(done.grant.organizationId, done.grant.featureKey);
	// "Back on" is said only when it is true: no other switch-off of the feature is still in force.
	if (done.grant.effect !== "disable" || !input.ownerNotice || done.stillOff.length > 0) {
		return { ok: true, grant: done.grant, ownersEmailed: null, stillOff: done.stillOff };
	}
	const label = isLedgerSwitchKey(done.grant.featureKey) ? featureLabel(done.grant.featureKey) : done.grant.featureKey;
	const ownersEmailed = await tellOwners(mailer, actor, done.grant.organizationId, done.grant.id, {
		title: `${label} is switched back on`,
		summary: `The feature we switched off for your organization is available again. ${input.ownerNotice}`,
		link: billingPath(done.slug, done.grant.organizationId),
	});
	return { ok: true, grant: done.grant, ownersEmailed, stillOff: [] };
}

/** Every grant of `orgId`, revoked and ended ones included, newest first. At most 500: an organization has few. */
export async function listOrgGrants(orgId: string): Promise<EntitlementGrant[]> {
	return getServiceDb()
		.select()
		.from(entitlementGrant)
		.where(eq(entitlementGrant.organizationId, orgId))
		.orderBy(desc(entitlementGrant.createdAt), desc(entitlementGrant.id))
		.limit(500);
}

/** Whether `key` is a switch the ledger routes. */
function isLedgerSwitchKey(key: string): key is LedgerSwitchKey {
	return LEDGER_SWITCH_KEYS.some((k) => k === key);
}

/**
 * What each routed feature's readers cache in this process, and how to drop it, so the change applies on
 * the organization's next request here. Written out per routed feature (a `Record` over
 * `LedgerSwitchKey`), so routing another feature does not compile until its caches are named:
 *   teams     no cache: `canOrgCreateTeams` and the pages resolve per request;
 *   alerting  the alert delivery gate keeps a 60-second answer per organization (lib/alerts/plan-gate.ts);
 *   byoRunners no cache: the job claim reads the ledger in SQL on every claim (programmables.sql).
 * Other console processes see the change within those windows. Entitlements themselves are resolved
 * fresh on every request (lib/auth/scope.ts), and no other reader caches them.
 */
const CACHE_FLUSH: Record<LedgerSwitchKey, (orgId: string) => Promise<void>> = {
	teams: async () => {},
	byoRunners: async () => {},
	alerting: async (orgId) => (await import("@/lib/alerts/plan-gate")).forgetPlanGate(orgId),
};

/** Drops this process's cached answers about `featureKey` for `orgId`. */
async function forgetCachedAnswers(orgId: string, featureKey: string): Promise<void> {
	if (isLedgerSwitchKey(featureKey)) await CACHE_FLUSH[featureKey](orgId);
}
