"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Alerts page below the plan gate (alerts final design §3 "Hobby"; P2-5). Instead of a bare upsell
// panel, the page says what alerting does, names the destinations it reaches, offers the plan's
// shared upgrade actions, and shows an inert, faded example of the page with it on — the two sections
// a Pro organization gets, drawn from the real catalogue rather than described.
//
// The example is an illustration, not data: it is `inert` (nothing in it takes focus or a click) and
// hidden from assistive technology, which reads the head instead. Nothing in it is read from the
// server, so an organization below the gate costs no alerting read at all.

import { useTranslations } from "next-intl";
import { ChannelIcon } from "@/components/alerts/channel-icon";
import { SEVERITY_TIER } from "@/components/alerts/severity";
import { UpsellActions } from "@/components/settings/upgrade/upsell-actions";
import { CHANNEL_TYPE_NAMES } from "@/lib/alerts/destination-types";
import { MAP_GROUPS, MAP_SIGNALS, type MapSignalId } from "@/lib/alerts/map-catalogue";
import type { AlertChannelType, AlertSeverity } from "@/lib/db/schema/enums";
import { SectionHeading } from "@repo/ui/section-heading";
import { StatusBadge } from "@repo/ui/status-badge";

/** The destinations the head names, in the order an on-call team reaches for them. */
const SHOWN_DESTINATIONS: readonly AlertChannelType[] = ["pagerduty", "incident_io", "teams", "googlechat", "mattermost", "webhook", "email"];

/** The example's open alerts: a signal from the catalogue, where it is, and how loud. */
const EXAMPLE_OPEN: ReadonlyArray<{ signal: MapSignalId; where: string; severity: AlertSeverity }> = [
	{ signal: "deployFailed", where: "payments / production", severity: "critical" },
	{ signal: "driftDetected", where: "checkout / production", severity: "warning" },
	{ signal: "approvalWaiting", where: "platform / staging", severity: "warning" },
];

/** How many signals a Pro plan watches: the alert signals outside the Enterprise pack. */
export const PRO_SIGNAL_COUNT = MAP_SIGNALS.filter((s) => s.kind === "alert" && s.plan === "pro").length;

/** The Alerts page for an organization whose plan does not include alerting. */
export function AlertsUpsell() {
	const t = useTranslations("alerts.upsell");
	const tm = useTranslations("alerts.map");
	const to = useTranslations("alerts.open");
	return (
		<div className="space-y-6">
			<section aria-labelledby="alerts-upsell-head" className="flex flex-wrap items-start gap-4 rounded-lg border border-border p-4">
				<div className="min-w-0 flex-1 space-y-2">
					<SectionHeading id="alerts-upsell-head" level={2} title={t("lede")} />
					<p className="max-w-prose text-ui-sm text-muted-foreground">{t("body", { n: PRO_SIGNAL_COUNT })}</p>
					<ul aria-label={t("destinations")} className="flex flex-wrap gap-3 pt-1">
						{SHOWN_DESTINATIONS.map((type) => (
							<li key={type} className="flex items-center gap-1.5 text-ui-sm text-muted-foreground">
								<ChannelIcon type={type} size={14} />
								{CHANNEL_TYPE_NAMES[type]}
							</li>
						))}
					</ul>
				</div>
				<UpsellActions feature="alerting" />
			</section>

			<div
				inert
				aria-hidden="true"
				data-slot="alerts-upsell-example"
				className="pointer-events-none relative select-none space-y-6 after:absolute after:inset-x-0 after:bottom-0 after:h-32 after:bg-gradient-to-b after:from-transparent after:to-background"
			>
				<section className="space-y-3">
					<SectionHeading level={2} title={to("title")} />
					<ul className="divide-y divide-border rounded-lg border border-border">
						{EXAMPLE_OPEN.map((a) => (
							<li key={a.signal} className="flex items-center gap-3 px-3 py-2 text-ui-sm">
								<StatusBadge status={a.severity} tier={SEVERITY_TIER[a.severity]} label={tm(`signal.${a.signal}`)} />
								<span className="text-muted-foreground">{a.where}</span>
							</li>
						))}
					</ul>
				</section>
				<section className="space-y-3">
					<SectionHeading level={2} title={tm("title")} />
					<ul className="divide-y divide-border rounded-lg border border-border">
						{MAP_GROUPS.filter((g) => !g.builtin).map((g) => (
							<li key={g.id} className="flex items-baseline gap-3 px-3 py-2 text-ui-sm">
								<span className="w-32 shrink-0 font-medium">{tm(`group.${g.id}`)}</span>
								<span className="text-muted-foreground">
									{g.signals.map((s) => tm(`signal.${s.id}`)).join(" · ")}
								</span>
							</li>
						))}
					</ul>
				</section>
			</div>
		</div>
	);
}
