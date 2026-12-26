"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The Alerts hub (dataroom/spec/mvp/25): a single page with the three surfaces stacked
// vertically — Policies, Channels, Activity. No KPIs or tabs; navigation is the secondary
// "Alerts" sidebar (components/shell/sidebar-drill.tsx), whose items anchor-scroll to these
// sections and highlight via the shared use-alerts-section store. Each section opens with
// the shared `SectionHeading` (icon + title + description + a Docs link) and NO count: the console
// carries no list counts (maintainer, 2026-11-24, epic #7481; this hub's three pills went in #7489).
// The whole surface is gated behind the `alerting` entitlement (Pro+) and `view_alerts`; the
// ROUTE decides both on the server (page.tsx) and renders this only past them. Its reads are
// prefetched there, so every section paints with its rows (#6125).
//
// This page also OWNS the filter pipeline for all three panels (alerts-filters.ts): the
// hooks mount once here, so the URL-sync effects don't run per panel, and each panel is
// handed its resolved view.

import { coerceEnum } from "@/lib/coerce";
import {
	Activity,
	BookOpen,
	type LucideIcon,
	ShieldAlert,
	Webhook,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { ActivityPanel } from "@/components/alerts/activity-panel";
import { useActivityView } from "@/components/alerts/activity-view";
import {
	useChannelsView,
	usePoliciesView,
} from "@/components/alerts/alerts-filters";
import type { AlertsHub } from "@/components/alerts/alerts-hub";
import { AlertsSkeleton } from "@/components/alerts/alerts-skeleton";
import { ChannelsPanel } from "@/components/alerts/channels-panel";
import { OpenNow } from "@/components/alerts/open-now";
import { PoliciesPanel } from "@/components/alerts/policies-panel";
import type { PolicyFormValues } from "@/components/alerts/policy-form";
import { PolicySheet } from "@/components/alerts/policy-sheet";
import { RoutingMap } from "@/components/alerts/routing-map";
import { ChannelSheet } from "@/components/alerts/channel-sheet";
import { RegionError } from "@repo/ui/region-error";
import { RegionRefusal } from "@/components/errors/region-refusal";
import { isForbidden } from "@/components/overview/overview-reads";
import { FeatureUpsell } from "@/components/settings/upgrade/feature-upsell";
import { NOTICE } from "@/components/gifts/banners/gift-notice-copy";
import { ReadOnlyStrip } from "@/components/gifts/read-only-strip";
import {
	useAlertChannelsPageQuery,
	useAlertPoliciesPageQuery,
	useAlertsSettingsQuery,
} from "@/lib/query/use-alerts-query";
import {
	type AlertsSection,
	useAlertsSection,
} from "@/lib/stores/use-alerts-section";
import { SectionHeading } from "@repo/ui/section-heading";

const SECTIONS: AlertsSection[] = ["open", "policies", "channels", "activity"];

/** The Alerts hub: Policies, Channels and Activity, stacked, each with its own read state. */
export function AlertsPage() {
	const t = useTranslations("alerts.page");
	const settings = useAlertsSettingsQuery();
	// The pristine pages: the universes the panels select and cross-reference against. They are the
	// same keys as each panel's unfiltered view, so these are not extra reads.
	const policiesUniverse = useAlertPoliciesPageQuery({});
	const channelsUniverse = useAlertChannelsPageQuery({});
	// An org whose gifted plan ended is below the plan gate but keeps its hub on view (#8089).
	const lapse = settings.data?.lapse ?? null;
	const alerting = (settings.data?.alerting ?? false) || lapse !== null;
	const setActive = useAlertsSection((s) => s.setActive);
	const setSelectedPolicyId = useAlertsSection((s) => s.setSelectedPolicyId);
	const setSelectedChannelId = useAlertsSection((s) => s.setSelectedChannelId);
	const visible = useRef<Map<string, boolean>>(new Map());
	// The routing map's entry points: a new rule (for a signal, or to a destination), a new destination.
	const [ruleStart, setRuleStart] = useState<Pick<PolicyFormValues, "event_patterns" | "channels"> | null>(null);
	const [addingDestination, setAddingDestination] = useState(false);

	// The console filter standard, resolved once for the whole hub (see alerts-filters.ts).
	const policiesView = usePoliciesView();
	const channelsView = useChannelsView();
	const activityView = useActivityView();

	// Scroll-spy: the top-most in-view section drives the sidebar highlight. Also honour a
	// deep-link hash (e.g. arriving at …/alerts#channels) once on mount.
	useEffect(() => {
		if (!alerting) return;
		const observer = new IntersectionObserver(
			(entries) => {
				for (const e of entries) visible.current.set(e.target.id, e.isIntersecting);
				const top = SECTIONS.find((id) => visible.current.get(id));
				if (top) setActive(top);
			},
			{ rootMargin: "-80px 0px -55% 0px", threshold: 0 },
		);
		for (const id of SECTIONS) {
			const el = document.getElementById(id);
			if (el) observer.observe(el);
		}
		const hash = coerceEnum(
			window.location.hash.slice(1),
			SECTIONS,
			"policies",
		);
		if (SECTIONS.includes(hash)) {
			document
				.getElementById(hash)
				?.scrollIntoView({ behavior: "smooth", block: "start" });
			setActive(hash);
		}
		return () => observer.disconnect();
	}, [alerting, setActive]);

	// The settings are what every section needs (`canManage`, the catalog); they are prefetched, so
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
		return <FeatureUpsell feature="alerting" />;
	}

	const hub: AlertsHub = {
		...settings.data,
		policies: policiesUniverse.data?.rows ?? [],
		policiesKnown: policiesUniverse.data !== undefined,
		channels: channelsUniverse.data?.rows ?? [],
	};
	const scrollTo = (id: AlertsSection) => {
		document
			.getElementById(id)
			?.scrollIntoView({ behavior: "smooth", block: "start" });
		setActive(id);
	};
	// Cross-links: jump to the other section AND select the target so it opens in view.
	const openPolicy = (id?: string) => {
		if (id) setSelectedPolicyId(id);
		scrollTo("policies");
	};
	const openChannel = (id?: string) => {
		if (id) setSelectedChannelId(id);
		scrollTo("channels");
	};

	return (
		<div className="space-y-12">
			{/*
			 * No console page paints a page title any more — the sidebar entry and the breadcrumb
			 * both say "Alerts". A route still needs exactly one `h1` for its outline, though, and
			 * three sections stacked on one page are `h2`s underneath it: without this they are
			 * three orphans. So the landmark exists for a screen reader and is never painted, which
			 * is why it stays a recorded decision in the shared-surface allowlist.
			 */}
			<h1 className="sr-only">{t("title")}</h1>

			{/* The owner's strip; a member reads the shell's own read-only strip (#8089). */}
			{lapse !== null && !lapse.viewerReadOnly ? (
				<ReadOnlyStrip body={NOTICE.readOnlyAlerts} canRestore={lapse.canRestore} />
			) : null}

			{/* Open now sits on top (final design §1 A): what is wrong, before how you get told. */}
			<OpenNow canManage={hub.canManage} />

			<RoutingMap
				policies={hub.policies}
				channels={hub.channels}
				known={hub.policiesKnown && channelsUniverse.data !== undefined}
				canManage={hub.canManage}
				enterprise={hub.advancedAlerting}
				actions={{
					onOpenRule: (id) => openPolicy(id),
					onOpenDestination: (id) => openChannel(id),
					onNewRule: ({ signalKey, channelId }) =>
						setRuleStart({
							event_patterns: signalKey ? [signalKey] : [],
							channels: channelId ? [{ id: channelId }] : [],
						}),
					onAddDestination: () => setAddingDestination(true),
					onShowOpen: () =>
						document.getElementById("alerts-open-now")?.scrollIntoView({ behavior: "smooth", block: "start" }),
				}}
			/>
			{hub.canManage && (
				<>
					<PolicySheet
						open={ruleStart !== null}
						onOpenChange={(o) => !o && setRuleStart(null)}
						hub={hub}
						initial={ruleStart ?? undefined}
						onGoChannels={() => {
							setRuleStart(null);
							setAddingDestination(true);
						}}
					/>
					<ChannelSheet
						open={addingDestination}
						onOpenChange={setAddingDestination}
						encryptionConfigured={hub.encryptionConfigured}
					/>
				</>
			)}

			<section id="policies" className="scroll-mt-4" aria-busy={policiesView.busy}>
				<SectionHeading
					className="mb-4"
					title={sectionTitle(ShieldAlert, t("policies"))}
					description={t("policiesDescription")}
					actions={<DocsLink href="/docs/guides/alerts#policies" label={t("docs")} />}
				/>
				<PoliciesPanel hub={hub} view={policiesView} onOpenChannel={openChannel} />
			</section>

			<section id="channels" className="scroll-mt-4" aria-busy={channelsView.busy}>
				<SectionHeading
					className="mb-4"
					title={sectionTitle(Webhook, t("channels"))}
					description={t("channelsDescription")}
					actions={<DocsLink href="/docs/guides/alerts#channels" label={t("docs")} />}
				/>
				<ChannelsPanel hub={hub} view={channelsView} onOpenPolicy={openPolicy} />
			</section>

			<section id="activity" className="scroll-mt-4" aria-busy={activityView.busy}>
				<SectionHeading
					className="mb-4"
					title={sectionTitle(Activity, t("activity"))}
					description={t("activityDescription")}
					actions={<DocsLink href="/docs/guides/alerts#activity" label={t("docs")} />}
				/>
				<ActivityPanel view={activityView} />
			</section>
		</div>
	);
}

/**
 * The section's icon tile, inline in the SectionHeading title. The hub identifies its three
 * surfaces by icon (the connectors-style group header), and `title` is the only slot that
 * sits on the heading line — so the tile rides there rather than reviving a local header.
 */
function sectionTitle(Icon: LucideIcon, text: string) {
	return (
		<span className="inline-flex items-center gap-2.5">
			<span className="flex size-7 shrink-0 items-center justify-center rounded-md border border-border/60 bg-muted/20 text-muted-foreground">
				<Icon className="size-4" />
			</span>
			{text}
		</span>
	);
}

/** The per-section "Docs" link, rendered in the SectionHeading's actions slot. */
function DocsLink({ href, label }: { href: string; label: string }) {
	return (
		<a
			href={href}
			target="_blank"
			rel="noreferrer"
			className="flex shrink-0 items-center gap-1.5 rounded-md border border-border/60 bg-muted/20 px-2.5 py-1.5 text-muted-foreground text-xs transition-colors hover:text-foreground"
		>
			<BookOpen className="size-3.5" />
			{label}
		</a>
	);
}
