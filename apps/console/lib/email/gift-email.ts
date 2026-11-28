// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The gift and guest-pass emails (#8005): which template a due notice renders, with what, and the
// send. The outbox drain that calls these is lib/gifts/notice-sender.ts; the templates are
// emails/gift-*.tsx. Everything here except the two `send…` functions is pure, so the copy each
// notice produces is tested without a mailer or a database.

import { formatDate } from "@repo/format";
import { getEmailConfig } from "@repo/email/config";
import { resolveCurrency } from "@repo/plan-catalog";
import type { ReactElement } from "react";
import { GiftEndedEmail, giftEndedSubject } from "@/emails/gift-ended";
import { GiftEndingEmail, giftEndingSubject } from "@/emails/gift-ending";
import { GiftReceivedEmail, giftReceivedSubject } from "@/emails/gift-received";
import { thenRowValue } from "@/emails/gift-shared";
import type { PlanCreditEventPayload } from "@/types/jsonb.types";
import { sendGuardedEmail } from "./guard";

/** The payloads that are owed an email: the ending reminders and the ended notice. */
export type CreditNoticePayload = Extract<PlanCreditEventPayload, { kind: "credit_ending" | "credit_ended" }>;

/** What the email needs to know about the organization, beyond the payload. */
export interface CreditNoticeOrg {
	name: string;
	/** The org's URL slug; null sends the button to `/dashboard`, which resolves the active org. */
	slug: string | null;
	/** Seats on the org's billing row, for the "Then" price; null when unknown. */
	seats: number | null;
	/** ISO country on the billing row; null leaves the price out, since the currency is unknown. */
	billingCountry: string | null;
}

/** A rendered email, ready to send to each recipient. */
export interface RenderedEmail {
	subject: string;
	react: ReactElement;
}

/** Narrows an outbox payload to one that is owed an email. */
export function isCreditNoticePayload(payload: PlanCreditEventPayload): payload is CreditNoticePayload {
	return payload.kind === "credit_ending" || payload.kind === "credit_ended";
}

/** `base` with no trailing slash. */
function trimBase(base: string): string {
	return base.replace(/\/+$/, "");
}

/** Billing for `slug` with the Keep Pro sheet open — where both buttons land (SPEC §4). */
export function keepProUrl(base: string, slug: string | null): string {
	const root = trimBase(base);
	return slug ? `${root}/${slug}/~/settings/billing?keep=pro` : `${root}/dashboard/settings/billing?keep=pro`;
}

/**
 * The email a due notice renders, or null when none is owed. Only a credit that falls to HOBBY is
 * told: one that deferred a paid renewal (`fallsTo: "own_plan"`) ends by the subscription simply
 * renewing, so "keep Pro or move to Hobby" would be untrue for it.
 */
export function creditNoticeEmail(payload: CreditNoticePayload, org: CreditNoticeOrg, base: string): RenderedEmail | null {
	if (payload.fallsTo !== "hobby") return null;
	const endsLabel = formatDate(payload.endsAt);
	const url = keepProUrl(base, org.slug);
	if (payload.kind === "credit_ended") {
		return {
			subject: giftEndedSubject(payload.source),
			react: GiftEndedEmail({ source: payload.source, orgName: org.name, endedLabel: endsLabel, restoreUrl: url }),
		};
	}
	const thenLabel = org.billingCountry ? thenRowValue(org.seats, resolveCurrency(org.billingCountry)) : null;
	return {
		subject: giftEndingSubject(payload.source, payload.leadDays),
		react: GiftEndingEmail({
			source: payload.source,
			leadDays: payload.leadDays,
			orgName: org.name,
			endsLabel,
			thenLabel,
			keepUrl: url,
		}),
	};
}

/** Sends one rendered notice to one address on the general stream (suppression-aware). */
export async function sendCreditNoticeEmail(to: string, email: RenderedEmail): Promise<void> {
	const config = getEmailConfig();
	await sendGuardedEmail({
		from: config.from.general,
		configurationSetName: config.configSet.general,
		to,
		subject: email.subject,
		react: email.react,
		devLog: email.subject,
	});
}

/** What the gift-received email carries. */
export interface GiftReceivedArgs {
	to: string;
	termMonths: number;
	/** When the link stops being redeemable. */
	expiresAt: Date;
	/** The code, as it was shown to staff once. */
	code: string;
	/** An optional note from the staff member, and their first name. */
	note?: { from: string; body: string } | null;
}

/** The gift-received email, rendered. */
export function giftReceivedEmail(args: Omit<GiftReceivedArgs, "to">, base: string): RenderedEmail {
	const root = trimBase(base);
	return {
		subject: giftReceivedSubject(args.termMonths),
		react: GiftReceivedEmail({
			termMonths: args.termMonths,
			redeemByLabel: formatDate(args.expiresAt),
			code: args.code,
			redeemUrl: `${root}/gift/${encodeURIComponent(args.code)}`,
			redeemPageUrl: `${root}/redeem`,
			note: args.note ?? null,
		}),
	};
}

/**
 * Sends a staff gift's link to the person it is for. Not wired yet: creating a gift
 * (app/api/internal/platform/gifts) takes no recipient address, so staff hand the link over
 * themselves until the admin screens collect one.
 */
export async function sendGiftReceivedEmail(args: GiftReceivedArgs, base: string): Promise<void> {
	await sendCreditNoticeEmail(args.to, giftReceivedEmail(args, base));
}
