// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// What a gift link or guest-pass link carries, read BEFORE it is redeemed (#8003), so the landing
// can name the gift ("You've been given 3 months of Pro") and show the expired, used and withdrawn
// states before anyone signs in.
//
// IT GRANTS NOTHING AND SPENDS NOTHING. It reads the code's row by its keyed hash (the same lookup
// lib/gifts/redeem.ts makes) and answers the plan, the term, the redeem-by date and the state. The
// spending, and every check that decides whether a code may be spent, stays in redeem.ts; a state
// read here can go stale before the person confirms, and redeem.ts answers then.
//
// WHO CAN READ IT. Only someone holding the code: the row is found by an HMAC under the deployment's
// secret, over 100 bits of randomness, so nothing here can be enumerated. It is read only by the
// server pages under `/gift/{code}` and `/pass/{code}`; it is not a server action, so no client can
// call it directly. What it reveals is what the link's own email says: for a pass, the sender's name
// and organization ("Ana Petrova sent you 14 days of Pro"); never who redeemed it, unless that was
// the viewer.

import { eq } from "drizzle-orm";
import { getAuthConfig } from "@/lib/config/auth";
import { getServiceDb } from "@/lib/db";
import { guestPass, organization, planCredit, planGift, user } from "@/lib/db/schema";
import type { GiftCodeStatus, GiftPlan } from "@/lib/db/schema/plan-gifts";
import { type CodeKind, codeHash, parseCode } from "./codes";
import { GIFT_MONTH_DAYS, GUEST_PASS_DAYS, GUEST_PASS_PLAN } from "./constants";

/** Where a code stands as the landing reads it. */
export type PreviewState = "redeemable" | "expired" | "revoked" | "redeemed";

/** The organization the VIEWER redeemed this code for, when it was them. */
export interface RedeemedByViewer {
	orgName: string;
	orgSlug: string | null;
	endsAt: string;
}

/** A gift link, read. */
export interface GiftPreview {
	found: true;
	kind: "gift";
	state: PreviewState;
	plan: GiftPlan;
	termMonths: number;
	/** The term in days, as redemption applies it (a month is 30 days). */
	termDays: number;
	/** The last instant the code can be redeemed. */
	expiresAt: string;
	mine: RedeemedByViewer | null;
}

/** A guest-pass link, read. */
export interface PassPreview {
	found: true;
	kind: "pass";
	state: PreviewState;
	plan: GiftPlan;
	termDays: number;
	expiresAt: string;
	/** Who sent it: the sender's name (null when their account is gone) and organization. */
	sender: { name: string | null; orgName: string };
	/** The sending organization's id, for the eligibility read. Never sent to the client. */
	senderOrgId: string;
	mine: RedeemedByViewer | null;
}

/** What a link carries, or that it carries nothing Alethia knows. */
export type CodePreview = GiftPreview | PassPreview | { found: false; kind: CodeKind | null };

/** The landing's state for a code row's status and expiry at `now`. */
function previewState(status: GiftCodeStatus, expiresAt: Date, now: Date): PreviewState {
	if (status === "redeemed") return "redeemed";
	if (status === "revoked") return "revoked";
	return expiresAt.getTime() <= now.getTime() ? "expired" : "redeemable";
}

/** The organization and end of a credit, when the viewer is the one who redeemed it. */
async function redeemedByViewer(creditId: string | null, viewerId: string | null): Promise<RedeemedByViewer | null> {
	if (!creditId || !viewerId) return null;
	const [row] = await getServiceDb()
		.select({
			redeemedBy: planCredit.redeemedByUserId,
			endsAt: planCredit.endsAt,
			orgName: organization.name,
			orgSlug: organization.slug,
		})
		.from(planCredit)
		.innerJoin(organization, eq(organization.id, planCredit.organizationId))
		.where(eq(planCredit.id, creditId))
		.limit(1);
	if (!row || row.redeemedBy !== viewerId) return null;
	return { orgName: row.orgName, orgSlug: row.orgSlug, endsAt: row.endsAt.toISOString() };
}

/** Reads a gift row by its code hash. */
async function previewGift(hash: string, viewerId: string | null, now: Date): Promise<CodePreview> {
	const [gift] = await getServiceDb()
		.select({
			plan: planGift.plan,
			termMonths: planGift.termMonths,
			status: planGift.status,
			expiresAt: planGift.expiresAt,
			creditId: planGift.creditId,
		})
		.from(planGift)
		.where(eq(planGift.codeHash, hash))
		.limit(1);
	if (!gift) return { found: false, kind: "gift" };
	const state = previewState(gift.status, gift.expiresAt, now);
	return {
		found: true,
		kind: "gift",
		state,
		plan: gift.plan,
		termMonths: gift.termMonths,
		termDays: gift.termMonths * GIFT_MONTH_DAYS,
		expiresAt: gift.expiresAt.toISOString(),
		mine: state === "redeemed" ? await redeemedByViewer(gift.creditId, viewerId) : null,
	};
}

/** Reads a guest-pass row by its code hash, with its sender's name and organization. */
async function previewPass(hash: string, viewerId: string | null, now: Date): Promise<CodePreview> {
	const [pass] = await getServiceDb()
		.select({
			status: guestPass.status,
			expiresAt: guestPass.expiresAt,
			creditId: guestPass.creditId,
			senderOrgId: guestPass.senderOrgId,
			senderOrgName: organization.name,
			senderName: user.name,
		})
		.from(guestPass)
		.innerJoin(organization, eq(organization.id, guestPass.senderOrgId))
		.leftJoin(user, eq(user.id, guestPass.issuedByUserId))
		.where(eq(guestPass.codeHash, hash))
		.limit(1);
	if (!pass) return { found: false, kind: "pass" };
	const state = previewState(pass.status, pass.expiresAt, now);
	return {
		found: true,
		kind: "pass",
		state,
		plan: GUEST_PASS_PLAN,
		termDays: GUEST_PASS_DAYS,
		expiresAt: pass.expiresAt.toISOString(),
		sender: { name: pass.senderName?.trim() || null, orgName: pass.senderOrgName },
		senderOrgId: pass.senderOrgId,
		mine: state === "redeemed" ? await redeemedByViewer(pass.creditId, viewerId) : null,
	};
}

/**
 * What `rawCode` carries, for the viewer `viewerId` (null when signed out). A code that does not
 * parse, or that no row holds, answers `found: false`.
 */
export async function previewCode(rawCode: string, viewerId: string | null, now: Date = new Date()): Promise<CodePreview> {
	const code = parseCode(rawCode);
	if (!code) return { found: false, kind: null };
	const hash = codeHash(code, getAuthConfig().secret);
	return code.kind === "gift" ? previewGift(hash, viewerId, now) : previewPass(hash, viewerId, now);
}
