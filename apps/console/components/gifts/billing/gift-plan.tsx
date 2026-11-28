"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The plan card while a gift or guest pass holds the plan (#8004, gift-design SPEC §2.4): the GIFT or
// GUEST PASS badge and its end date, "No charge", a gift queued behind it, and the renewal credit a
// paying organization received. Read from `listPlanCredits`, which only billing readers may call; a
// member without the billing permission sees the ordinary card.
//
// "KEEP PRO" IS DISABLED, WITH ITS REASON. The design's sheet adds a payment method now and charges at
// the gift's end, but checkout refuses an organization whose Pro is held by a gift
// (app/server/actions/checkout.ts, the contract-plan refusal), so there is no server path for it yet.
// After the end the organization is on Hobby and "Restore Pro" is the ordinary upgrade.

import { useQuery } from "@tanstack/react-query";
import { useParams } from "next/navigation";
import { Button } from "@repo/ui/button";
import { DisabledReason } from "@repo/ui/disabled-reason";
import { StatusBadge } from "@repo/ui/status-badge";
import { listPlanCredits } from "@/app/server/actions/gifts";
import type { OrgCreditView } from "@/lib/gifts/read";
import { NOTICE, noticeDay } from "@/components/gifts/banners/gift-notice-copy";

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
	const own = credits.filter((c) => c.applied === "granted" || c.applied === "extended");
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
	const params = useParams<{ org: string }>();
	const credits = useQuery({
		queryKey: ["gifts", params.org, "plan-credits"],
		queryFn: () => listPlanCredits({ limit: 20 }),
		enabled,
	});
	if (!enabled || !credits.data) return null;
	return giftPlanState(credits.data.credits);
}

/** The words of the gift plan card. */
export const GIFT_CARD = {
	badge: (source: OrgCreditView["source"]) => (source === "gift" ? "Gift" : "Guest pass"),
	until: (date: string) => `Until ${date}`,
	from: (source: OrgCreditView["source"]) => (source === "gift" ? "Gift from Alethia Labs" : "Guest pass"),
	ends: (date: string) => `ends ${date}`,
	nextGift: "Next gift",
	nextUntil: (date: string) => `Pro until ${date}`,
	noCharge: "No charge",
	creditNote: (months: number) => `includes ${months === 1 ? "1 month" : `${months} months`} of gift credit`,
} as const;

/** The badge and the mono end date beside the plan name. */
export function GiftPlanBadges({ holding }: { holding: NonNullable<GiftPlanState["holding"]> }) {
	return (
		<>
			<StatusBadge status={holding.source} tier="active" label={GIFT_CARD.badge(holding.source)} />
			<span className="font-mono text-ui-3xs uppercase tracking-[0.1em] text-text-secondary">
				{GIFT_CARD.until(noticeDay(holding.until))}
			</span>
		</>
	);
}

/** The meta line under the plan name: where it came from and when it ends, and what is queued. */
export function GiftPlanMeta({ state, tagline }: { state: GiftPlanState; tagline: string }) {
	const holding = state.holding;
	if (!holding) return null;
	return (
		<>
			<div className="flex flex-wrap items-center gap-2 text-ui-sm text-text-tertiary">
				<span>{tagline}</span>
				<span className="size-[3px] rounded-full bg-text-disabled" />
				<span>{GIFT_CARD.from(holding.source)}</span>
				<span className="size-[3px] rounded-full bg-text-disabled" />
				<span>{GIFT_CARD.ends(noticeDay(holding.endsAt))}</span>
			</div>
			{state.queuedUntil ? (
				<div className="flex flex-wrap items-center gap-2 text-ui-sm text-text-tertiary">
					<span>{GIFT_CARD.nextGift}</span>
					<span className="size-[3px] rounded-full bg-text-disabled" />
					<span>{GIFT_CARD.nextUntil(noticeDay(state.queuedUntil))}</span>
				</div>
			) : null}
		</>
	);
}

/** The right-hand price block: no charge, until when. */
export function GiftPlanPrice({ holding }: { holding: NonNullable<GiftPlanState["holding"]> }) {
	return (
		<div className="flex flex-col items-end gap-[3px] text-right">
			<div className="font-display text-ui-xl font-semibold tracking-[-0.02em] text-text-primary">{GIFT_CARD.noCharge}</div>
			<div className="font-mono text-ui-2xs text-text-tertiary">{GIFT_CARD.until(noticeDay(holding.until)).toLowerCase()}</div>
		</div>
	);
}

/** "Keep Pro", disabled with the reason it cannot be pressed yet (see the header). */
export function KeepProButton({ holding }: { holding: NonNullable<GiftPlanState["holding"]> }) {
	return (
		<DisabledReason reason={NOTICE.keepUnavailable(noticeDay(holding.until))}>
			<Button size="sm" disabled>
				{NOTICE.keepPro}
			</Button>
		</DisabledReason>
	);
}
