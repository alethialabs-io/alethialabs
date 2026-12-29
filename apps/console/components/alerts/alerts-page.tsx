"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The Alerts page (dataroom/spec/mvp/25, final design): ONE live page. "Open now" sits on top —
// what is wrong right now — and "How you get told", the routing map, under it. There is no
// sub-navigation and no other section: rules, destinations, alerts and deliveries open as
// dialogs addressed in the URL (alerts-overlay.ts), so a link to one is a link to that dialog.
// The whole surface is gated behind the `alerting` entitlement (Pro+) and `view_alerts`; the
// ROUTE decides both on the server (page.tsx) and renders this only past them. Its reads are
// prefetched there, so the page paints with its rows (#6125).

import { useTranslations } from "next-intl";
import type { AlertsHub } from "@/components/alerts/alerts-hub";
import { AlertsSkeleton } from "@/components/alerts/alerts-skeleton";
import { OpenNow } from "@/components/alerts/open-now";
import { RoutingMap } from "@/components/alerts/routing-map";
import { useAlertsOverlay } from "@/components/alerts/alerts-overlay";
import { RuleDialogs } from "@/components/alerts/rule-dialog";
import { DestinationDialogs } from "@/components/alerts/destination-dialogs";
import { AlertDetailDialogs } from "@/components/alerts/alert-detail-dialogs";
import { KeysDialog } from "@/components/alerts/keys-dialog";
import { RecommendedDialog } from "@/components/alerts/recommended-dialog";
import { RegionError } from "@repo/ui/region-error";
import { RegionRefusal } from "@/components/errors/region-refusal";
import { isForbidden } from "@/components/overview/overview-reads";
import { AlertsUpsell } from "@/components/alerts/alerts-upsell";
import { NOTICE } from "@/components/gifts/banners/gift-notice-copy";
import { ReadOnlyStrip } from "@/components/gifts/read-only-strip";
import {
	useAlertChannelsPageQuery,
	useAlertPoliciesPageQuery,
	alertsKeys,
	useAlertsSettingsQuery,
} from "@/lib/query/use-alerts-query";
import { turnOnRecommendedRules } from "@/app/server/actions/alerts";
import { useActionMutation } from "@/lib/actions/use-action-mutation";

/** The Alerts page: Open now over the routing map, with the rule, destination and alert dialogs. */
export function AlertsPage() {
	const t = useTranslations("alerts.page");
	const settings = useAlertsSettingsQuery();
	// The pristine pages: the org's rules and destinations, which the routing map draws and the
	// dialogs select and cross-reference against. The route prefetches exactly these keys.
	const policiesUniverse = useAlertPoliciesPageQuery({});
	const channelsUniverse = useAlertChannelsPageQuery({});
	// An org whose gifted plan ended is below the plan gate but keeps its hub on view (#8089).
	const lapse = settings.data?.lapse ?? null;
	const alerting = (settings.data?.alerting ?? false) || lapse !== null;
	// The routing map's entry points: a new rule (for a signal, or to a destination), a new destination.
	const overlay = useAlertsOverlay();
	// The fresh map's one click: all six recommended rules to Owners and admins. The rules appearing
	// on the map is the confirmation, so it raises no toast.
	const recommended = useActionMutation(turnOnRecommendedRules, { invalidates: alertsKeys(), outcome: { on: "screen" } });

	// The settings are what the whole page needs (`canManage`, the catalog); they are prefetched, so
	// this is a client-side safety net — a permission revoked or a plan changed while the tab was
	// open, or a prefetch that failed. Each answer is its own render (RUBRIC B4).
	if (settings.data === undefined) {
		if (!settings.isError) return <AlertsSkeleton />;
		// The same refusal the route's server gate renders, so a permission revoked while the tab
		// was open reads exactly as arriving without it does.
		if (isForbidden(settings.error)) {
			return <RegionRefusal refusal="forbidden" subject={t("noun")} />;
		}
		return <RegionError title={t("loadFailed")} onRetry={() => void settings.refetch()} />;
	}
	if (!alerting) {
		return <AlertsUpsell />;
	}

	const hub: AlertsHub = {
		...settings.data,
		policies: policiesUniverse.data?.rows ?? [],
		policiesKnown: policiesUniverse.data !== undefined,
		channels: channelsUniverse.data?.rows ?? [],
	};

	return (
		<div className="space-y-12">
			{/*
			 * No console page paints a page title any more — the sidebar entry and the breadcrumb
			 * both say "Alerts". A route still needs exactly one `h1` for its outline, though, and
			 * the page's two sections are `h2`s underneath it: without this they are two orphans.
			 * So the landmark exists for a screen reader and is never painted, which is why it stays
			 * a recorded decision in the shared-surface allowlist.
			 */}
			<h1 className="sr-only">{t("title")}</h1>

			{/* The owner's strip; a member reads the shell's own read-only strip (#8089). */}
			{lapse !== null && !lapse.viewerReadOnly ? (
				<ReadOnlyStrip body={NOTICE.readOnlyAlerts} canRestore={lapse.canRestore} />
			) : null}

			{/* Open now sits on top (final design §1 A): what is wrong, before how you get told. */}
			<OpenNow
				canRespond={hub.canRespond}
				watching={hub.policiesKnown ? hub.policies.filter((p) => p.enabled).length : null}
			/>

			<RoutingMap
				policies={hub.policies}
				channels={hub.channels}
				known={hub.policiesKnown && channelsUniverse.data !== undefined}
				canManage={hub.canManage}
				enterprise={hub.advancedAlerting}
				actions={{
					// The map is the page, so each opens a new stack of layers (`start`).
					onOpenRule: (id) => overlay.start({ rule: id }),
					onOpenDestination: (id) => overlay.start({ open: id }),
					onNewRule: ({ signalKey, channelId }) =>
						overlay.start({ new: "1", with: signalKey ?? null, to: channelId ?? null }),
					onAddDestination: () => overlay.start({ add: "1" }),
					onShowOpen: () =>
						document.getElementById("alerts-open-now")?.scrollIntoView({ behavior: "smooth", block: "start" }),
					onChooseRecommended: () => overlay.start({ recommended: "1" }),
					onTurnOnRecommended: () => recommended.submit({}),
					turningOnRecommended: recommended.isPending,
				}}
			/>
			<AlertDetailDialogs canManage={hub.canManage} canRespond={hub.canRespond} />
			<RuleDialogs hub={hub} />
			<DestinationDialogs hub={hub} />
			<KeysDialog canRespond={hub.canRespond} />
			<RecommendedDialog hub={hub} />
		</div>
	);
}

