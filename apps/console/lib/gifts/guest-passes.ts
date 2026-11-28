// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Guest passes (#7984): a PAYING organization's monthly allowance of codes, each giving 14 days of
// Pro to an organization that has never paid. This file is the sender's half — the allowance,
// issuing, revoking and reading. Redemption is lib/gifts/redeem.ts.
//
// THE ALLOWANCE is per calendar month (UTC) by the sender's OWN plan (`GUEST_PASSES_PER_MONTH`), and
// counts the passes issued this month that were not revoked. Unused allowance does not roll over:
// last month's passes are simply not counted, issued or not. Issuing locks the sender's billing row,
// so two issues at once cannot both take the last pass.
//
// WHO IS PAYING. A live plan backed by a provider subscription whose status is `active` (a Paddle
// renewal inside its grace reads as active, lib/billing/plan.ts `entitlementStatus`), or an
// off-provider Enterprise contract. A trial is not paying, nor is a gift: an Enterprise plan that a
// gift or pass granted (a live `granted`/`extended` credit on the org) does not count, and an
// upgrade overlay never does — the allowance reads the org's own plan columns only.
//
// THE SENDER SEES ONLY WHETHER A PASS WAS REDEEMED. The views below carry a state and dates, never
// the redeeming organization, its people or its credit.

import { and, desc, eq, gt, inArray, lt, ne } from "drizzle-orm";
import { z } from "zod";
import { entitlementStatus, hasPlanSubscription, isManualGrantExpired } from "@/lib/billing/plan";
import { getAuthConfig } from "@/lib/config/auth";
import { type Db, getServiceDb, type Tx } from "@/lib/db";
import { guestPass, organizationBilling, planCredit, planCreditEvent } from "@/lib/db/schema";
import type { BillingProviderId } from "@/lib/db/schema/billing-provider";
import type { BillingPlan, BillingStatus } from "@/lib/db/schema/enums";
import type { GiftCodeStatus } from "@/lib/db/schema/plan-gifts";
import { checkRateLimit } from "@/lib/rate-limit";
import { CODE_TTL_DAYS, DAY_MS, GUEST_PASSES_PER_MONTH, PASS_ISSUES_PER_HOUR } from "./constants";
import { codeHash, generateCode, parseCode } from "./codes";

/** A pass as its sender reads it: whether it was redeemed, and when — nothing about who. */
export interface SenderPassView {
	id: string;
	state: GiftCodeStatus | "expired";
	allowanceMonth: string;
	createdAt: string;
	expiresAt: string;
	redeemedAt: string | null;
}

/** The sender's allowance this month. */
export interface GuestPassAllowance {
	/** Whether the org is paying, and so has an allowance at all. */
	eligible: boolean;
	/** The org's own plan the allowance is read from. */
	plan: BillingPlan;
	month: string;
	allowance: number;
	issued: number;
	remaining: number;
}

/** The result of issuing a pass. The code is returned this once and never again. */
export type IssuePassResult =
	| { ok: true; pass: SenderPassView; code: string }
	| { ok: false; reason: "not_paying" | "allowance_used" | "rate_limited" };

/** The result of revoking a pass. */
export type RevokePassResult =
	| { ok: true; pass: SenderPassView }
	| { ok: false; reason: "not_found" | "already_redeemed" | "already_revoked" | "expired" };

/** The sender's list filter. */
export const listPassesInput = z.object({
	before: z.iso.datetime().optional(),
	limit: z.number().int().min(1).max(100).default(50),
});

/** The revoke request. */
export const revokePassInput = z.object({ passId: z.uuid() });

/** The calendar month (UTC) of `at`, as `YYYY-MM`. */
export function allowanceMonth(at: Date): string {
	return `${at.getUTCFullYear()}-${String(at.getUTCMonth() + 1).padStart(2, "0")}`;
}

/** The billing-row columns the paying test reads. */
interface PayingRow {
	plan: BillingPlan;
	status: BillingStatus;
	billingProvider: BillingProviderId | null;
	currentPeriodStart: Date | null;
	currentPeriodEnd: Date | null;
	stripeSubscriptionId: string | null;
	paddleSubscriptionId: string | null;
}

/**
 * Whether a billing row is a paying org's at `now` (see the header). `giftedPlan` says whether a live
 * granted or extended credit is what holds the row's plan.
 */
export function isPayingRow(row: PayingRow | null, giftedPlan: boolean, now: Date): row is PayingRow {
	if (!row || row.plan === "community") return false;
	if (hasPlanSubscription(row)) return entitlementStatus(row, now) === "active";
	if (giftedPlan) return false;
	return row.plan === "enterprise" && row.status === "active" && !isManualGrantExpired(row, now);
}

/** Reads the sender's billing row (locked on `tx` when `lock`) and whether a live gift holds its plan. */
async function senderState(db: Db | Tx, orgId: string, now: Date, lock: boolean) {
	const query = db
		.select({
			plan: organizationBilling.plan,
			status: organizationBilling.status,
			billingProvider: organizationBilling.billingProvider,
			currentPeriodStart: organizationBilling.currentPeriodStart,
			currentPeriodEnd: organizationBilling.currentPeriodEnd,
			stripeSubscriptionId: organizationBilling.stripeSubscriptionId,
			paddleSubscriptionId: organizationBilling.paddleSubscriptionId,
		})
		.from(organizationBilling)
		.where(eq(organizationBilling.organizationId, orgId));
	const [row] = lock ? await query.for("update") : await query.limit(1);
	const [gifted] = await db
		.select({ id: planCredit.id })
		.from(planCredit)
		.where(
			and(
				eq(planCredit.organizationId, orgId),
				inArray(planCredit.mode, ["granted", "extended"]),
				gt(planCredit.endsAt, now),
			),
		)
		.limit(1);
	return { row: row ?? null, gifted: gifted !== undefined };
}

/** Passes issued (and not revoked) from `orgId`'s allowance for `month`. */
async function issuedThisMonth(db: Db | Tx, orgId: string, month: string): Promise<number> {
	const rows = await db
		.select({ id: guestPass.id })
		.from(guestPass)
		.where(and(eq(guestPass.senderOrgId, orgId), eq(guestPass.allowanceMonth, month), ne(guestPass.status, "revoked")));
	return rows.length;
}

/** The allowance a paying row's plan carries. */
function allowanceFor(plan: BillingPlan): number {
	return GUEST_PASSES_PER_MONTH[plan] ?? 0;
}

/** A pass row as its sender reads it. */
function toSenderView(row: typeof guestPass.$inferSelect, now: Date): SenderPassView {
	const expired = row.status === "issued" && row.expiresAt.getTime() <= now.getTime();
	return {
		id: row.id,
		state: expired ? "expired" : row.status,
		allowanceMonth: row.allowanceMonth,
		createdAt: row.createdAt.toISOString(),
		expiresAt: row.expiresAt.toISOString(),
		redeemedAt: row.redeemedAt?.toISOString() ?? null,
	};
}

/** The sender's allowance for the current month. */
export async function readGuestPassAllowance(orgId: string, now: Date = new Date()): Promise<GuestPassAllowance> {
	const db = getServiceDb();
	const { row, gifted } = await senderState(db, orgId, now, false);
	const month = allowanceMonth(now);
	const eligible = isPayingRow(row, gifted, now);
	const plan: BillingPlan = row?.plan ?? "community";
	const allowance = eligible ? allowanceFor(plan) : 0;
	const issued = await issuedThisMonth(db, orgId, month);
	return { eligible, plan, month, allowance, issued, remaining: Math.max(0, allowance - issued) };
}

/** Issues one pass from the sender's allowance this month and returns its code once. */
export async function issueGuestPass(input: { orgId: string; userId: string }, now: Date = new Date()): Promise<IssuePassResult> {
	const limit = await checkRateLimit(`guest-pass-issue:${input.orgId}`, PASS_ISSUES_PER_HOUR, 60 * 60_000);
	if (!limit.ok) return { ok: false, reason: "rate_limited" };
	const code = generateCode("pass");
	const parsed = parseCode(code);
	if (!parsed) throw new Error("a generated pass code did not parse");
	const hash = codeHash(parsed, getAuthConfig().secret);
	const month = allowanceMonth(now);
	return getServiceDb().transaction(async (tx): Promise<IssuePassResult> => {
		const { row, gifted } = await senderState(tx, input.orgId, now, true);
		if (!isPayingRow(row, gifted, now)) return { ok: false, reason: "not_paying" };
		if ((await issuedThisMonth(tx, input.orgId, month)) >= allowanceFor(row.plan)) {
			return { ok: false, reason: "allowance_used" };
		}
		const [pass] = await tx
			.insert(guestPass)
			.values({
				codeHash: hash,
				senderOrgId: input.orgId,
				issuedByUserId: input.userId,
				allowanceMonth: month,
				expiresAt: new Date(now.getTime() + CODE_TTL_DAYS * DAY_MS),
				createdAt: now,
			})
			.returning();
		if (!pass) throw new Error("the pass could not be recorded");
		await tx.insert(planCreditEvent).values({
			kind: "pass_issued",
			organizationId: input.orgId,
			passId: pass.id,
			payload: { kind: "pass_issued", userId: input.userId, allowanceMonth: month, expiresAt: pass.expiresAt.toISOString() },
		});
		return { ok: true, pass: toSenderView(pass, now), code };
	});
}

/** Revokes one of the sender's own issued passes. A revoked pass gives its allowance back this month. */
export async function revokeGuestPass(
	input: { orgId: string; userId: string; passId: string },
	now: Date = new Date(),
): Promise<RevokePassResult> {
	return getServiceDb().transaction(async (tx): Promise<RevokePassResult> => {
		const [current] = await tx
			.select()
			.from(guestPass)
			.where(and(eq(guestPass.id, input.passId), eq(guestPass.senderOrgId, input.orgId)))
			.for("update");
		if (!current) return { ok: false, reason: "not_found" };
		const state = toSenderView(current, now).state;
		if (state === "redeemed") return { ok: false, reason: "already_redeemed" };
		if (state === "revoked") return { ok: false, reason: "already_revoked" };
		if (state === "expired") return { ok: false, reason: "expired" };
		const [row] = await tx
			.update(guestPass)
			.set({ status: "revoked", revokedAt: now })
			.where(and(eq(guestPass.id, input.passId), eq(guestPass.status, "issued")))
			.returning();
		if (!row) return { ok: false, reason: "already_revoked" };
		await tx.insert(planCreditEvent).values({
			kind: "pass_revoked",
			organizationId: input.orgId,
			passId: row.id,
			payload: { kind: "pass_revoked", userId: input.userId },
		});
		return { ok: true, pass: toSenderView(row, now) };
	});
}

/** The sender's passes, newest first, keyset-paged on `createdAt`. */
export async function listGuestPasses(
	orgId: string,
	input: z.output<typeof listPassesInput>,
	now: Date = new Date(),
): Promise<{ passes: SenderPassView[]; nextBefore: string | null }> {
	const filters = [eq(guestPass.senderOrgId, orgId)];
	if (input.before) filters.push(lt(guestPass.createdAt, new Date(input.before)));
	const rows = await getServiceDb()
		.select()
		.from(guestPass)
		.where(and(...filters))
		.orderBy(desc(guestPass.createdAt))
		.limit(input.limit + 1);
	const page = rows.slice(0, input.limit);
	const last = page.at(-1);
	return {
		passes: page.map((r) => toSenderView(r, now)),
		nextBefore: rows.length > input.limit && last ? last.createdAt.toISOString() : null,
	};
}
