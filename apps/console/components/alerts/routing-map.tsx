"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Alerts page · How you get told (alerts final design §1 A + B, §3, §5; P2-2). The routing as three
// columns — what happens, the rule that watches it, who is told — joined by drawn paths.
//
// - Signal groups start collapsed: one node per group, its paths merged, saying how many of its
//   signals are routed and how many alerts are open. A group opens in place (`aria-expanded`).
// - "Show signals that reach nobody" (`?coverage=1`) opens the groups that hold an unrouted signal
//   and lists those signals, each with a `+` that starts a rule for it. An Enterprise signal on a
//   lower plan reaches nobody and has no `+`.
// - A rule's node states its signals and destinations in words (its accessible name); the paths are
//   `aria-hidden`. Hovering or focusing any node highlights the paths through it.
// - The built-in rule "Problems with alerting" is drawn locked; it has no alert_rules row.
// - Nothing sits there for nothing: the fix for a noisy rule lives on its alert in Open now, so the
//   map shows only the volume; a failing destination says since when.

import { Button } from "@repo/ui/button";
import { RegionError } from "@repo/ui/region-error";
import { SectionHeading } from "@repo/ui/section-heading";
import { RECOMMENDED_RULES } from "@/lib/alerts/recommended";
import { Skeleton } from "@repo/ui/skeleton";
import { StatusBadge } from "@repo/ui/status-badge";
import { Switch } from "@repo/ui/switch";
import { cn } from "@repo/ui/utils";
import { useQuery } from "@tanstack/react-query";
import { Bell, ChevronDown, ChevronRight, Lock, Plus } from "lucide-react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useTranslations } from "next-intl";
import { type ReactNode, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ChannelDTO, PolicyDTO } from "@/app/server/actions/alerts";
import { ChannelIcon } from "@/components/alerts/channel-icon";
import { SEVERITY_TIER } from "@/components/alerts/severity";
import { CHANNEL_TYPE_NAMES } from "@/lib/alerts/destination-types";
import { MAP_GROUPS, type MapGroup, type MapSignal, signalsRoutedBy } from "@/lib/alerts/map-catalogue";
import { orpc } from "@/lib/rpc/client";
import { useRelativeTime } from "@/components/time/relative-time";

/** The URL key of the coverage toggle (§4). */
const COVERAGE_PARAM = "coverage";

/** The built-in rule's node id; it has no alert_rules row. */
const BUILTIN_RULE = "builtin";
/** The static destinations every org has. */
const INAPP = "inapp";
const OWNERS = "owners";

/** One rule as the map draws it. */
interface MapRule {
	id: string;
	name: string;
	builtin: boolean;
	enabled: boolean;
	signals: MapSignal[];
	destinationIds: string[];
	scope: "all" | "production" | "nonprod" | "chosen" | "org";
	fired7d: number;
	today: number;
	usual: number;
	noisy: boolean;
}

/** One edge between two node ids, for a rule. */
interface MapEdge {
	from: string;
	to: string;
	rule: string;
	width: number;
	tone: "" | "off" | "bad" | "hot";
}

/** What the map's entry points ask the page to open. */
export interface RoutingMapActions {
	/** Open a rule. The built-in rule is read-only and never opens. */
	onOpenRule: (ruleId: string) => void;
	/** Open a destination. */
	onOpenDestination: (channelId: string) => void;
	/** Start a rule, optionally for a signal key or to a destination. */
	onNewRule: (start: { signalKey?: string; channelId?: string }) => void;
	/** Add a destination. */
	onAddDestination: () => void;
	/** Show the open alerts (a firing signal's node). */
	onShowOpen: () => void;
	/** Open the recommended rules dialog (`?recommended=1`). */
	onChooseRecommended: () => void;
	/** Turn on every recommended rule at once, to Owners and admins. */
	onTurnOnRecommended: () => void;
	/** Whether that one click is in flight. */
	turningOnRecommended: boolean;
}

/** How a rule's environment scope reads. */
function scopeOf(p: PolicyDTO): MapRule["scope"] {
	if (p.match.environment_ids?.length) return "chosen";
	const stages = p.match.stages ?? [];
	if (stages.length === 1) return stages[0] === "production" ? "production" : "nonprod";
	return "all";
}

/** The map's rules: the org's, then the built-in. Noisy, then broken, then on, then off. */
function mapRules(
	policies: readonly PolicyDTO[],
	stats: ReadonlyMap<string, { fired7d: number; today: number; usual: number }>,
	noisy: ReadonlySet<string>,
	failing: ReadonlySet<string>,
	ownersId: string,
	builtinName: string,
): MapRule[] {
	const rules = policies.map((p): MapRule => {
		const st = stats.get(p.id);
		return {
			id: p.id,
			name: p.name,
			builtin: false,
			enabled: p.enabled,
			signals: signalsRoutedBy(p.event_patterns),
			destinationIds: p.channelIds,
			scope: scopeOf(p),
			fired7d: st?.fired7d ?? 0,
			today: st?.today ?? 0,
			usual: st?.usual ?? 0,
			noisy: noisy.has(p.id),
		};
	});
	const rank = (r: MapRule) =>
		(r.noisy && r.enabled ? 0 : 4) + (r.destinationIds.some((d) => failing.has(d)) ? 0 : 2) + (r.enabled ? 0 : 1);
	rules.sort((a, b) => rank(a) - rank(b));
	const builtinGroup = MAP_GROUPS.find((g) => g.builtin);
	rules.push({
		id: BUILTIN_RULE,
		name: builtinName,
		builtin: true,
		enabled: true,
		signals: [...(builtinGroup?.signals ?? [])],
		destinationIds: [ownersId, INAPP],
		scope: "org",
		fired7d: 0,
		today: 0,
		usual: 0,
		noisy: false,
	});
	return rules;
}

/** One destination node. */
interface MapDestination {
	id: string;
	name: string;
	sub: string;
	type: ChannelDTO["type"] | null;
	/** The destination's row; absent for In-app and a built-in Owners and admins with no row. */
	channel?: ChannelDTO;
}

/**
 * The paths: each rule from the node its signals draw from (the signal's own when its group is
 * open, the group's when closed, one path per group) to each destination it tells. Thicker for a
 * rule that fired more; dashed when off or paused; dark when an alert is open or a destination fails.
 */
function buildEdges(
	rules: readonly MapRule[],
	openGroups: ReadonlySet<string>,
	destinationIds: ReadonlySet<string>,
	paused: ReadonlySet<string>,
	failing: ReadonlyMap<string, string>,
	openBySignal: ReadonlyMap<string, number>,
): MapEdge[] {
	const signalNode = new Map<string, string>();
	for (const g of MAP_GROUPS)
		for (const s of g.signals) signalNode.set(s.key, openGroups.has(g.id) ? `s-${s.id}` : `g-${g.id}`);
	const isFiring = (key: string) => (openBySignal.get(key) ?? 0) > 0;
	const edges: MapEdge[] = [];
	const seen = new Set<string>();
	for (const r of rules) {
		const width = !r.enabled ? 1.25 : r.fired7d > 100 ? 4 : r.fired7d > 20 ? 2.5 : r.fired7d > 5 ? 1.75 : 1.25;
		const firing = r.signals.some((s) => isFiring(s.key));
		for (const s of r.signals) {
			const from = signalNode.get(s.key);
			if (!from || seen.has(`${from}>${r.id}`)) continue;
			seen.add(`${from}>${r.id}`);
			edges.push({ from, to: `r-${r.id}`, rule: r.id, width, tone: !r.enabled ? "off" : isFiring(s.key) ? "hot" : "" });
		}
		for (const d of r.destinationIds) {
			if (!destinationIds.has(d)) continue;
			edges.push({
				from: `r-${r.id}`,
				to: `d-${d}`,
				rule: r.id,
				width,
				tone: !r.enabled || paused.has(d) ? "off" : failing.has(d) ? "bad" : firing ? "hot" : "",
			});
		}
	}
	return edges;
}

/** The How you get told section. */
export function RoutingMap({
	policies,
	channels,
	known,
	canManage,
	enterprise,
	actions,
}: {
	policies: readonly PolicyDTO[];
	channels: readonly ChannelDTO[];
	/** Whether `policies` is an answer (false while pending or failed). */
	known: boolean;
	canManage: boolean;
	/** Whether the plan routes Enterprise signals. */
	enterprise: boolean;
	actions: RoutingMapActions;
}) {
	const rel = useRelativeTime();
	const t = useTranslations("alerts.map");
	const tr = useTranslations("alerts.recommended");
	const routing = useQuery(orpc.alerts.routing.queryOptions());
	const statsRead = useQuery(orpc.alerts.ruleStats.queryOptions());
	const params = useSearchParams();
	const router = useRouter();
	const pathname = usePathname();
	const coverage = params.get(COVERAGE_PARAM) === "1";
	const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
	const [hot, setHot] = useState<string | null>(null);
	const coverageId = useId();

	/** Turns the coverage toggle on or off in the URL (replace: it is a view, not a step). */
	const setCoverage = (on: boolean) => {
		const next = new URLSearchParams(params);
		if (on) next.set(COVERAGE_PARAM, "1");
		else next.delete(COVERAGE_PARAM);
		const qs = next.toString();
		router.replace(qs ? `${pathname}?${qs}` : pathname, { scroll: false });
	};

	const ownersChannel = channels.find((c) => c.audience === "owners_and_admins");
	const ownersId = ownersChannel?.id ?? OWNERS;
	const failing = useMemo(
		() => new Map((routing.data?.failing ?? []).map((f) => [f.channelId, f.since])),
		[routing.data],
	);
	const openBySignal = useMemo(
		() => new Map((routing.data?.openBySignal ?? []).map((o) => [o.signal, o.open])),
		[routing.data],
	);
	const rules = useMemo(() => {
		const stats = new Map(
			(statsRead.data ?? []).map((s) => {
				const prior = s.daily.slice(0, -1);
				const usual = prior.length ? Math.round(prior.reduce((a, b) => a + b, 0) / prior.length) : 0;
				return [s.ruleId, { fired7d: s.fired7d, today: s.today, usual }];
			}),
		);
		return mapRules(
			policies,
			stats,
			new Set(routing.data?.noisyRuleIds ?? []),
			new Set(failing.keys()),
			ownersId,
			t("builtinRule"),
		);
	}, [policies, statsRead.data, routing.data, failing, ownersId, t]);

	// Only rules that are on route: an off rule is drawn, but its signals still reach nobody.
	const routed = useMemo(
		() => new Set(rules.filter((r) => r.enabled).flatMap((r) => r.signals.map((s) => s.key))),
		[rules],
	);
	const drawn = useMemo(() => new Set(rules.flatMap((r) => r.signals.map((s) => s.key))), [rules]);

	// The groups that are open: by hand, or because coverage shows an unrouted signal in them.
	const openGroups = useMemo(
		() =>
			new Set(
				MAP_GROUPS.filter(
					(g) =>
						expanded.has(g.id) ||
						(coverage && g.signals.some((s) => s.kind !== "builtin" && !routed.has(s.key))),
				).map((g) => g.id),
			),
		[expanded, coverage, routed],
	);
	/** Whether group `g` is open. */
	const isOpen = (g: MapGroup) => openGroups.has(g.id);
	/** Opens or closes group `g`. */
	const toggleGroup = (g: MapGroup) =>
		setExpanded((prev) => {
			const next = new Set(prev);
			if (isOpen(g)) next.delete(g.id);
			else next.add(g.id);
			return next;
		});

	const destinations = useMemo(
		(): MapDestination[] => [
			{ id: INAPP, name: t("inapp"), sub: t("inappSub"), type: null },
			...(ownersChannel ? [] : [{ id: OWNERS, name: t("owners"), sub: t("ownersSub"), type: "email" as const }]),
			...channels.map((c) => ({
				id: c.id,
				name: c.name,
				sub: c.audience === "owners_and_admins" ? t("ownersSub") : CHANNEL_TYPE_NAMES[c.type],
				type: c.type,
				channel: c,
			})),
		],
		[channels, ownersChannel, t],
	);
	const paused = useMemo(() => new Set(channels.filter((c) => !c.enabled).map((c) => c.id)), [channels]);
	const edges = useMemo(
		() => buildEdges(rules, openGroups, new Set(destinations.map((d) => d.id)), paused, failing, openBySignal),
		[rules, openGroups, destinations, paused, failing, openBySignal],
	);

	/** The rules a node's paths belong to, for the highlight. */
	const rulesThrough = (node: string): Set<string> =>
		new Set(edges.filter((e) => e.from === node || e.to === node).map((e) => e.rule));
	const lit = hot ? rulesThrough(hot) : null;
	const isLit = (node: string) => lit !== null && edges.some((e) => lit.has(e.rule) && (e.from === node || e.to === node));
	const hover = (node: string) => ({
		onMouseEnter: () => setHot(node),
		onMouseLeave: () => setHot(null),
		onFocus: () => setHot(node),
		onBlur: () => setHot(null),
	});

	const unroutedCount = MAP_GROUPS.flatMap((g) => g.signals).filter(
		(s) => s.kind !== "builtin" && !routed.has(s.key),
	).length;

	// A new organization has no rule of its own yet: the recommended rules lead — turn on all six in
	// one click, or choose — and a rule or destination of its own stays one click away beside them.
	const fresh = known && policies.length === 0;
	// The coverage switch sits inline with the section's buttons, with how many signals reach nobody
	// (alerts final design §3: "Show signals that reach nobody 2").
	const coverageSwitch =
		unroutedCount > 0 && known ? (
			<span className="flex items-center gap-2 text-ui-sm text-text-secondary">
				<Switch aria-labelledby={coverageId} checked={coverage} onCheckedChange={setCoverage} />
				<span id={coverageId}>{t("coverage")}</span>
				<span className="font-mono text-ui-xs tabular-nums text-text-tertiary">{unroutedCount}</span>
			</span>
		) : null;
	const aside = canManage ? (
		<div className="flex flex-wrap items-center gap-2">
			{coverageSwitch}
			<Button size="sm" variant="ghost" onClick={actions.onAddDestination}>
				<Plus className="size-3.5" aria-hidden />
				{t("newDestination")}
			</Button>
			<Button size="sm" variant={fresh ? "ghost" : "outline"} onClick={() => actions.onNewRule({})}>
				<Plus className="size-3.5" aria-hidden />
				{t("newRule")}
			</Button>
			{fresh && (
				<>
					<Button size="sm" variant="outline" onClick={actions.onChooseRecommended}>
						{tr("choose")}
					</Button>
					<Button size="sm" pending={actions.turningOnRecommended} onClick={actions.onTurnOnRecommended}>
						{tr("turnOn", { n: RECOMMENDED_RULES.length })}
					</Button>
				</>
			)}
		</div>
	) : (
		coverageSwitch ?? undefined
	);

	return (
		<section aria-labelledby="alerts-routing" className="space-y-3">
			<SectionHeading
				id="alerts-routing"
				title={t("title")}
				description={canManage && fresh ? tr("ordinary") : undefined}
				actions={aside}
			/>
			{!known || routing.isPending ? (
				<Skeleton className="h-64 w-full" />
			) : routing.isError ? (
				<RegionError title={t("loadFailed")} onRetry={() => void routing.refetch()} />
			) : (
				// The map in its own bordered panel (alerts final design §3).
				<div className="rounded-md border border-border p-4">
				<MapCanvas edges={edges} lit={lit}>
					<MapColumn title={t("colSignals")}>
						{MAP_GROUPS.map((g) => {
							const shown = g.signals.filter((s) => drawn.has(s.key) || (coverage && s.kind !== "builtin"));
							if (shown.length === 0) return null;
							const open = g.signals.reduce((n, s) => n + (openBySignal.get(s.key) ?? 0), 0);
							const routedHere = g.signals.filter((s) => routed.has(s.key)).length;
							if (!isOpen(g)) {
								const node = `g-${g.id}`;
								return (
									<button
										key={g.id}
										type="button"
										data-node={node}
										aria-expanded={false}
										onClick={() => toggleGroup(g)}
										{...hover(node)}
										className={nodeClass(isLit(node), lit !== null)}
									>
										<ChevronRight className="size-3.5 shrink-0" aria-hidden />
										<span className="min-w-0 flex-1">
											<span className="block font-medium">{t(`group.${g.id}`)}</span>
											<span className="block text-ui-xs text-muted-foreground">
												{routedHere === g.signals.length
													? t("groupAll", { total: g.signals.length })
													: t("groupCount", { routed: routedHere, total: g.signals.length })}
												{g.builtin && ` · ${t("builtIn")}`}
											</span>
										</span>
										{open > 0 && <span className="text-ui-xs font-medium">{t("openCount", { n: open })}</span>}
									</button>
								);
							}
							return (
								<div key={g.id} className="space-y-1">
									<button
										type="button"
										aria-expanded
										onClick={() => toggleGroup(g)}
										className="flex items-center gap-1 text-ui-xs font-medium text-muted-foreground"
									>
										<ChevronDown className="size-3" aria-hidden />
										{t(`group.${g.id}`)}
										{g.builtin && ` · ${t("builtIn")}`}
									</button>
									{shown.map((s) => (
										<SignalNode
											key={s.id}
											signal={s}
											routed={routed.has(s.key)}
											open={(openBySignal.get(s.key) ?? 0) > 0}
											startable={canManage && (s.plan !== "enterprise" || enterprise)}
											lit={isLit(`s-${s.id}`)}
											dim={lit !== null}
											hover={hover(`s-${s.id}`)}
											onStart={() => actions.onNewRule({ signalKey: s.key })}
											onShowOpen={actions.onShowOpen}
										/>
									))}
								</div>
							);
						})}
					</MapColumn>
					<MapColumn title={t("colRules")}>
						{rules.map((r) => {
							const node = `r-${r.id}`;
							const signals = r.signals.map((s) => t(`signal.${s.id}`)).join(", ");
							const to =
								r.destinationIds
									.map((d) => destinations.find((x) => x.id === d)?.name)
									.filter(Boolean)
									.join(", ") || t("nobodyYet");
							const label = t(r.enabled ? "ruleLabel" : "ruleLabelOff", { rule: r.name, signals, destinations: to });
							const meta = r.builtin
								? t("builtinMeta")
								: !r.enabled
									? t("ruleOff")
									: `${t(scopeKey(r.scope))} · ${t("fired", { n: r.fired7d })}`;
							return (
								<button
									key={r.id}
									type="button"
									data-node={node}
									aria-label={label}
									onClick={() => actions.onOpenRule(r.builtin ? `builtin:${r.id}` : r.id)}
									{...hover(node)}
									className={cn(nodeClass(isLit(node), lit !== null), !r.enabled && "border-dashed")}
								>
									<span className="min-w-0 flex-1">
										<span className="flex items-center gap-1.5 font-medium">
											{r.builtin && <Lock className="size-3" aria-hidden />}
											{r.name}
										</span>
										<span className="block text-ui-xs text-muted-foreground">{meta}</span>
										{r.noisy && r.enabled && (
											<span className="block text-ui-xs">{t("loud", { today: r.today, usual: r.usual })}</span>
										)}
									</span>
								</button>
							);
						})}
					</MapColumn>
					<MapColumn title={t("colDestinations")}>
						{destinations.map((d) => {
							const node = `d-${d.id}`;
							const since = failing.get(d.id);
							const isPaused = paused.has(d.id);
							const openable = d.channel !== undefined;
							return (
								<div key={d.id} className="group/dest relative">
									<button
										type="button"
										data-node={node}
										onClick={() => openable && actions.onOpenDestination(d.id)}
										aria-disabled={!openable || undefined}
										{...hover(node)}
										className={nodeClass(isLit(node), lit !== null)}
									>
										{/* Each destination on its own icon tile (alerts final design §3). */}
										<span className="flex size-7 shrink-0 items-center justify-center rounded-md border border-border bg-muted">
											{d.type ? <ChannelIcon type={d.type} size={15} active={!isPaused} /> : <Bell className="size-3.5" aria-hidden />}
										</span>
										<span className="min-w-0 flex-1">
											<span className="block truncate font-medium">{d.name}</span>
											<span className="block truncate text-ui-xs text-muted-foreground">{d.sub}</span>
											{since && (
												<span className="flex items-center gap-1 text-ui-xs">
													<StatusBadge status="failed" tier="failed" showLabel={false} />
													{t("failingSince", { when: rel(since) })}
												</span>
											)}
											{isPaused && (
												<span className="flex items-center gap-1 text-ui-xs text-muted-foreground">
													<StatusBadge status="disabled" tier="disabled" showLabel={false} />
													{t("paused")}
												</span>
											)}
										</span>
									</button>
									{canManage && d.id !== INAPP && (
										<Button
											size="icon-xs"
											variant="ghost"
											aria-label={t("newRuleTo", { name: d.name })}
											title={t("newRuleTo", { name: d.name })}
											onClick={() => actions.onNewRule({ channelId: d.channel?.id })}
											className="absolute top-1/2 -left-3 -translate-y-1/2 opacity-0 group-focus-within/dest:opacity-100 group-hover/dest:opacity-100"
										>
											<Plus className="size-3" aria-hidden />
										</Button>
									)}
								</div>
							);
						})}
					</MapColumn>
				</MapCanvas>
				</div>
			)}
		</section>
	);
}

/** The i18n key of a scope. */
function scopeKey(scope: MapRule["scope"]) {
	return ({ all: "scopeAll", production: "scopeProduction", nonprod: "scopeNonprod", chosen: "scopeChosen", org: "scopeOrg" } as const)[scope];
}

/** A node's classes: lit nodes stand out while something is highlighted, the rest recede. */
function nodeClass(lit: boolean, dimming: boolean): string {
	return cn(
		"relative z-10 flex w-full items-center gap-2 rounded-md border border-border bg-background px-2.5 py-2 text-left text-ui-sm outline-none transition-opacity focus-visible:ring-2 focus-visible:ring-ring",
		dimming && !lit && "opacity-50",
		lit && "border-foreground",
	);
}

/** One signal in an open group: routed, firing, or reaching nobody (with its `+`). */
function SignalNode({
	signal: s,
	routed,
	open,
	startable,
	lit,
	dim,
	hover,
	onStart,
	onShowOpen,
}: {
	signal: MapSignal;
	routed: boolean;
	open: boolean;
	startable: boolean;
	lit: boolean;
	dim: boolean;
	hover: Record<string, () => void>;
	onStart: () => void;
	onShowOpen: () => void;
}) {
	const t = useTranslations("alerts.map");
	const label = t(`signal.${s.id}`);
	const node = `s-${s.id}`;
	if (!routed && s.kind !== "builtin") {
		return (
			<button
				type="button"
				data-node={node}
				onClick={() => startable && onStart()}
				aria-disabled={!startable || undefined}
				aria-label={startable ? t("startRuleFor", { signal: label }) : t("reachesNobody", { signal: label })}
				{...hover}
				className={cn(nodeClass(lit, dim), "border-dashed text-muted-foreground")}
			>
				<StatusBadge status={s.severity} tier={SEVERITY_TIER[s.severity]} showLabel={false} />
				<span className="flex-1">{label}</span>
				{s.plan === "enterprise" && !startable ? (
					<span className="text-ui-xs">{t("enterprise")}</span>
				) : startable ? (
					<Plus className="size-3.5" aria-hidden />
				) : null}
			</button>
		);
	}
	return (
		<button
			type="button"
			data-node={node}
			onClick={() => open && onShowOpen()}
			{...hover}
			className={nodeClass(lit, dim)}
		>
			<StatusBadge status={s.severity} tier={SEVERITY_TIER[s.severity]} showLabel={false} />
			<span className="flex-1">{label}</span>
			{open ? (
				<span className="text-ui-xs font-medium">{t("open")}</span>
			) : s.kind === "notice" ? (
				<span className="text-ui-xs text-muted-foreground">{t("notice")}</span>
			) : null}
		</button>
	);
}

/** One of the three columns. */
function MapColumn({ title, children }: { title: string; children: ReactNode }) {
	return (
		<div className="flex min-w-0 flex-col gap-2">
			<p className="font-mono text-ui-2xs font-medium uppercase tracking-[0.08em] text-text-tertiary">{title}</p>
			{children}
		</div>
	);
}

/**
 * The three columns and the paths between their nodes. Paths are measured from the nodes'
 * `data-node` boxes after layout, and again whenever the canvas resizes; they are decoration
 * (`aria-hidden`), since every rule node names its signals and destinations in words.
 */
function MapCanvas({
	edges,
	lit,
	children,
}: {
	edges: readonly MapEdge[];
	lit: ReadonlySet<string> | null;
	children: ReactNode;
}) {
	const box = useRef<HTMLDivElement>(null);
	const [paths, setPaths] = useState<{ key: string; d: string; edge: MapEdge }[]>([]);
	useLayoutEffect(() => {
		const el = box.current;
		if (!el) return;
		/** Measures every edge's endpoints and draws a curve between them. */
		const measure = () => {
			const origin = el.getBoundingClientRect();
			const at = (node: string) => el.querySelector<HTMLElement>(`[data-node="${node}"]`)?.getBoundingClientRect();
			const next = edges.flatMap((e, i) => {
					const a = at(e.from);
					const b = at(e.to);
					if (!a || !b) return [];
					const x1 = a.right - origin.left;
					const y1 = a.top + a.height / 2 - origin.top;
					const x2 = b.left - origin.left;
					const y2 = b.top + b.height / 2 - origin.top;
					const dx = (x2 - x1) / 2;
					return [{ key: `${e.from}>${e.to}>${i}`, d: `M${x1},${y1} C${x1 + dx},${y1} ${x2 - dx},${y2} ${x2},${y2}`, edge: e }];
				});
			// Equal paths keep the old state, so a parent that rebuilds equal edges cannot loop.
			setPaths((prev) => (JSON.stringify(prev) === JSON.stringify(next) ? prev : next));
		};
		measure();
		const observer = new ResizeObserver(measure);
		observer.observe(el);
		return () => observer.disconnect();
	}, [edges]);
	return (
		<div ref={box} className="relative grid gap-x-16 gap-y-4 md:grid-cols-3">
			<svg className="pointer-events-none absolute inset-0 hidden size-full md:block" aria-hidden="true">
				{paths.map(({ key, d, edge }) => (
					<path
						key={key}
						d={d}
						fill="none"
						strokeWidth={edge.width}
						strokeDasharray={edge.tone === "off" ? "4 4" : undefined}
						className={cn(
							"transition-opacity",
							edge.tone === "bad" || edge.tone === "hot" ? "stroke-foreground" : "stroke-border",
							lit !== null && !lit.has(edge.rule) && "opacity-20",
						)}
					/>
				))}
			</svg>
			{children}
		</div>
	);
}
