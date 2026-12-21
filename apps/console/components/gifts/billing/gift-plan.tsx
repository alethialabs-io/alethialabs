"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The plan card while a gift or guest pass holds the plan (#8004, gift-design SPEC §2.4): the GIFT or
// GUEST PASS badge and its end date, "No charge", a gift queued behind it, and the renewal credit a
// paying organization received. Read from `gifts.credits` (lib/rpc/procedures/gifts.ts), which only billing readers may call; a
// member without the billing permission sees the ordinary card.
//
// "KEEP PRO" (#8019) opens the Keep Pro dialog (./keep-pro-dialog.tsx): a payment method now, the
// first charge at the gift's end. Checkout sells Pro to a gift-held org with its first charge deferred
// (app/server/actions/checkout.ts, lib/gifts/keep-pro.ts). Once the subscription exists the credits
// read as superseded and this card shows the subscription instead. After the end the organization is
// on Hobby and "Restore Pro" is the ordinary upgrade.

import { useLocale, useTranslations } from "next-intl";
import { dateLocaleFor } from "@/i18n/locales";
import { useQuery } from "@tanstack/react-query";
import { Button } from "@repo/ui/button";
import { StatusBadge } from "@repo/ui/status-badge";
import type { OrgCreditView } from "@/lib/gifts/read";
import { noticeDay, useNoticeCopy } from "@/components/gifts/banners/gift-notice-copy";
import { orpc } from "@/lib/rpc/client";

/** What the plan card shows about gifted time. */
export interface GiftPlanState {
	/** The gift or pass holding the plan now, and when the org's gifted Pro ends (queued time included). */
	holding: { source: OrgCreditView["source"]; endsAt: string; until: string } | null;
	/** A gift queued behind the running one: when it ends. */
	queuedUntil: string | null;
	/** Renewal credit on a paying org: how many months of it are still to come. */
	creditMonths: number | null;
}

/** The card's gift state, from the organization's credits at `now`. */
export function giftPlanState(credits: readonly OrgCreditView[], now: Date = new Date()): GiftPlanState {
	// A credit a paid subscription superseded (Keep Pro, #8019) no longer holds the plan.
	const own = credits.filter((c) => (c.applied === "granted" || c.applied === "extended") && !c.superseded);
	const running = own
		.filter((c) => c.phase === "running")
		.sort((a, b) => b.startsAt.localeCompare(a.startsAt))[0];
	const later = own.filter((c) => c.phase === "upcoming").sort((a, b) => b.endsAt.localeCompare(a.endsAt))[0];
	const deferred = credits.filter((c) => c.applied === "renewal_deferred" && c.phase !== "ended");
	const creditDays = deferred.reduce((sum, c) => sum + (Date.parse(c.endsAt) - Math.max(Date.parse(c.startsAt), now.getTime())) / 86_400_000, 0);
	return {
		holding: running
			? { source: running.source, endsAt: running.endsAt, until: later && later.endsAt > running.endsAt ? later.endsAt : running.endsAt }
			: null,
		queuedUntil: running && later ? later.endsAt : null,
		creditMonths: deferred.length > 0 ? Math.max(1, Math.round(creditDays / 30)) : null,
	};
}

/** The organization's gift state, for a viewer who may read billing (`enabled`). */
export function useGiftPlan(enabled: boolean): GiftPlanState | null {
	const credits = useQuery(orpc.gifts.credits.queryOptions({ input: { limit: 20 }, enabled }));
	if (!enabled || !credits.data) return null;
	return giftPlanState(credits.data.credits);
}

/**
 * The gift-credit note the billing panel (components/settings/billing/) prints. That surface is
 * translated by its own lane; until it does, the note stays an English constant here.
 */
export const GIFT_CARD = {
	creditNote: (months: number) => `includes ${months === 1 ? "1 month" : `${months} months`} of gift credit`,
} as const;

/** The badge and the mono end date beside the plan name. */
export function GiftPlanBadges({ holding }: { holding: NonNullable<GiftPlanState["holding"]> }) {
	const t = useTranslations("gifts.card");
	const locale = dateLocaleFor(useLocale());
	return (
		<>
			<StatusBadge
				status={holding.source}
				tier="active"
				label={holding.source === "gift" ? t("badgeGift") : t("badgePass")}
			/>
			<span className="font-mono text-ui-3xs uppercase tracking-[0.1em] text-text-secondary">
				{t("until", { date: noticeDay(holding.until, locale) })}
			</span>
		</>
	);
}

/** The meta line under the plan name: where it came from and when it ends, and what is queued. */
export function GiftPlanMeta({ state, tagline }: { state: GiftPlanState; tagline: string }) {
	const t = useTranslations("gifts.card");
	const locale = dateLocaleFor(useLocale());
	const holding = state.holding;
	if (!holding) return null;
	return (
		<>
			<div className="flex flex-wrap items-center gap-2 text-ui-sm text-text-tertiary">
				<span>{tagline}</span>
				<span className="size-[3px] rounded-full bg-text-disabled" />
				<span>{holding.source === "gift" ? t("fromGift") : t("fromPass")}</span>
				<span className="size-[3px] rounded-full bg-text-disabled" />
				<span>{t("ends", { date: noticeDay(holding.endsAt, locale) })}</span>
			</div>
			{state.queuedUntil ? (
				<div className="flex flex-wrap items-center gap-2 text-ui-sm text-text-tertiary">
					<span>{t("nextGift")}</span>
					<span className="size-[3px] rounded-full bg-text-disabled" />
					<span>{t("nextUntil", { date: noticeDay(state.queuedUntil, locale) })}</span>
				</div>
			) : null}
		</>
	);
}

/** The right-hand price block: no charge, until when. */
export function GiftPlanPrice({ holding }: { holding: NonNullable<GiftPlanState["holding"]> }) {
	const t = useTranslations("gifts.card");
	const locale = dateLocaleFor(useLocale());
	return (
		<div className="flex flex-col items-end gap-[3px] text-right">
			<div className="font-display text-ui-xl font-semibold tracking-[-0.02em] text-text-primary">{t("noCharge")}</div>
			<div className="font-mono text-ui-2xs text-text-tertiary">{t("until", { date: noticeDay(holding.until, locale) }).toLowerCase()}</div>
		</div>
	);
}

/** "Keep Pro": opens the Keep Pro dialog (see the header). */
export function KeepProButton({ onKeep }: { onKeep: () => void }) {
	const words = useNoticeCopy();
	return (
		<Button size="sm" onClick={onKeep}>
			{words.keepPro}
		</Button>
	);
}
