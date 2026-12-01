// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Staff gift codes (#7984): create, revoke and read. Reached only from the platform API
// (app/api/internal/platform/gifts/**), which has already checked the staff app's bearer and
// verified the acting staff member's Access token; `staffEmail` here is that verified address.
//
// A code is generated, hashed and stored, and returned ONCE in the create result. Nothing can read
// it back afterwards — a lost code is revoked and a new one created.
//
// Every act writes a `plan_credit_event` row naming the staff member, in the same transaction as the
// act, so the trail cannot miss one.

import { and, desc, eq, gt, lt } from "drizzle-orm";
import { z } from "zod";
import { acceptLegacyProId } from "@/lib/billing/legacy-plan-id";
import { getAuthConfig } from "@/lib/config/auth";
import { getServiceDb } from "@/lib/db";
import { planCreditEvent, planGift } from "@/lib/db/schema";
import { GIFT_PLANS, GIFT_TERM_MONTHS, type GiftCodeStatus, type PlanGift } from "@/lib/db/schema/plan-gifts";
import { CODE_TTL_DAYS, DAY_MS, MAX_CODE_TTL_DAYS } from "./constants";
import { codeHash, generateCode, parseCode } from "./codes";

/** The create request staff send. */
export const createGiftInput = z.object({
	/** The staff app's pre-#7989 `team` reads as `pro` for one release (lib/billing/legacy-plan-id.ts). */
	plan: z.preprocess(acceptLegacyProId, z.enum(GIFT_PLANS)).default("pro"),
	termMonths: z.union([z.literal(1), z.literal(3), z.literal(12)]),
	/**
	 * When the unredeemed link expires. Default `CODE_TTL_DAYS` after creation; staff may set another
	 * instant, in the future and at most `MAX_CODE_TTL_DAYS` out.
	 */
	expiresAt: z.iso.datetime().optional(),
	seats: z.number().int().positive().max(10_000).nullable().default(null),
	note: z.string().trim().max(2000).nullable().default(null),
	/**
	 * Who the gift is for (#8095). When set, the gift-received email carries the link and the code to
	 * this address once the gift exists. It is not stored: the code is the gift, and who it was
	 * sent to is staff's to keep.
	 */
	recipientEmail: z.email().max(254).nullable().default(null),
});

/** The revoke request staff send. */
export const revokeGiftInput = z.object({ giftId: z.uuid() });

/** The list filter staff send. */
export const listGiftsInput = z.object({
	status: z.enum(["issued", "redeemed", "revoked", "expired"]).optional(),
	/** Keyset cursor: the `createdAt` of the last row already shown. */
	before: z.iso.datetime().optional(),
	limit: z.number().int().min(1).max(100).default(50),
});

/** A gift as staff read it. The code hash is never part of it. */
export interface StaffGiftView {
	id: string;
	plan: (typeof GIFT_PLANS)[number];
	termMonths: (typeof GIFT_TERM_MONTHS)[number];
	seats: number | null;
	note: string | null;
	/** `expired` is an issued code past its expiry. */
	state: GiftCodeStatus | "expired";
	expiresAt: string;
	createdAt: string;
	createdByEmail: string;
	revokedAt: string | null;
	revokedByEmail: string | null;
	redeemedAt: string | null;
	redeemedOrgId: string | null;
	creditId: string | null;
}

/** The create result: the gift, and its code — the only time the code is ever returned. */
export interface CreatedGift {
	gift: StaffGiftView;
	code: string;
}

/** Why a revoke did not happen. */
export type RevokeGiftResult =
	| { ok: true; gift: StaffGiftView }
	| { ok: false; reason: "not_found" | "already_redeemed" | "already_revoked" | "expired" };

/** A gift's state at `now`. */
export function giftState(row: Pick<PlanGift, "status" | "expiresAt">, now: Date): GiftCodeStatus | "expired" {
	if (row.status === "issued" && row.expiresAt.getTime() <= now.getTime()) return "expired";
	return row.status;
}

/** A row as staff read it. */
export function toStaffView(row: PlanGift, now: Date): StaffGiftView {
	return {
		id: row.id,
		plan: row.plan,
		termMonths: row.termMonths,
		seats: row.seats,
		note: row.note,
		state: giftState(row, now),
		expiresAt: row.expiresAt.toISOString(),
		createdAt: row.createdAt.toISOString(),
		createdByEmail: row.createdByEmail,
		revokedAt: row.revokedAt?.toISOString() ?? null,
		revokedByEmail: row.revokedByEmail,
		redeemedAt: row.redeemedAt?.toISOString() ?? null,
		redeemedOrgId: row.redeemedOrgId,
		creditId: row.creditId,
	};
}

/** Why a create was refused. */
export type CreateGiftRefusal = "expiry_not_in_future" | "expiry_too_far";

/** Checks a staff-chosen expiry: in the future, and at most `MAX_CODE_TTL_DAYS` out. */
export function giftExpiryRefusal(expiresAt: string | undefined, now: Date): CreateGiftRefusal | null {
	if (!expiresAt) return null;
	const at = new Date(expiresAt).getTime();
	if (at <= now.getTime()) return "expiry_not_in_future";
	if (at > now.getTime() + MAX_CODE_TTL_DAYS * DAY_MS) return "expiry_too_far";
	return null;
}

/** Creates a gift and returns its code once. The caller checks {@link giftExpiryRefusal} first. */
export async function createGift(
	staffEmail: string,
	input: z.output<typeof createGiftInput>,
	now: Date = new Date(),
): Promise<CreatedGift> {
	const code = generateCode("gift");
	const parsed = parseCode(code);
	if (!parsed) throw new Error("a generated gift code did not parse");
	const expiresAt = input.expiresAt ? new Date(input.expiresAt) : new Date(now.getTime() + CODE_TTL_DAYS * DAY_MS);
	const row = await getServiceDb().transaction(async (tx) => {
		const [gift] = await tx
			.insert(planGift)
			.values({
				codeHash: codeHash(parsed, getAuthConfig().secret),
				plan: input.plan,
				termMonths: input.termMonths,
				seats: input.seats,
				note: input.note === "" ? null : input.note,
				expiresAt,
				createdByEmail: staffEmail,
				createdAt: now,
			})
			.returning();
		if (!gift) throw new Error("the gift could not be recorded");
		await tx.insert(planCreditEvent).values({
			kind: "gift_created",
			giftId: gift.id,
			actorEmail: staffEmail,
			payload: {
				kind: "gift_created",
				plan: gift.plan,
				termMonths: gift.termMonths,
				seats: gift.seats,
				expiresAt: gift.expiresAt.toISOString(),
			},
		});
		return gift;
	});
	return { gift: toStaffView(row, now), code };
}

/** Revokes an issued, unexpired gift. A redeemed one cannot be revoked: its plan time is the org's. */
export async function revokeGift(staffEmail: string, giftId: string, now: Date = new Date()): Promise<RevokeGiftResult> {
	return getServiceDb().transaction(async (tx) => {
		const [current] = await tx.select().from(planGift).where(eq(planGift.id, giftId)).for("update");
		if (!current) return { ok: false, reason: "not_found" };
		const state = giftState(current, now);
		if (state === "redeemed") return { ok: false, reason: "already_redeemed" };
		if (state === "revoked") return { ok: false, reason: "already_revoked" };
		if (state === "expired") return { ok: false, reason: "expired" };
		const [row] = await tx
			.update(planGift)
			.set({ status: "revoked", revokedAt: now, revokedByEmail: staffEmail })
			.where(and(eq(planGift.id, giftId), eq(planGift.status, "issued")))
			.returning();
		if (!row) return { ok: false, reason: "already_revoked" };
		await tx.insert(planCreditEvent).values({
			kind: "gift_revoked",
			giftId,
			actorEmail: staffEmail,
			payload: { kind: "gift_revoked" },
		});
		return { ok: true, gift: toStaffView(row, now) };
	});
}

/** One gift, or null. */
export async function readGift(giftId: string, now: Date = new Date()): Promise<StaffGiftView | null> {
	const [row] = await getServiceDb().select().from(planGift).where(eq(planGift.id, giftId)).limit(1);
	return row ? toStaffView(row, now) : null;
}

/** A page of gifts, newest first, keyset-paged on `createdAt`. */
export async function listGifts(
	input: z.output<typeof listGiftsInput>,
	now: Date = new Date(),
): Promise<{ gifts: StaffGiftView[]; nextBefore: string | null }> {
	const filters = [];
	if (input.before) filters.push(lt(planGift.createdAt, new Date(input.before)));
	if (input.status === "expired") {
		filters.push(eq(planGift.status, "issued"), lt(planGift.expiresAt, now));
	} else if (input.status === "issued") {
		filters.push(eq(planGift.status, "issued"), gt(planGift.expiresAt, now));
	} else if (input.status) {
		filters.push(eq(planGift.status, input.status));
	}
	const rows = await getServiceDb()
		.select()
		.from(planGift)
		.where(filters.length > 0 ? and(...filters) : undefined)
		.orderBy(desc(planGift.createdAt))
		.limit(input.limit + 1);
	const page = rows.slice(0, input.limit);
	const last = page.at(-1);
	return {
		gifts: page.map((r) => toStaffView(r, now)),
		nextBefore: rows.length > input.limit && last ? last.createdAt.toISOString() : null,
	};
}
