// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Redeeming a code (#7984): a staff gift (`GIFT-…`) or a guest pass (`PASS-…`), for the redeeming
// person's organization. The caller (app/server/actions/gifts.ts) has established WHO and WHICH
// organization — a signed-in person in a browser session, an owner or admin of the active
// organization; this file decides whether the code may be spent there and spends it.
//
// KIND REFUSALS LEAVE THE CODE UNSPENT: an org on Enterprise (gifts and passes are Pro only), an org
// that already pays for Pro (until the provider can defer its renewal, #8018), a pass
// for an org whose gift is running, and every check below throw inside the transaction, so the code
// is still redeemable — by another org, or later.
//
// ONE TRANSACTION. The code is read `FOR UPDATE`, every check is made, the plan time is applied
// (lib/gifts/apply.ts, under the org's billing-row lock) and the code is marked redeemed — all or
// nothing. Two people redeeming one code at once: the second blocks on the row lock and then finds it
// redeemed. A refusal anywhere rolls everything back, the code included, so a refused redemption
// never spends a code.
//
// THE CHECKS, beyond the code itself being issued and unexpired:
//   · attempts are rate-limited per person (`REDEEM_ATTEMPTS_PER_HOUR`), counted before the code is
//     even parsed, so guessing is bounded on top of the 100-bit code space;
//   · a staff gift is not redeemable by the staff member who created it (by verified email);
//   · a guest pass:
//       – only by a person NEW to paying: no organization they belong to (the target included) has
//         ever had a paid subscription — gifts and Early Access grants do not count as paid
//         (`anyOrgHasEverPaid`);
//       – never into the sending organization, nor by anyone who is a member of it;
//       – once per person, EVER, by a durable record keyed on a keyed hash of the normalised email
//         (`guest_pass_redeemer`) — not a cookie, and not the account id, so a new account with the
//         same address is the same person. A record under the key's older shape counts too
//         (lib/gifts/codes.ts `personKeys`, #8084);
//       – only by a person whose email is verified, since the email is what makes them one person.
//
// After the transaction, a credit that needs a provider-side deferral asks for it
// (lib/gifts/provider-deferral.ts). Unreachable while `PROVIDER_DEFERRAL_AVAILABLE` is false: the
// decision refuses a paid-Pro org first, so no `renewal_deferred` credit is made.

import { and, eq, gt, inArray, isNotNull, or } from "drizzle-orm";
import { getAuthConfig } from "@/lib/config/auth";
import { getServiceDb, type Tx } from "@/lib/db";
import {
	guestPass,
	guestPassRedeemer,
	invoice,
	member,
	organizationBilling,
	paddleTransaction,
	planCredit,
	planCreditEvent,
	planGift,
} from "@/lib/db/schema";
import type { GiftPlan, PlanCreditMode, ProviderDeferralState } from "@/lib/db/schema/plan-gifts";
import { checkRateLimit } from "@/lib/rate-limit";
import { log } from "@/lib/observability/log";
import { type AppliedCredit, applyCreditOnTx, CreditRefusal, deferralProvider, recordPendingDeferral } from "./apply";
import { codeHash, parseCode, personKeys } from "./codes";
import { GIFT_MONTH_DAYS, GUEST_PASS_DAYS, GUEST_PASS_PLAN, REDEEM_ATTEMPTS_PER_HOUR } from "./constants";
import { deferProviderRenewal } from "./provider-deferral";

/** Why a redemption was refused. A closed set, so the UI branches without parsing prose. */
export type RedeemRefusal =
	| "rate_limited"
	| "invalid_code"
	| "expired"
	| "already_redeemed"
	| "revoked"
	| "self_gift"
	| "own_org_pass"
	| "person_has_paid"
	| "person_already_redeemed"
	| "email_unverified"
	| "open_ended_plan"
	| "org_on_enterprise"
	| "org_pays_for_pro"
	| "org_has_gift"
	| "billing_conflict";

/** What a redemption answers. */
export type RedeemResult =
	| {
			ok: true;
			source: "gift" | "guest_pass";
			plan: GiftPlan;
			applied: PlanCreditMode;
			startsAt: string;
			endsAt: string;
			/** `pending` when the renewal deferral still has to be made at the payment provider. */
			providerDeferral: ProviderDeferralState;
	  }
	| { ok: false; reason: RedeemRefusal };

/** The person and organization a redemption is for, as the caller established them. */
export interface Redeemer {
	userId: string;
	email: string;
	emailVerified: boolean;
	orgId: string;
}

/** A refusal raised inside the transaction so it rolls back. */
class Refused extends Error {
	readonly reason: RedeemRefusal;

	constructor(reason: RedeemRefusal) {
		super(reason);
		this.name = "RedeemRefused";
		this.reason = reason;
	}
}

/**
 * Whether any of `orgIds` has ever had a PAID subscription: a mirrored invoice (one is recorded only
 * once money moved), a paid or completed Paddle transaction that moved money (a kept-Pro checkout's
 * trial transaction completes at zero, #8019, and is not a payment), or a plan or AI subscription on its row
 * in a state that bills (`active` or `past_due` — a trial has not paid). A gift or an Early Access
 * grant is none of these, so neither counts as paid.
 */
export async function anyOrgHasEverPaid(tx: Tx, orgIds: readonly string[]): Promise<boolean> {
	if (orgIds.length === 0) return false;
	const ids = [...orgIds];
	const [inv] = await tx.select({ id: invoice.id }).from(invoice).where(inArray(invoice.organizationId, ids)).limit(1);
	if (inv) return true;
	const [txn] = await tx
		.select({ id: paddleTransaction.id })
		.from(paddleTransaction)
		.where(
			and(
				inArray(paddleTransaction.organizationId, ids),
				inArray(paddleTransaction.status, ["paid", "completed"]),
				gt(paddleTransaction.totalMinor, 0),
			),
		)
		.limit(1);
	if (txn) return true;
	const ob = organizationBilling;
	const [sub] = await tx
		.select({ id: ob.id })
		.from(ob)
		.where(
			and(
				inArray(ob.organizationId, ids),
				or(
					and(
						or(isNotNull(ob.stripeSubscriptionId), isNotNull(ob.paddleSubscriptionId)),
						inArray(ob.status, ["active", "past_due"]),
					),
					and(
						or(isNotNull(ob.aiStripeSubscriptionId), isNotNull(ob.aiPaddleSubscriptionId)),
						inArray(ob.aiSubscriptionStatus, ["active", "past_due"]),
					),
				),
			),
		)
		.limit(1);
	return sub !== undefined;
}

/** Every organization `userId` belongs to (any role, any status). */
async function orgsOf(tx: Tx, userId: string): Promise<string[]> {
	const rows = await tx.select({ orgId: member.organizationId }).from(member).where(eq(member.userId, userId));
	return rows.map((r) => r.orgId);
}

/** Whether `userId` is a member (any role, any status) of `orgId`. */
async function isMemberOf(tx: Tx, orgId: string, userId: string): Promise<boolean> {
	const [row] = await tx
		.select({ id: member.id })
		.from(member)
		.where(and(eq(member.organizationId, orgId), eq(member.userId, userId)))
		.limit(1);
	return row !== undefined;
}

/** Applies a credit, turning a decision's refusal into this file's. */
async function apply(tx: Tx, args: Parameters<typeof applyCreditOnTx>[1]): Promise<AppliedCredit> {
	try {
		return await applyCreditOnTx(tx, args);
	} catch (err) {
		if (err instanceof CreditRefusal) throw new Refused(err.reason);
		throw err;
	}
}

/** Redeems a staff gift on `tx`. */
async function redeemGiftOnTx(tx: Tx, hash: string, who: Redeemer, now: Date): Promise<AppliedCredit> {
	const [gift] = await tx.select().from(planGift).where(eq(planGift.codeHash, hash)).for("update");
	if (!gift) throw new Refused("invalid_code");
	if (gift.status === "redeemed") throw new Refused("already_redeemed");
	if (gift.status === "revoked") throw new Refused("revoked");
	if (gift.expiresAt.getTime() <= now.getTime()) throw new Refused("expired");
	if (gift.createdByEmail.trim().toLowerCase() === who.email.trim().toLowerCase()) throw new Refused("self_gift");

	const applied = await apply(tx, {
		orgId: who.orgId,
		userId: who.userId,
		credit: { plan: gift.plan, termDays: gift.termMonths * GIFT_MONTH_DAYS, seats: gift.seats, source: "gift" },
		now,
	});
	const marked = await tx
		.update(planGift)
		.set({ status: "redeemed", redeemedAt: now, redeemedByUserId: who.userId, redeemedOrgId: who.orgId, creditId: applied.creditId })
		.where(and(eq(planGift.id, gift.id), eq(planGift.status, "issued")))
		.returning({ id: planGift.id });
	if (marked.length === 0) throw new Refused("already_redeemed");
	await tx.insert(planCreditEvent).values({
		kind: "gift_redeemed",
		organizationId: who.orgId,
		giftId: gift.id,
		creditId: applied.creditId,
		payload: { kind: "gift_redeemed", userId: who.userId, creditId: applied.creditId, applied: applied.decision.mode },
	});
	return applied;
}

/**
 * True when a guest-pass redemption is already recorded under any of `keys` — one person's keys from
 * `personKeys`. The insert's own conflict check covers the current key; this covers the older one.
 */
export async function redeemerRecorded(tx: Tx, keys: readonly string[]): Promise<boolean> {
	if (keys.length === 0) return false;
	const [row] = await tx
		.select({ key: guestPassRedeemer.personKey })
		.from(guestPassRedeemer)
		.where(inArray(guestPassRedeemer.personKey, [...keys]))
		.limit(1);
	return row !== undefined;
}

/** Redeems a guest pass on `tx`. */
async function redeemPassOnTx(tx: Tx, hash: string, who: Redeemer, now: Date): Promise<AppliedCredit> {
	const [pass] = await tx.select().from(guestPass).where(eq(guestPass.codeHash, hash)).for("update");
	if (!pass) throw new Refused("invalid_code");
	if (pass.status === "redeemed") throw new Refused("already_redeemed");
	if (pass.status === "revoked") throw new Refused("revoked");
	if (pass.expiresAt.getTime() <= now.getTime()) throw new Refused("expired");
	if (pass.senderOrgId === who.orgId || (await isMemberOf(tx, pass.senderOrgId, who.userId))) {
		throw new Refused("own_org_pass");
	}
	if (!who.emailVerified) throw new Refused("email_unverified");
	// New for a pass means NO organization of this person has ever had a paid subscription.
	const orgIds = new Set(await orgsOf(tx, who.userId));
	orgIds.add(who.orgId);
	if (await anyOrgHasEverPaid(tx, [...orgIds])) throw new Refused("person_has_paid");

	const keys = personKeys(who.email, getAuthConfig().secret);
	if (keys === null) throw new Refused("email_unverified");
	if (await redeemerRecorded(tx, keys.all)) throw new Refused("person_already_redeemed");
	const claimed = await tx
		.insert(guestPassRedeemer)
		.values({ personKey: keys.current, passId: pass.id, redeemedAt: now })
		.onConflictDoNothing()
		.returning({ personKey: guestPassRedeemer.personKey });
	if (claimed.length === 0) throw new Refused("person_already_redeemed");

	const applied = await apply(tx, {
		orgId: who.orgId,
		userId: who.userId,
		credit: { plan: GUEST_PASS_PLAN, termDays: GUEST_PASS_DAYS, seats: null, source: "guest_pass" },
		now,
	});
	const marked = await tx
		.update(guestPass)
		.set({ status: "redeemed", redeemedAt: now, redeemedOrgId: who.orgId, creditId: applied.creditId })
		.where(and(eq(guestPass.id, pass.id), eq(guestPass.status, "issued")))
		.returning({ id: guestPass.id });
	if (marked.length === 0) throw new Refused("already_redeemed");
	// Recorded against the REDEEMING org only; the sender's reads never join to it.
	await tx.insert(planCreditEvent).values({
		kind: "pass_redeemed",
		organizationId: who.orgId,
		passId: pass.id,
		creditId: applied.creditId,
		payload: { kind: "pass_redeemed", creditId: applied.creditId, applied: applied.decision.mode },
	});
	return applied;
}

/** Asks the provider for a credit's deferral, recording it as applied or still pending. */
async function settleProviderDeferral(orgId: string, applied: AppliedCredit): Promise<ProviderDeferralState> {
	const provider = deferralProvider(applied.decision);
	if (applied.providerDeferral !== "pending" || provider === null) return applied.providerDeferral;
	const termDays = Math.round((applied.decision.endsAt.getTime() - applied.decision.startsAt.getTime()) / 86_400_000);
	const answer = await deferProviderRenewal({ organizationId: orgId, provider, termDays, creditId: applied.creditId });
	await getServiceDb().transaction(async (tx) => {
		if (answer.ok) {
			await tx.update(planCredit).set({ providerDeferral: "applied" }).where(eq(planCredit.id, applied.creditId));
		} else {
			await recordPendingDeferral(tx, { orgId, creditId: applied.creditId, termDays, provider });
		}
	});
	return answer.ok ? "applied" : "pending";
}

/** Redeems `rawCode` for `who`. Answers a typed result for anything the person can act on. */
export async function redeemCode(who: Redeemer, rawCode: string, now: Date = new Date()): Promise<RedeemResult> {
	const limit = await checkRateLimit(`plan-gift-redeem:${who.userId}`, REDEEM_ATTEMPTS_PER_HOUR, 60 * 60_000);
	if (!limit.ok) return { ok: false, reason: "rate_limited" };
	const code = parseCode(rawCode);
	if (!code) return { ok: false, reason: "invalid_code" };
	const hash = codeHash(code, getAuthConfig().secret);
	let applied: AppliedCredit;
	try {
		applied = await getServiceDb().transaction((tx) =>
			code.kind === "gift" ? redeemGiftOnTx(tx, hash, who, now) : redeemPassOnTx(tx, hash, who, now),
		);
	} catch (err) {
		if (err instanceof Refused) {
			// The reason only — never the code, its hash or the person's address.
			log.info("[gifts] redemption refused", { reason: err.reason, kind: code.kind });
			return { ok: false, reason: err.reason };
		}
		throw err;
	}
	let providerDeferral = applied.providerDeferral;
	try {
		providerDeferral = await settleProviderDeferral(who.orgId, applied);
	} catch (err) {
		// The credit is recorded as pending already; a failure here loses only the pending event.
		log.error("[gifts] provider deferral could not be settled", { org_id: who.orgId, err });
	}
	return {
		ok: true,
		source: code.kind === "gift" ? "gift" : "guest_pass",
		plan: applied.decision.plan,
		applied: applied.decision.mode,
		startsAt: applied.decision.startsAt.toISOString(),
		endsAt: applied.decision.endsAt.toISOString(),
		providerDeferral,
	};
}
