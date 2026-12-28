"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Alerts page · one alert (`?alert=<id>`) and one delivery (`?delivery=<id>`), alerts final design §4.
// The alert reads as what happened: raised by which rule, shown in-app, each destination told (each
// opens its delivery), events grouped, acknowledged or snoozed, resolved. The delivery shows each
// attempt and, once given up, "Retry now". A delivery stacks on its alert or its destination.

import { AppWindow, Bell, Check, Clock, Layers } from "lucide-react";
import { useLocale, useTranslations } from "next-intl";
import { useQuery } from "@tanstack/react-query";
import { acknowledgeAlerts, resolveAlerts, retryDelivery, snoozeAlerts } from "@/app/server/actions/alerts";
import { resolvedReasonKey } from "@/components/alerts/alerts-labels";
import { useAlertsOverlay } from "@/components/alerts/alerts-overlay";
import { ChannelIcon } from "@/components/alerts/channel-icon";
import { resolvableByHand, SnoozeMenu } from "@/components/alerts/open-now";
import { SEVERITY_TIER } from "@/components/alerts/severity";
import { dateLocaleFor } from "@/i18n/locales";
import { useActionMutation } from "@/lib/actions/use-action-mutation";
import { MAP_SIGNALS } from "@/lib/alerts/map-catalogue";
import { alertsKeys } from "@/lib/query/use-alerts-query";
import { orpc } from "@/lib/rpc/client";
import { formatDate } from "@repo/format";
import { Button } from "@repo/ui/button";
import {
	Dialog,
	DialogBody,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@repo/ui/dialog";
import { SectionHeading } from "@repo/ui/section-heading";
import { Skeleton } from "@repo/ui/skeleton";
import { StatusBadge } from "@repo/ui/status-badge";

const BY_KEY = new Map(MAP_SIGNALS.map((s) => [s.key, s]));

/** Mounts the alert and delivery dialogs the URL names. */
export function AlertDetailDialogs({ canManage, canRespond }: { canManage: boolean; canRespond: boolean }) {
	const overlay = useAlertsOverlay();
	const alertId = overlay.get("alert");
	const deliveryId = overlay.get("delivery");
	return (
		<>
			{alertId && <AlertDialog id={alertId} canRespond={canRespond} onClose={() => overlay.go({ alert: null })} />}
			{deliveryId && (
				<DeliveryDialog id={deliveryId} canManage={canManage} onClose={() => overlay.go({ delivery: null })} />
			)}
		</>
	);
}

/** One row of a timeline: when, a mark, what, and a right-hand fact; a button when it opens something. */
function TimelineRow({
	when,
	mark,
	children,
	fact,
	onOpen,
}: {
	when: string;
	mark: React.ReactNode;
	children: React.ReactNode;
	fact?: React.ReactNode;
	onOpen?: () => void;
}) {
	const body = (
		<>
			<span className="w-24 shrink-0 text-muted-foreground">{when}</span>
			<span className="flex w-5 shrink-0 justify-center">{mark}</span>
			<span className="min-w-0 flex-1">{children}</span>
			{fact && <span className="shrink-0 text-muted-foreground">{fact}</span>}
		</>
	);
	return (
		<li data-list-item>
			{onOpen ? (
				<button
					type="button"
					onClick={onOpen}
					className="flex w-full items-center gap-3 px-3 py-2 text-left text-ui-sm hover:bg-muted/40 focus-visible:outline-2 focus-visible:outline-ring"
				>
					{body}
				</button>
			) : (
				<div className="flex items-center gap-3 px-3 py-2 text-ui-sm">{body}</div>
			)}
		</li>
	);
}

/** One alert. */
function AlertDialog({ id, canRespond, onClose }: { id: string; canRespond: boolean; onClose: () => void }) {
	const t = useTranslations("alerts.detail");
	const to = useTranslations("alerts.open");
	const tm = useTranslations("alerts.map");
	const locale = dateLocaleFor(useLocale());
	const overlay = useAlertsOverlay();
	const read = useQuery(orpc.alerts.alert.queryOptions({ input: { id } }));
	const invalidates = alertsKeys();
	// The dialog's own State line and timeline show each outcome, so none is toasted.
	const ack = useActionMutation(acknowledgeAlerts, { invalidates, outcome: { on: "screen" } });
	const snooze = useActionMutation(snoozeAlerts, { invalidates, outcome: { on: "screen" } });
	const resolve = useActionMutation(resolveAlerts, { invalidates, outcome: { on: "screen" } });
	const when = (iso: string) => formatDate(iso, "datetime", undefined, locale);

	if (read.isPending) {
		return (
			<Dialog open onOpenChange={(o) => !o && onClose()}>
				<DialogContent size="lg">
					<DialogHeader>
						<DialogTitle>
							<Skeleton className="h-5 w-48" />
						</DialogTitle>
					</DialogHeader>
					<DialogBody>
						<Skeleton className="h-40 w-full" />
					</DialogBody>
				</DialogContent>
			</Dialog>
		);
	}
	const detail = read.data ?? null;
	if (!detail) {
		return (
			<Dialog open onOpenChange={(o) => !o && onClose()}>
				<DialogContent>
					<DialogHeader>
						<DialogTitle>{t("notFoundTitle")}</DialogTitle>
						<DialogDescription>{t("notFoundBody")}</DialogDescription>
					</DialogHeader>
					<DialogFooter>
						<Button variant="outline" onClick={onClose}>
							{t("close")}
						</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>
		);
	}
	const a = detail.alert;
	const signal = BY_KEY.get(a.signal);
	const label = signal ? tm(`signal.${signal.id}`) : a.title;
	const resolved = a.status === "resolved";
	const builtin = signal?.kind === "builtin";
	const where = a.projectName ? `${a.projectName} / ${a.environmentName ?? ""}` : t("organization");
	const state = resolved
		? (a.resolvedReason ? to(`resolvedReason.${resolvedReasonKey(a.resolvedReason)}`) : t("resolved"))
		: a.status === "acknowledged"
			? to("stateAcknowledged", { who: a.acknowledgedBy ?? to("someone"), when: a.acknowledgedAt ? when(a.acknowledgedAt) : "" })
			: a.status === "snoozed" && a.snoozedUntil
				? to("stateSnoozed", { until: when(a.snoozedUntil) })
				: t("open");
	const busy = ack.isPending || snooze.isPending || resolve.isPending;

	return (
		<Dialog open onOpenChange={(o) => !o && onClose()}>
			<DialogContent size="lg">
				<DialogHeader>
					<DialogTitle className="flex items-center gap-2.5">
						<StatusBadge status={a.severity} tier={SEVERITY_TIER[a.severity]} showLabel={false} />
						{label}
					</DialogTitle>
					<DialogDescription>
						{where} · {a.subjectKey}
					</DialogDescription>
				</DialogHeader>
				<DialogBody className="space-y-5">
					{a.summary && <p className="text-ui-base">{a.summary}</p>}
					<dl className="grid gap-x-6 gap-y-2 text-ui-sm sm:grid-cols-[8rem_1fr]">
						<dt className="text-muted-foreground">{t("state")}</dt>
						<dd>
							{state}
							{!resolved && (
								<span className="text-text-tertiary">
									{" "}
									· {resolvableByHand(a) ? t("personResolves") : t("resolvesItself")}
								</span>
							)}
						</dd>
						{a.projectName && (
							<>
								<dt className="text-muted-foreground">{t("environment")}</dt>
								<dd>{where}</dd>
							</>
						)}
						<dt className="text-muted-foreground">{t("rule")}</dt>
						<dd>
							{builtin ? (
								<Button variant="link" size="xs" className="h-auto px-0" onClick={() => overlay.go({ rule: "builtin:builtin" })}>
									{t("builtinRule")}
								</Button>
							) : detail.rule ? (
								<Button variant="link" size="xs" className="h-auto px-0" onClick={() => overlay.go({ rule: detail.rule?.id ?? null })}>
									{detail.rule.name}
								</Button>
							) : (
								"—"
							)}
						</dd>
					</dl>
					<section aria-label={t("happened")} className="space-y-2">
						<SectionHeading level={3} title={t("happened")} />
						<ul className="divide-y divide-border/60 rounded-md border border-border/60">
							<TimelineRow when={when(a.firstAt)} mark={<Bell className="size-3.5" aria-hidden />}>
								{a.caughtUp ? t("caughtUp") : t("raised")}{" "}
								<span className="text-muted-foreground">
									{a.caughtUp
										? detail.rule
											? t("caughtUpBy", { rule: detail.rule.name })
											: t("caughtUpRule")
										: builtin
											? t("raisedBuiltin")
											: detail.rule
												? t("raisedBy", { rule: detail.rule.name })
												: ""}
								</span>
							</TimelineRow>
							{signal?.kind !== "notice" && (
								<TimelineRow when="" mark={<AppWindow className="size-3.5" aria-hidden />}>
									{t("inapp")}
								</TimelineRow>
							)}
							{[...detail.messages].reverse().map((m) => (
								<TimelineRow
									key={m.deliveryId}
									when={when(m.at)}
									mark={
										m.channelType ? (
											<ChannelIcon type={m.channelType} size={14} active={m.status !== "dead"} />
										) : (
											<span aria-hidden>·</span>
										)
									}
									fact={
										<span className="inline-flex items-center gap-1.5">
											{(m.status === "dead" || m.status === "failed") && (
												<StatusBadge status="failed" tier="failed" showLabel={false} />
											)}
											{t(`delivery.status.${m.status}`)}
										</span>
									}
									onOpen={() => overlay.go({ delivery: m.deliveryId })}
								>
									{m.channelName ?? t("delivery.removed")}{" "}
									<span className="text-muted-foreground">· {t(`kind.${m.kind}`)}</span>
								</TimelineRow>
							))}
							{a.events > 1 && (
								<TimelineRow when={when(a.lastAt)} mark={<Layers className="size-3.5" aria-hidden />}>
									{t("grouped", { n: a.events - 1 })} <span className="text-muted-foreground">{t("groupedSub")}</span>
								</TimelineRow>
							)}
							{a.acknowledgedAt && (
								<TimelineRow when={when(a.acknowledgedAt)} mark={<Check className="size-3.5" aria-hidden />}>
									{to("stateAcknowledged", { who: a.acknowledgedBy ?? to("someone"), when: "" })}
								</TimelineRow>
							)}
							{a.status === "snoozed" && a.snoozedUntil && (
								<TimelineRow when="" mark={<Clock className="size-3.5" aria-hidden />}>
									{to("stateSnoozed", { until: when(a.snoozedUntil) })}
								</TimelineRow>
							)}
							{a.resolvedAt && (
								<TimelineRow when={when(a.resolvedAt)} mark={<Check className="size-3.5" aria-hidden />}>
									{a.resolvedReason ? to(`resolvedReason.${resolvedReasonKey(a.resolvedReason)}`) : t("resolved")}
								</TimelineRow>
							)}
						</ul>
						{detail.messages.length === 0 && <p className="text-ui-sm text-muted-foreground">{t("nothingSent")}</p>}
					</section>
				</DialogBody>
				<DialogFooter className="items-center">
					{!canRespond ? (
						<>
							<span className="text-ui-sm text-muted-foreground">{t("readOnly")}</span>
							<span className="grow" />
							<Button variant="outline" onClick={onClose}>
								{t("close")}
							</Button>
						</>
					) : resolved ? (
						<Button variant="outline" onClick={onClose}>
							{t("close")}
						</Button>
					) : (
						<>
							<SnoozeMenu onSnooze={(until) => snooze.mutate({ ids: [a.id], until: until.toISOString() })} />
							<span className="grow" />
							{resolvableByHand(a) && (
								<Button variant="ghost" disabled={busy} pending={resolve.isPending} onClick={() => resolve.mutate({ ids: [a.id] })}>
									{to("resolve")}
								</Button>
							)}
							{a.status === "open" && (
								<Button disabled={busy} pending={ack.isPending} onClick={() => ack.mutate({ ids: [a.id] })}>
									{to("acknowledge")}
								</Button>
							)}
						</>
					)}
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}

/** One delivery: where it went, what it carried, each attempt, and "Retry now" once given up. */
function DeliveryDialog({ id, canManage, onClose }: { id: string; canManage: boolean; onClose: () => void }) {
	const t = useTranslations("alerts.detail.delivery");
	const tm = useTranslations("alerts.map");
	const locale = dateLocaleFor(useLocale());
	const overlay = useAlertsOverlay();
	const read = useQuery(orpc.alerts.delivery.queryOptions({ input: { id } }));
	const retry = useActionMutation(retryDelivery, {
		invalidates: alertsKeys(),
		// The delivery's row turns back to Pending.
		outcome: { on: "screen" },
	});
	const when = (iso: string) => formatDate(iso, "datetime", undefined, locale);

	if (read.isPending) {
		return (
			<Dialog open onOpenChange={(o) => !o && onClose()}>
				<DialogContent size="lg">
					<DialogHeader>
						<DialogTitle>
							<Skeleton className="h-5 w-48" />
						</DialogTitle>
					</DialogHeader>
					<DialogBody>
						<Skeleton className="h-32 w-full" />
					</DialogBody>
				</DialogContent>
			</Dialog>
		);
	}
	const d = read.data ?? null;
	if (!d) {
		return (
			<Dialog open onOpenChange={(o) => !o && onClose()}>
				<DialogContent>
					<DialogHeader>
						<DialogTitle>{t("notFoundTitle")}</DialogTitle>
						<DialogDescription>{t("notFoundBody")}</DialogDescription>
					</DialogHeader>
				</DialogContent>
			</Dialog>
		);
	}
	const signal = BY_KEY.get(d.eventKey);
	const label = signal ? tm(`signal.${signal.id}`) : d.title;
	const dead = d.status === "dead";

	return (
		<Dialog open onOpenChange={(o) => !o && onClose()}>
			<DialogContent size="lg">
				<DialogHeader>
					<div className="flex items-center gap-3">
						{d.channel && <ChannelIcon type={d.channel.type} size={28} active={!dead} />}
						<div>
							<DialogTitle>{t("title", { name: d.channel?.name ?? t("removed") })}</DialogTitle>
							<DialogDescription>
								{label} · {when(d.createdAt)}
							</DialogDescription>
						</div>
					</div>
				</DialogHeader>
				<DialogBody className="space-y-5">
					{dead && (
						<div role="alert" className="flex items-start gap-2.5 rounded-md border border-border p-3">
							<StatusBadge status="failed" tier="failed" showLabel={false} className="mt-1" />
							<div className="space-y-0.5 text-ui-sm">
								<div className="font-medium">{t("givenUpTitle", { n: d.attempts })}</div>
								<div className="text-muted-foreground">{t("givenUpBody")}</div>
							</div>
						</div>
					)}
					<dl className="grid gap-x-6 gap-y-2 text-ui-sm sm:grid-cols-[8rem_1fr]">
						{d.alert ? (
							<>
								<dt className="text-muted-foreground">{t("alert")}</dt>
								<dd>
									<Button
										variant="link"
										size="xs"
										className="h-auto px-0"
										onClick={() => overlay.go({ alert: d.alert?.id ?? null, delivery: null })}
									>
										{label}
									</Button>
									{d.alert.projectName && (
										<span className="text-text-tertiary">
											{" "}
											· {d.alert.projectName} / {d.alert.environmentName}
										</span>
									)}
								</dd>
							</>
						) : (
							<>
								<dt className="text-muted-foreground">{t("notice")}</dt>
								<dd>
									{label} <span className="text-text-tertiary">· {t("noticeSub")}</span>
								</dd>
							</>
						)}
						<dt className="text-muted-foreground">{t("destination")}</dt>
						<dd>{d.channel?.name ?? t("removed")}</dd>
						<dt className="text-muted-foreground">{t("sent")}</dt>
						<dd>{d.title}</dd>
						<dt className="text-muted-foreground">{t("id")}</dt>
						<dd className="font-mono text-ui-xs">{d.id}</dd>
					</dl>
					<section aria-label={t("tries")} className="space-y-2">
						<SectionHeading level={3} title={t("tries")} />
						{d.tries.length === 0 ? (
							<p className="text-ui-sm text-muted-foreground">{t("noTries")}</p>
						) : (
							<ul className="divide-y divide-border/60 rounded-md border border-border/60">
								{d.tries.map((a) => (
									<TimelineRow
										key={a.attempt}
										when={when(a.at)}
										mark={
											a.outcome === "sent" ? (
												<Check className="size-3.5" aria-hidden />
											) : (
												<StatusBadge status="failed" tier="failed" showLabel={false} />
											)
										}
										fact={[a.statusCode, `${a.latencyMs} ms`].filter(Boolean).join(" · ")}
									>
										{t("try", { n: a.attempt })}
										{a.error && <span className="block font-mono text-ui-xs text-muted-foreground">{a.error}</span>}
									</TimelineRow>
								))}
							</ul>
						)}
					</section>
					{d.request && (
						<section aria-label={t("request")} className="space-y-2">
							<SectionHeading level={3} title={t("request")} />
							<pre className="whitespace-pre-wrap rounded-md border border-border/60 p-3 font-mono text-ui-xs">{d.request}</pre>
						</section>
					)}
				</DialogBody>
				<DialogFooter className="items-center">
					{d.channel && (
						<Button variant="ghost" onClick={() => overlay.go({ open: d.channel?.id ?? null, delivery: null })}>
							{t("openDestination")}
						</Button>
					)}
					<span className="grow" />
					{dead && canManage && d.channel ? (
						<Button pending={retry.isPending} onClick={() => retry.submit({ id: d.id })}>
							{t("retry")}
						</Button>
					) : (
						<Button variant="outline" onClick={onClose}>
							{t("close")}
						</Button>
					)}
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
