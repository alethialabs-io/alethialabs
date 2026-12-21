"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Overview Alerts card — the org's most recent alert deliveries. Deliveries carry a delivery status
// (sent/failed/…), not a per-event severity, so each row's badge reads off the delivery status
// (grayscale, via StatusBadge tiers). Each row links to the Alerts page.
//
// #6118: the read is the `overview.alerts` GET procedure, prefetched by the page on the server.
// Pending, forbidden, plan-gated, empty, failed and answered are six distinct renders — a failure
// used to fall through to "No recent alerts.", which told the viewer something false.

import { useQuery } from "@tanstack/react-query";
import type { ReactNode } from "react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { formatRelative } from "@repo/format";
import { BellOff, Lock, Zap } from "lucide-react";
import { StatusBadge, type StatusTier } from "@repo/ui/status-badge";
import { Button } from "@repo/ui/button";
import { EmptyState } from "@repo/ui/empty";
import { Skeleton } from "@repo/ui/skeleton";
import { RegionError } from "@repo/ui/region-error";
import { useFormatLocale } from "@/components/i18n/primitive-words";
import { useUpgradeSheet } from "@/components/org/upgrade-sheet-provider";
import { CARD_EMPTY } from "@/components/overview/card-empty";
import { globalHref } from "@/lib/routing";
import { orpc } from "@/lib/rpc/client";
import { ClockSlot } from "./clock-slot";
import { isForbidden, retryUnlessRefused } from "./overview-reads";

/** Delivery status → grayscale tier for the row's status badge. */
const DELIVERY_TIER: Record<string, StatusTier> = {
	failed: "failed",
	retrying: "pending",
	pending: "pending",
	sent: "active",
	skipped: "disabled",
};

/** The card's frame and header strip — shared by every render, the route skeleton included. */
function AlertsFrame({ orgSlug, caption, children }: { orgSlug?: string; caption?: string; children: ReactNode }) {
	const t = useTranslations("overview.alerts");
	return (
		<section aria-label={t("title")} className="rounded-lg border bg-card shadow-sm">
			<div className="flex min-h-[50px] items-center gap-2 border-b px-4 py-2.5">
				<span className="font-display text-sm font-semibold">{t("title")}</span>
				{caption ? <span className="font-mono text-ui-2xs text-muted-foreground">{caption}</span> : null}
				{orgSlug ? (
					<Link
						href={globalHref(orgSlug, "alerts")}
						className="ml-auto font-mono text-ui-xs text-muted-foreground transition-colors hover:text-foreground"
					>
						{t("manage")}
					</Link>
				) : null}
			</div>
			{children}
		</section>
	);
}

/** One delivery row's placeholder, at the row's real height. */
function DeliverySkeleton() {
	return (
		<div className="flex items-start gap-3 border-b border-border/60 px-4 py-3 last:border-b-0">
			<div className="flex min-w-0 flex-1 flex-col gap-1.5">
				<Skeleton className="h-3.5 w-40" />
				<Skeleton className="h-2.5 w-28" />
			</div>
			<Skeleton className="h-5 w-14 rounded-full" />
		</div>
	);
}

/**
 * The plan gate's placeholder (`AlertingUpsell`): `CARD_EMPTY`'s padding and gaps around the icon
 * tile, the title, two description lines and the button, each at its own height. Plain bars, no
 * empty copy and no `data-slot="empty"`: a pending card must not read as an empty one (RUBRIC B3).
 */
function GateSkeleton() {
	return (
		<div className="flex flex-col items-center justify-center gap-2.5 px-4 py-8">
			<div className="flex flex-col items-center gap-2">
				<Skeleton className="mb-2 size-10 rounded-lg" />
				<Skeleton className="h-4 w-36" />
				<div className="flex flex-col items-center gap-1">
					<Skeleton className="h-4 w-52" />
					<Skeleton className="h-4 w-40" />
				</div>
			</div>
			<Skeleton className="h-6 w-20" />
		</div>
	);
}

/**
 * The card while its read is pending; the route's `loading.tsx` renders this too. `gated` is the
 * caller's knowledge that the org's plan has no alerting (the route skeleton reads the shell's
 * cached entitlements): the card will answer with the plan gate, not rows, so the placeholder is the
 * gate's shape — a skeleton promising rows the plan cannot have is the F021 shape at card scale.
 */
export function AlertsCardSkeleton({ gated = false }: { gated?: boolean }) {
	return (
		<AlertsFrame>
			<div aria-busy="true">
				{gated ? (
					<GateSkeleton />
				) : (
					<>
						<DeliverySkeleton />
						<DeliverySkeleton />
					</>
				)}
			</div>
		</AlertsFrame>
	);
}

/** Recent alert deliveries for the org. */
export function AlertsCard({ orgSlug }: { orgSlug: string }) {
	const t = useTranslations("overview.alerts");
	const formatLocale = useFormatLocale();
	const alerts = useQuery(orpc.overview.alerts.queryOptions({ retry: retryUnlessRefused }));

	if (alerts.data === undefined) {
		if (alerts.isError && isForbidden(alerts.error)) {
			// An expected refusal, not a failure: retrying will not change it, so there is no button.
			return (
				<AlertsFrame orgSlug={orgSlug}>
					<EmptyState
						className={CARD_EMPTY}
						icon={<Lock />}
						title={t("forbiddenTitle")}
						description={t("forbiddenDescription")}
					/>
				</AlertsFrame>
			);
		}
		if (alerts.isError) {
			return (
				<AlertsFrame orgSlug={orgSlug}>
					<RegionError
						title={t("loadFailedTitle")}
						description={t("loadFailedDescription")}
						onRetry={() => alerts.refetch()}
					/>
				</AlertsFrame>
			);
		}
		return <AlertsCardSkeleton />;
	}

	const { alerting, deliveries } = alerts.data;
	if (!alerting) {
		// A locked feature stands exactly where its rows would have been, which is what §6 calls an
		// empty state — so it is the same shape as the empty one below rather than a second centred div.
		return (
			<AlertsFrame orgSlug={orgSlug}>
				<AlertingUpsell />
			</AlertsFrame>
		);
	}

	return (
		<AlertsFrame orgSlug={orgSlug} caption={t("recent", { count: deliveries.length })}>
			{deliveries.length === 0 ? (
				<EmptyState className={CARD_EMPTY} title={t("empty")} />
			) : (
				deliveries.map((d) => (
					// A link to the Alerts page, where the delivery ledger says what was sent and why one
					// failed: a row that reports "failed" must lead somewhere.
					<Link
						key={d.id}
						href={globalHref(orgSlug, "alerts")}
						className="flex items-start gap-3 border-b border-border/60 px-4 py-3 outline-none transition-colors last:rounded-b-lg last:border-b-0 hover:bg-muted/40 focus-visible:bg-muted/40 focus-visible:ring-[3px] focus-visible:ring-inset focus-visible:ring-ring/50"
					>
						<div className="flex min-w-0 flex-1 flex-col gap-0.5">
							<span className="truncate text-ui-md text-foreground">{d.title}</span>
							<span className="truncate font-mono text-ui-2xs text-muted-foreground">
								{d.event_key} ·{" "}
								<ClockSlot sizer="less than a minute ago" render={() => formatRelative(d.created_at, undefined, formatLocale)} />
							</span>
						</div>
						{/* One status, said once, through the shared badge. A delivery's status is not in the
						    shared map, so its tier is named here. */}
						<StatusBadge status={d.status} tier={DELIVERY_TIER[d.status] ?? "idle"} className="shrink-0" />
					</Link>
				))
			)}
		</AlertsFrame>
	);
}

/** The plan gate: alerting is not on this organization's plan. */
function AlertingUpsell() {
	const t = useTranslations("overview.alerts");
	const { openUpgrade } = useUpgradeSheet();
	return (
		<EmptyState
			className={CARD_EMPTY}
			icon={<BellOff />}
			title={t("gateTitle")}
			description={t("gateDescription")}
			action={
				<Button variant="outline" size="xs" className="gap-1.5 text-xs" onClick={openUpgrade}>
					<Zap className="h-3 w-3" />
					{t("upgrade")}
				</Button>
			}
		/>
	);
}
