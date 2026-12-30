"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Alerts page · one alert (`?alert=<id>`) and one delivery (`?delivery=<id>`), alerts final design §4.
// The alert reads as what happened: raised by which rule, shown in-app, each destination told (each
// opens its delivery), events grouped, acknowledged or snoozed, resolved. The delivery shows each
// attempt and, once given up, "Retry now". A delivery stacks on its alert or its destination.

import { Activity, AppWindow, Bell, Check, Clock, Layers, Pencil, Play, Server, Stamp } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useId, useState } from "react";
import { useTranslations } from "next-intl";
import { useQuery } from "@tanstack/react-query";
import { acknowledgeAlerts, resolveAlerts, retryDelivery, snoozeAlerts } from "@/app/server/actions/alerts";
import { planEnvironmentAction } from "@/app/server/actions/canvas-writes";
import {
	resolvedReasonKey,
	shortId,
	useAlertSubjectText,
	useTimelineWhen,
} from "@/components/alerts/alerts-labels";
import { useAlertsOverlay } from "@/components/alerts/alerts-overlay";
import { ChannelIcon } from "@/components/alerts/channel-icon";
import { resolvableByHand, SnoozeMenu } from "@/components/alerts/open-now";
import { SEVERITY_TIER } from "@/components/alerts/severity";
import { useRelativeTime } from "@/components/time/relative-time";
import { useActionMutation } from "@/lib/actions/use-action-mutation";
import { MAP_SIGNALS } from "@/lib/alerts/map-catalogue";
import { driftAuthorNote } from "@/lib/alerts/drift-author";
import { ALERT_SIGNALS } from "@/lib/alerts/signals";
import type { AlertFix } from "@/lib/queries/alert-detail";
import { clusterHref, globalHref, jobDetailHref } from "@/lib/routing";
import { useActiveOrgSlug } from "@/lib/stores/use-workspace-store";
import type { DriftDetail } from "@/types/jsonb.types";
import { alertsKeys } from "@/lib/query/use-alerts-query";
import { orpc } from "@/lib/rpc/client";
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
	whenWidth = "w-36",
}: {
	when: string;
	mark: React.ReactNode;
	children: React.ReactNode;
	fact?: React.ReactNode;
	onOpen?: () => void;
	/** The `when` column's width: narrow when every row of the timeline is a clock time ("07:58"). */
	whenWidth?: "w-12" | "w-36";
}) {
	const body = (
		<>
			<span className={`${whenWidth} shrink-0 whitespace-nowrap font-mono tabular-nums text-text-secondary`}>{when}</span>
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

/** The small sentence-case label above a block of the alert window (alerts final design `.sub-h`). */
const BLOCK_LABEL = "text-ui-sm font-medium text-text-secondary";

/** "project / environment" as the mockups set it: mono, the project in the primary ink. */
function WhereText({ project, environment }: { project: string; environment: string | null }) {
	return (
		<span className="whitespace-nowrap font-mono text-ui-sm text-text-secondary">
			<span className="text-text-primary">{project}</span>
			{environment ? ` / ${environment}` : ""}
		</span>
	);
}

/**
 * The resources a drift scan found changed: since when the change has stood outside Alethia, who made
 * it as far as the cloud records it (lib/alerts/drift-author.ts), and per resource an address, what
 * changed, and its type. Paths only, never values.
 */
function DriftChanges({ details, since }: { details: DriftDetail[]; since: string }) {
	const t = useTranslations("alerts.detail");
	const id = useId();
	const when = useTimelineWhen();
	const ago = useRelativeTime();
	const author = driftAuthorNote(details);
	return (
		<section aria-labelledby={id} className="space-y-2">
			<p id={id} className={BLOCK_LABEL}>
				{t("whatChanged")}
			</p>
			<p className="text-ui-sm text-text-secondary">
				{t("driftSince", { at: when(since), ago: ago(since) })}
				{author ? ` ${t(`driftNoAuthor.${author.cloud}`)}` : null}
			</p>
			{details.length === 0 ? (
				<p className="text-ui-sm text-text-secondary">{t("driftNone")}</p>
			) : (
				<ul className="divide-y divide-border rounded-md border border-border font-mono text-ui-xs">
					{details.map((d) => (
						<li key={d.address} data-list-item className="flex items-baseline gap-2 px-3 py-2">
							<span aria-hidden className="w-3 shrink-0 text-text-secondary">
								{d.kind === "deleted" ? "-" : "~"}
							</span>
							<span className="min-w-0 flex-1 break-words">
								<span className="text-text-primary">{d.address}</span>{" "}
								<span className="text-text-secondary">
									{d.kind === "deleted"
										? t("driftDeleted")
										: d.attributes && d.attributes.length > 0
											? t("driftAttrs", { names: d.attributes.join(", ") })
											: t("driftChanged")}
								</span>
							</span>
							<span className="shrink-0 text-text-secondary">{d.type}</span>
						</li>
					))}
				</ul>
			)}
		</section>
	);
}

/** The fix box: one sentence of what to do, and the button that does it (alerts final design `.fix`). */
function FixBox({ title, body, children }: { title: string; body: string; children: React.ReactNode }) {
	return (
		<div className="space-y-3 rounded-md border border-border-strong p-3.5">
			<div className="space-y-0.5">
				<p className="text-ui-lg font-medium text-text-primary">{title}</p>
				<p className="text-ui-sm leading-relaxed text-text-secondary">{body}</p>
			</div>
			<div className="flex flex-wrap items-center gap-2">{children}</div>
		</div>
	);
}

/**
 * Where to go from this alert to fix it, from what the alert names (`AlertDetail.fix`). A drift
 * alert lists what changed and plans the environment back to its design; the others open the job,
 * the request, the cluster or the destination. Nothing is drawn for an alert with no such place.
 */
function AlertFixSection({
	fix,
	environment,
	since,
	onOpenDestination,
}: {
	fix: AlertFix;
	environment: string;
	/** When the alert opened: the first scan that found the condition. */
	since: string;
	onOpenDestination: (id: string) => void;
}) {
	const t = useTranslations("alerts.detail.fix");
	const org = useActiveOrgSlug();
	const router = useRouter();
	// A refusal (a viewer, a quota, a busy environment) is said here, beside the button pressed.
	const [refusal, setRefusal] = useState<string | null>(null);
	const plan = useActionMutation(planEnvironmentAction, {
		invalidates: alertsKeys(),
		onRefusal: (error) => setRefusal(error.message),
		// The plan is a job with its own page: go there, where it runs and then asks for the apply.
		outcome: { on: "screen" },
		onSuccess: (data) => router.push(jobDetailHref(org, data.jobId)),
	});
	const link = (href: string, icon: React.ReactNode, label: string) => (
		<Button variant="outline" size="sm" nativeButton={false} render={<Link href={href} />}>
			{icon}
			{label}
		</Button>
	);
	switch (fix.kind) {
		case "drift":
			return (
				<>
					<DriftChanges details={fix.details} since={since} />
					<FixBox title={t("driftTitle", { env: environment })} body={t("driftBody")}>
						<Button
							variant="outline"
							size="sm"
							pending={plan.isPending}
							onClick={() => plan.mutate({ projectId: fix.projectId, environmentId: fix.environmentId })}
						>
							<Play aria-hidden />
							{t("plan")}
						</Button>
						{refusal ? (
							<span role="alert" className="text-ui-sm text-text-secondary">
								{refusal}
							</span>
						) : null}
					</FixBox>
				</>
			);
		case "job":
			return (
				<FixBox title={t("jobTitle")} body={t("jobBody")}>
					{link(jobDetailHref(org, fix.jobId), <Activity aria-hidden />, t("job", { id: shortId(fix.jobId) }))}
				</FixBox>
			);
		case "approval":
			return (
				<FixBox title={t("approvalTitle")} body={t("approvalBody")}>
					{link(
						`${globalHref(org, "approvals")}?${fix.param}=${encodeURIComponent(fix.id)}`,
						<Stamp aria-hidden />,
						t("approval"),
					)}
				</FixBox>
			);
		case "cluster":
			return (
				<FixBox title={t("clusterTitle")} body={t("clusterBody")}>
					{link(clusterHref(org, fix.clusterId), <Server aria-hidden />, t("cluster"))}
				</FixBox>
			);
		case "destination":
			return (
				<FixBox title={t("destinationTitle")} body={t("destinationBody")}>
					<Button variant="outline" size="sm" onClick={() => onOpenDestination(fix.channelId)}>
						<Pencil aria-hidden />
						{t("destination")}
					</Button>
				</FixBox>
			);
	}
}

/** One alert. */
function AlertDialog({ id, canRespond, onClose }: { id: string; canRespond: boolean; onClose: () => void }) {
	const t = useTranslations("alerts.detail");
	const to = useTranslations("alerts.open");
	const tm = useTranslations("alerts.map");
	const overlay = useAlertsOverlay();
	const subjectText = useAlertSubjectText();
	const when = useTimelineWhen();
	const read = useQuery(orpc.alerts.alert.queryOptions({ input: { id } }));
	const invalidates = alertsKeys();
	// The dialog's own State line and timeline show each outcome, so none is toasted.
	const ack = useActionMutation(acknowledgeAlerts, { invalidates, outcome: { on: "screen" } });
	const snooze = useActionMutation(snoozeAlerts, { invalidates, outcome: { on: "screen" } });
	const resolve = useActionMutation(resolveAlerts, { invalidates, outcome: { on: "screen" } });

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
	// Whether the condition ends on its own (lib/alerts/signals.ts), and when, in the catalogue's words.
	const selfResolving = ALERT_SIGNALS.get(a.signal)?.selfResolving ?? false;
	const where = a.projectName ? `${a.projectName} / ${a.environmentName ?? ""}` : builtin ? to("aboutAlerting") : t("organization");
	const subject = subjectText(a.subject);
	const state = resolved
		? (a.resolvedReason ? to(`resolvedReason.${resolvedReasonKey(a.resolvedReason)}`) : t("resolved"))
		: a.status === "acknowledged"
			? to("stateAcknowledged", { who: a.acknowledgedBy ?? to("someone"), when: a.acknowledgedAt ? when(a.acknowledgedAt) : "" })
			: a.status === "snoozed" && a.snoozedUntil
				? to("stateSnoozed", { until: when(a.snoozedUntil) })
				: t("open");
	// Every row of this timeline is on or after the alert opened, so if that was today the clock
	// alone reads every row and the column narrows to it (alerts final design: "07:58").
	const whenWidth = when(a.firstAt).length <= 5 ? "w-12" : "w-36";
	const busy = ack.isPending || snooze.isPending || resolve.isPending;

	return (
		<Dialog open onOpenChange={(o) => !o && onClose()}>
			<DialogContent size="lg">
				<DialogHeader>
					<DialogTitle className="flex items-center gap-2.5">
						<StatusBadge status={a.severity} tier={SEVERITY_TIER[a.severity]} showLabel={false} />
						{label}
					</DialogTitle>
					<DialogDescription>{subject ? `${where} · ${subject}` : where}</DialogDescription>
				</DialogHeader>
				<DialogBody className="space-y-5">
					{a.summary && <p className="text-ui-md leading-relaxed text-text-primary">{a.summary}</p>}
					<dl className="grid gap-x-4 gap-y-2.5 text-ui-md sm:grid-cols-[8.75rem_1fr]">
						<dt className="text-text-secondary">{t("state")}</dt>
						<dd>
							{state}
							{!resolved && (
								<span className="text-text-tertiary">
									{" "}
									·{" "}
									{selfResolving && signal
										? t("resolvesWhen", { when: t(`when.${signal.id}`) })
										: selfResolving
											? t("resolvesItself")
											: t("personResolves")}
								</span>
							)}
						</dd>
						{a.projectName && (
							<>
								<dt className="text-text-secondary">{t("environment")}</dt>
								<dd>
									<WhereText project={a.projectName} environment={a.environmentName} />
								</dd>
							</>
						)}
						<dt className="text-text-secondary">{t("rule")}</dt>
						<dd>
							{builtin ? (
								<Button variant="link" size="xs" className="h-auto px-0 text-ui-md" onClick={() => overlay.go({ rule: "builtin:builtin" })}>
									{t("builtinRule")}
								</Button>
							) : detail.rule ? (
								<Button variant="link" size="xs" className="h-auto px-0 text-ui-md" onClick={() => overlay.go({ rule: detail.rule?.id ?? null })}>
									{detail.rule.name}
								</Button>
							) : (
								"—"
							)}
						</dd>
					</dl>
					{!resolved && detail.fix ? (
						<AlertFixSection
							fix={detail.fix}
							environment={a.environmentName ?? a.projectName ?? where}
							since={a.firstAt}
							onOpenDestination={(channel) => overlay.go({ alert: null, open: channel })}
						/>
					) : null}
					<section aria-label={t("happened")} className="space-y-2">
						<p className={BLOCK_LABEL}>{t("happened")}</p>
						<ul className="divide-y divide-border rounded-md border border-border">
							<TimelineRow whenWidth={whenWidth} when={when(a.firstAt)} mark={<Bell className="size-3.5" aria-hidden />}>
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
								<TimelineRow whenWidth={whenWidth} when="" mark={<AppWindow className="size-3.5" aria-hidden />}>
									{t("inapp")}
								</TimelineRow>
							)}
							{[...detail.messages].reverse().map((m) => (
								<TimelineRow
									whenWidth={whenWidth}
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
								<TimelineRow whenWidth={whenWidth} when={when(a.lastAt)} mark={<Layers className="size-3.5" aria-hidden />}>
									{t("grouped", { n: a.events - 1 })} <span className="text-muted-foreground">{t("groupedSub")}</span>
								</TimelineRow>
							)}
							{a.acknowledgedAt && (
								<TimelineRow whenWidth={whenWidth} when={when(a.acknowledgedAt)} mark={<Check className="size-3.5" aria-hidden />}>
									{to("stateAcknowledged", { who: a.acknowledgedBy ?? to("someone"), when: "" })}
								</TimelineRow>
							)}
							{a.status === "snoozed" && a.snoozedUntil && (
								<TimelineRow whenWidth={whenWidth} when="" mark={<Clock className="size-3.5" aria-hidden />}>
									{to("stateSnoozed", { until: when(a.snoozedUntil) })}
								</TimelineRow>
							)}
							{a.resolvedAt && (
								<TimelineRow whenWidth={whenWidth} when={when(a.resolvedAt)} mark={<Check className="size-3.5" aria-hidden />}>
									{a.resolvedReason ? to(`resolvedReason.${resolvedReasonKey(a.resolvedReason)}`) : t("resolved")}
								</TimelineRow>
							)}
							{!resolved && selfResolving && signal && (
								<TimelineRow whenWidth={whenWidth} when="" mark={<StatusBadge status="open" tier="idle" showLabel={false} />}>
									<span className="text-muted-foreground">
										{t("resolvesWhenLine", { when: t(`when.${signal.id}`) })}
									</span>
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
	const overlay = useAlertsOverlay();
	const read = useQuery(orpc.alerts.delivery.queryOptions({ input: { id } }));
	const retry = useActionMutation(retryDelivery, {
		invalidates: alertsKeys(),
		// The delivery's row turns back to Pending.
		outcome: { on: "screen" },
	});
	const when = useTimelineWhen();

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
