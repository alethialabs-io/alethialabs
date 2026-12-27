"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Alerts page · the destination dialogs (alerts final design §1, P2-4), each in the URL (§4):
//   ?add=1                the type picker       ?add=1&type=<type>   the add form
//   ?open=<id>            the destination       ?open=<id>&edit=1    its edit form
//   ?open=<id>&rotate=1   rotate the webhook signing secret
//   ?confirm=dest-pause:<id> · ?confirm=dest-delete:<id>   the confirms
// A secret, a typed value and a test result never enter the URL. Adding sends a test first and saves
// nothing unless it gets through (addChannel). "Owners and admins" is built in: no edit, no delete.

import { zodResolver } from "@hookform/resolvers/zod";
import {
	AlertCircle,
	ChevronLeft,
	ChevronRight,
	ExternalLink,
	KeyRound,
	MoreHorizontal,
	Pause,
	Pencil,
	Play,
	Search,
	Send,
	Trash2,
} from "lucide-react";
import { type ReactNode, useMemo, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { useForm, useWatch } from "react-hook-form";
import { useQuery } from "@tanstack/react-query";
import {
	addChannel,
	type ChannelDTO,
	deleteChannel,
	type PolicyDTO,
	endSigningOverlap,
	rotateChannelSecret,
	setChannelEnabled,
	updateChannel,
	verifyChannel,
} from "@/app/server/actions/alerts";
import type { AlertsHub } from "@/components/alerts/alerts-hub";
import { useChannelFormMessages } from "@/components/alerts/alerts-labels";
import { useAlertsOverlay } from "@/components/alerts/alerts-overlay";
import {
	type ChannelFormValues,
	channelCreateSchema,
	channelEditSchema,
	channelFieldOf,
	channelFormFrom,
	NEW_CHANNEL_FORM,
	toChannelInput,
} from "@/components/alerts/channel-form";
import { ChannelIcon } from "@/components/alerts/channel-icon";
import { CHANNEL_TYPE_META, CHANNEL_TYPE_ORDER } from "@/components/alerts/channel-meta";
import { FieldHelp } from "@/components/alerts/field-help";
import { RecipientsEditor } from "@/components/alerts/recipients-editor";
import { signalOf } from "@/components/alerts/rule-form";
import { SigningSecretDialog } from "@/components/alerts/signing-secret-dialog";
import { DiscardPrompt, useUnsavedGuard } from "@/components/confirm/use-unsaved-guard";
import { FormRootError } from "@/components/forms/form-root-error";
import { dateLocaleFor } from "@/i18n/locales";
import { useActionMutation } from "@/lib/actions/use-action-mutation";
import { type CreatableChannelType, isCreatableChannelType } from "@/lib/alerts/destination-types";
import { parseIncidentIoSource } from "@/lib/alerts/incident-io-source";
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
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "@repo/ui/dropdown-menu";
import { EmptyState } from "@repo/ui/empty";
import { Input } from "@repo/ui/input";
import { Label } from "@repo/ui/label";
import { SegmentedControl } from "@repo/ui/segmented-control";
import { SectionHeading } from "@repo/ui/section-heading";
import { Skeleton } from "@repo/ui/skeleton";
import { StatusBadge } from "@repo/ui/status-badge";
import { useRelativeTime } from "@/components/time/relative-time";

/** The picker's groups, in the order the design lists them. */
const TYPE_GROUPS: { id: "direct" | "oncall" | "chat"; types: readonly CreatableChannelType[] }[] = [
	{ id: "direct", types: ["email", "webhook"] },
	{ id: "oncall", types: ["pagerduty", "incident_io"] },
	{ id: "chat", types: ["teams", "googlechat", "mattermost"] },
];

/** The types whose incident closes when the alert resolves here. */
const ROUND_TRIP: ReadonlySet<string> = new Set(["pagerduty", "incident_io"]);

/** Where to get the credential, per transport, and the vendor page that says more. */
const HELP_LINKS: Partial<Record<CreatableChannelType, string>> = {
	teams: "https://support.microsoft.com/en-us/office/create-incoming-webhooks-with-workflows-for-microsoft-teams-8ae491c7-0394-4861-ba59-055e33f75498",
	webhook: "https://www.standardwebhooks.com/",
	incident_io: "https://docs.incident.io/alerts/http-sources",
};

/** Whether a destination is the built-in "Owners and admins". */
function isBuiltin(c: ChannelDTO): boolean {
	return c.audience === "owners_and_admins";
}

/** Mounts whichever destination dialog the URL names. */
export function DestinationDialogs({ hub }: { hub: AlertsHub }) {
	const overlay = useAlertsOverlay();
	const adding = overlay.get("add") !== null;
	const type = overlay.get("type");
	const openId = overlay.get("open");
	const confirm = overlay.get("confirm");
	const [kind, confirmId] = confirm?.startsWith("dest-") ? confirm.split(":") : [null, null];
	const open = openId ? (hub.channels.find((c) => c.id === openId) ?? null) : null;
	// A just-added webhook's signing secret, held only while the show-once dialog is open.
	const [signingSecret, setSigningSecret] = useState<string | null>(null);
	// The writing layers (add, edit, rotate, pause, delete) open only for someone who may manage
	// alerting. A pasted link to one opens nothing for anyone else, and `?open=&edit=1` falls back to
	// the destination's read-only detail.
	const manages = hub.canManage;
	const editing = manages && overlay.get("edit") !== null;
	// Rotating replaces the detail while it is open, as editing does: two modal dialogs mounted in one
	// render (a pasted `?open=&rotate=1`) each mark the other inert, which leaves neither usable.
	const rotating = manages && open !== null && open.type === "webhook" && overlay.get("rotate") !== null;

	return (
		<>
			{manages && adding && !type && (
				<Dialog open onOpenChange={(o) => !o && overlay.go({ add: null, type: null })}>
					<DialogContent size="lg">
						<TypePicker onPick={(t) => overlay.go({ type: t }, "replace")} />
					</DialogContent>
				</Dialog>
			)}
			{manages && adding && type && (
				<DestinationForm
					key={`add:${type}`}
					hub={hub}
					channel={null}
					type={isCreatableChannelType(type) ? type : null}
					onBack={() => overlay.go({ type: null }, "replace")}
					onClose={() => overlay.go({ add: null, type: null })}
					onAdded={(id, secret) => {
						overlay.go({ add: null, type: null, open: id }, "replace");
						if (secret) setSigningSecret(secret);
					}}
				/>
			)}
			{openId && !open && hub.policiesKnown && (
				<Dialog open onOpenChange={(o) => !o && overlay.go({ open: null, edit: null, rotate: null })}>
					<DialogContent>
						<DialogHeader>
							<NotFound />
						</DialogHeader>
					</DialogContent>
				</Dialog>
			)}
			{open && !editing && !rotating && (
				<DestinationDetail
					hub={hub}
					channel={open}
					onClose={() => overlay.go({ open: null, edit: null, rotate: null })}
				/>
			)}
			{open && editing && !isBuiltin(open) && (
				<DestinationForm
					key={`edit:${open.id}`}
					hub={hub}
					channel={open}
					type={isCreatableChannelType(open.type) ? open.type : null}
					onClose={() => overlay.go({ edit: null })}
					onAdded={() => overlay.go({ edit: null })}
				/>
			)}
			{rotating && open && (
				<RotateDialog channel={open} onClose={() => overlay.go({ rotate: null })} />
			)}
			{manages && (kind === "dest-pause" || kind === "dest-delete") && confirmId && (
				<DestinationConfirm
					kind={kind === "dest-pause" ? "pause" : "delete"}
					channel={hub.channels.find((c) => c.id === confirmId) ?? null}
					hub={hub}
					onClose={() => overlay.go({ confirm: null })}
					onDone={(deleted) => overlay.go(deleted ? { confirm: null, open: null } : { confirm: null })}
					onPauseInstead={() => overlay.go({ confirm: `dest-pause:${confirmId}` }, "replace")}
				/>
			)}
			<SigningSecretDialog secret={signingSecret} rotated={false} onClose={() => setSigningSecret(null)} />
		</>
	);
}

/** "Destination not found". */
function NotFound() {
	const t = useTranslations("alerts.dest");
	return (
		<>
			<DialogTitle>{t("notFoundTitle")}</DialogTitle>
			<DialogDescription>{t("notFoundBody")}</DialogDescription>
		</>
	);
}

/** The destination types, grouped and searchable. */
function TypePicker({ onPick }: { onPick: (type: CreatableChannelType) => void }) {
	const t = useTranslations("alerts.dest");
	const tt = useTranslations("alerts.types");
	const [query, setQuery] = useState("");
	const q = query.trim().toLowerCase();
	const groups = TYPE_GROUPS.map((g) => ({
		g,
		types: g.types.filter(
			(type) =>
				CHANNEL_TYPE_ORDER.includes(type) &&
				(!q || `${CHANNEL_TYPE_META[type].name} ${tt(`${type}.desc`)} ${t(`group.${g.id}`)}`.toLowerCase().includes(q)),
		),
	})).filter((x) => x.types.length > 0);
	return (
		<>
			<DialogHeader>
				<DialogTitle>{t("addTitle")}</DialogTitle>
				<DialogDescription>{t("addDescription")}</DialogDescription>
			</DialogHeader>
			<DialogBody className="space-y-4">
				<div className="relative">
					<Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
					<Input
						autoFocus
						className="pl-8"
						value={query}
						onChange={(e) => setQuery(e.target.value)}
						placeholder={t("search")}
						aria-label={t("searchLabel")}
					/>
				</div>
				{groups.length === 0 ? (
					<EmptyState title={t("noTypeTitle", { query })} description={t("noTypeBody")} />
				) : (
					<>
						{groups.map(({ g, types }) => (
							<div key={g.id} role="group" aria-labelledby={`dest-${g.id}`} className="space-y-1">
								<div id={`dest-${g.id}`} className="text-ui-xs font-medium text-muted-foreground">
									{t(`group.${g.id}`)}
								</div>
								{types.map((type) => (
									<button
										key={type}
										type="button"
										onClick={() => onPick(type)}
										className="flex w-full items-center gap-3 rounded-md px-2 py-2 text-left hover:bg-muted/40 focus-visible:outline-2 focus-visible:outline-ring"
									>
										<ChannelIcon type={type} size={24} active />
										<span className="min-w-0 flex-1">
											<span className="block text-ui-base font-medium">{CHANNEL_TYPE_META[type].name}</span>
											<span className="block text-ui-sm text-muted-foreground">{tt(`${type}.desc`)}</span>
										</span>
										<span className="flex shrink-0 items-center gap-2 text-ui-xs text-muted-foreground">
											{ROUND_TRIP.has(type) && <span>{t("resolvesThere")}</span>}
											<ChevronRight className="size-4" aria-hidden />
										</span>
									</button>
								))}
							</div>
						))}
						<p className="text-ui-sm text-muted-foreground">{t("pickFoot")}</p>
					</>
				)}
			</DialogBody>
		</>
	);
}

/** Where to find a transport's destination, in the interface language (`alerts.sheetHelp`). */
function TransportHelp({ type }: { type: CreatableChannelType }) {
	const t = useTranslations("alerts.sheetHelp");
	return t.rich(type, {
		ui: (chunks) => <span className="text-foreground">{chunks}</span>,
		code: (chunks) => <code className="font-mono text-ui-xs">{chunks}</code>,
		em: (chunks) => <em>{chunks}</em>,
		link: (chunks) => (
			<a
				href={HELP_LINKS[type] ?? "https://docs.alethialabs.io/docs/guides/alerts"}
				target="_blank"
				rel="noreferrer"
				className="inline-flex items-center gap-0.5 underline underline-offset-2 hover:text-foreground"
			>
				{chunks} <ExternalLink className="size-3" aria-hidden />
			</a>
		),
	});
}

/** The fields a server message can be placed under. */
const CHANNEL_FIELDS = ["name", "recipients", "url", "routingKey", "token"] as const;
/** The fields the form re-renders on. */
const WATCHED = ["name", "recipients", "url", "routingKey", "token", "format"] as const;

/**
 * The add form (`channel` null) or the edit form. Adding sends a test and saves only when it gets
 * through; an edit keeps the stored credential when its field is left blank.
 */
function DestinationForm({
	hub,
	channel,
	type,
	onBack,
	onClose,
	onAdded,
}: {
	hub: AlertsHub;
	channel: ChannelDTO | null;
	type: CreatableChannelType | null;
	onBack?: () => void;
	onClose: () => void;
	onAdded: (id: string, signingSecret?: string) => void;
}) {
	const t = useTranslations("alerts.dest");
	const tc = useTranslations("alerts.channels");
	const tt = useTranslations("alerts.types");
	const messages = useChannelFormMessages();
	const schema = useMemo(
		() => (channel ? channelEditSchema(messages) : channelCreateSchema(messages)),
		[channel, messages],
	);
	const form = useForm<ChannelFormValues>({
		resolver: zodResolver(schema),
		defaultValues: channel
			? channelFormFrom(channel)
			: { ...NEW_CHANNEL_FORM, type: type ?? "email", name: type ? CHANNEL_TYPE_META[type].name : "" },
		mode: "onChange",
	});
	const [name, recipients, url, routingKey, token, format] = useWatch({ control: form.control, name: WATCHED });
	const [failure, setFailure] = useState<string | null>(null);
	const unsaved = useUnsavedGuard(form);
	const target = { instance: form, fields: CHANNEL_FIELDS, keys: (path: string) => channelFieldOf(path) ?? undefined };
	const add = useActionMutation(addChannel, {
		invalidates: alertsKeys(),
		// Added: the form closes onto the new destination. Not added: the answer stays in the form.
		outcome: { on: "screen" },
		onSuccess: (outcome) => {
			if (!outcome.added) return setFailure(outcome.error);
			onAdded(outcome.id, outcome.signingSecret);
		},
		form: target,
	});
	const update = useActionMutation(updateChannel, {
		invalidates: alertsKeys(),
		outcome: { on: "screen" },
		onSuccess: () => channel && onAdded(channel.id),
		form: target,
	});

	if (!type) {
		return (
			<Dialog open onOpenChange={(o) => !o && onClose()}>
				<DialogContent>
					<DialogHeader>
						<NotFound />
					</DialogHeader>
				</DialogContent>
			</Dialog>
		);
	}
	const meta = CHANNEL_TYPE_META[type];
	const secretBearing = meta.credential !== "email";
	const needsKey = secretBearing && !hub.encryptionConfigured;
	const saving = add.isPending || update.isPending;
	// One reason the button is off, beside it.
	const why = needsKey
		? t("whyEncryption")
		: !name.trim()
			? t("whyName")
			: channel
				? null
				: meta.credential === "email" && recipients.length === 0
					? t("whyRecipients")
					: meta.credential === "routingKey" && !routingKey.trim()
						? t("whyKey")
						: meta.credential === "url" && !url.trim()
							? t("whyUrl")
							: meta.credential === "alertSource" && !url.trim()
								? t("whySource")
								: meta.credential === "alertSource" && !token.trim() && !parseIncidentIoSource(url)?.token
									? t("whyToken")
									: null;
	const requestClose = () => {
		if (saving) return;
		unsaved.guard(onClose);
	};
	const submit = form.handleSubmit((values) => {
		setFailure(null);
		if (channel) update.submit({ id: channel.id, ...toChannelInput(values, channel.enabled) });
		else add.submit(toChannelInput(values, true));
	});
	const error = form.formState.errors;

	return (
		<>
			<Dialog open onOpenChange={(o) => !o && requestClose()}>
				<DialogContent size="lg">
					<DialogHeader>
						<div className="flex items-center gap-3">
							{onBack && (
								<Button variant="ghost" size="icon-xs" onClick={onBack} aria-label={t("back")}>
									<ChevronLeft className="size-4" aria-hidden />
								</Button>
							)}
							<ChannelIcon type={type} size={28} active />
							<div>
								<DialogTitle>{channel ? t("editTitle", { name: channel.name }) : t("addType", { name: meta.name })}</DialogTitle>
								{channel && <DialogDescription>{meta.name}</DialogDescription>}
							</div>
						</div>
					</DialogHeader>
					<DialogBody>
						<form id="dest-form" onSubmit={submit} className="space-y-5">
							{channel?.retired_reason === "teams_connector_url" && (
								<Callout tone="failed" title={t("retiredTeamsUrl")} />
							)}
							<div className="space-y-2">
								<Label htmlFor="dest-name">{tc("name")}</Label>
								<Input id="dest-name" aria-invalid={error.name ? true : undefined} {...form.register("name")} />
								{error.name && <p className="text-ui-sm text-destructive">{error.name.message}</p>}
							</div>
							{meta.credential === "email" && (
								<div className="space-y-2">
									<div className="flex items-center gap-1.5">
										<Label>{tc("recipients")}</Label>
										<FieldHelp title={tc("recipients")}>
											<TransportHelp type="email" />
										</FieldHelp>
									</div>
									<RecipientsEditor
										recipients={recipients}
										editable
										onChange={(r) => form.setValue("recipients", r, { shouldValidate: true, shouldDirty: true })}
									/>
									{error.recipients && <p className="text-ui-sm text-destructive">{error.recipients.message}</p>}
								</div>
							)}
							{meta.credential === "url" && (
								<div className="space-y-2">
									<div className="flex items-center gap-1.5">
										<Label htmlFor="dest-url">
											{type === "webhook" ? tc("payloadUrl") : tc("webhookUrl", { name: meta.name })}
										</Label>
										<FieldHelp title={tc("configuration")}>
											<TransportHelp type={type} />
										</FieldHelp>
									</div>
									<Input
										id="dest-url"
										className="font-mono"
										placeholder={channel ? tc("keepCurrentMasked") : tt(`${type}.placeholder`)}
										aria-invalid={error.url ? true : undefined}
										{...form.register("url")}
									/>
									{error.url && <p className="text-ui-sm text-destructive">{error.url.message}</p>}
									{type === "webhook" && !channel && (
										<p className="text-ui-sm text-muted-foreground">
											{tc.rich("signingSecretGenerated", { code: (chunks) => <code className="font-mono">{chunks}</code> })}
										</p>
									)}
								</div>
							)}
							{type === "webhook" && (
								<div className="space-y-2">
									<Label>{t("format")}</Label>
									<SegmentedControl
										label={t("format")}
										value={format}
										onChange={(v) => form.setValue("format", v, { shouldDirty: true })}
										options={[
											{ value: "standard", label: t("formatStandard") },
											{ value: "alertmanager", label: t("formatAlertmanager") },
										]}
									/>
									<p className="text-ui-sm text-muted-foreground">
										{format === "alertmanager" ? t("formatAlertmanagerHelp") : t("formatStandardHelp")}
									</p>
								</div>
							)}
							{meta.credential === "routingKey" && (
								<div className="space-y-2">
									<div className="flex items-center gap-1.5">
										<Label htmlFor="dest-key">{tc("routingKey")}</Label>
										<FieldHelp title={tc("routingKey")}>
											<TransportHelp type={type} />
										</FieldHelp>
									</div>
									<Input
										id="dest-key"
										className="font-mono"
										placeholder={channel ? tc("keepCurrentMasked") : tt(`${type}.placeholder`)}
										aria-invalid={error.routingKey ? true : undefined}
										{...form.register("routingKey")}
									/>
									{error.routingKey && <p className="text-ui-sm text-destructive">{error.routingKey.message}</p>}
								</div>
							)}
							{meta.credential === "alertSource" && (
								<>
									<div className="space-y-2">
										<div className="flex items-center gap-1.5">
											<Label htmlFor="dest-source">{tc("alertSourceUrl")}</Label>
											<FieldHelp title={tc("configuration")}>
												<TransportHelp type={type} />
											</FieldHelp>
										</div>
										<Input
											id="dest-source"
											className="font-mono"
											placeholder={channel ? tc("keepCurrentMasked") : tt(`${type}.placeholder`)}
											aria-invalid={error.url ? true : undefined}
											{...form.register("url")}
										/>
										{error.url ? (
											<p className="text-ui-sm text-destructive">{error.url.message}</p>
										) : (
											<p className="text-ui-sm text-muted-foreground">{tc("alertSourceUrlHelp")}</p>
										)}
									</div>
									<div className="space-y-2">
										<Label htmlFor="dest-token">{tc("alertSourceToken")}</Label>
										<Input
											id="dest-token"
											type="password"
											autoComplete="off"
											className="font-mono"
											placeholder={channel ? tc("keepCurrentMasked") : tc("alertSourceTokenPlaceholder")}
											aria-invalid={error.token ? true : undefined}
											{...form.register("token")}
										/>
										{error.token && <p className="text-ui-sm text-destructive">{error.token.message}</p>}
									</div>
								</>
							)}
							{failure ? (
								<div role="alert" className="rounded-md border border-border p-3">
									<div className="flex items-center gap-2 text-ui-sm font-medium">
										<StatusBadge status="failed" tier="failed" showLabel={false} />
										{t("testFailed")}
									</div>
									<pre className="mt-2 whitespace-pre-wrap font-mono text-ui-xs text-muted-foreground">{failure}</pre>
								</div>
							) : (
								!channel && <p className="text-ui-sm text-muted-foreground">{t("verifyNote")}</p>
							)}
							<FormRootError form={form} />
						</form>
					</DialogBody>
					<DialogFooter className="items-center">
						<span className="grow" />
						{why && (
							<span role="note" className="text-ui-sm text-muted-foreground">
								{why}
							</span>
						)}
						<Button variant="ghost" onClick={requestClose}>
							{t("cancel")}
						</Button>
						<Button type="submit" form="dest-form" pending={saving} disabled={why !== null}>
							{channel ? t("save") : t("add")}
						</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>
			<DiscardPrompt
				{...unsaved.prompt}
				title={t("discardTitle")}
				description={t("discardDescription")}
				confirmLabel={t("discard")}
			/>
		</>
	);
}

/** A one-line notice inside a dialog: a dot, a title and an optional sentence. */
function Callout({ tone, title, children }: { tone: "failed" | "caution" | "disabled"; title: string; children?: ReactNode }) {
	return (
		<div role={tone === "failed" ? "alert" : "status"} className="flex items-start gap-2.5 rounded-md border border-border p-3">
			<StatusBadge status={tone} tier={tone} showLabel={false} className="mt-1" />
			<div className="min-w-0 space-y-0.5">
				<div className="text-ui-sm font-medium">{title}</div>
				{children && <div className="text-ui-sm text-muted-foreground">{children}</div>}
			</div>
		</div>
	);
}

/** The rules that send to a destination (built-in excluded). */
function rulesSendingTo(policies: PolicyDTO[], channelId: string): PolicyDTO[] {
	return policies.filter((p) => p.channelIds.includes(channelId));
}

/** One destination: its facts, the rules that use it, its recent deliveries, test, and its actions. */
function DestinationDetail({ hub, channel, onClose }: { hub: AlertsHub; channel: ChannelDTO; onClose: () => void }) {
	const rel = useRelativeTime();
	const t = useTranslations("alerts.dest");
	const tc = useTranslations("alerts.channels");
	const tm = useTranslations("alerts.map");
	const locale = dateLocaleFor(useLocale());
	const overlay = useAlertsOverlay();
	const builtin = isBuiltin(channel);
	const used = rulesSendingTo(hub.policies, channel.id);
	const routing = useQuery(orpc.alerts.routing.queryOptions());
	const failingSince = routing.data?.failing.find((f) => f.channelId === channel.id)?.since ?? null;
	const deliveries = useQuery(orpc.alerts.deliveries.queryOptions({ input: { channel: channel.id, limit: 6 } }));
	const [test, setTest] = useState<{ ok: true } | { ok: false; error: string } | null>(null);
	const verify = useActionMutation(verifyChannel, {
		invalidates: alertsKeys(),
		outcome: { on: "screen" },
		onSuccess: (out) => setTest(out.verified ? { ok: true } : { ok: false, error: out.error }),
	});
	const resume = useActionMutation(setChannelEnabled, { invalidates: alertsKeys(), outcome: { on: "screen" } });
	const meta = CHANNEL_TYPE_META[channel.type];
	const retiredType = channel.retired_reason === "type_removed";

	return (
		<Dialog open onOpenChange={(o) => !o && onClose()}>
			<DialogContent size="lg">
				<DialogHeader>
					<div className="flex items-center gap-3">
						<ChannelIcon type={channel.type} size={28} active={channel.enabled} />
						<div>
							<DialogTitle>{channel.name}</DialogTitle>
							<DialogDescription>{builtin ? t("builtin") : meta.name}</DialogDescription>
						</div>
					</div>
				</DialogHeader>
				<DialogBody className="space-y-5">
					{retiredType && <Callout tone="failed" title={t("retiredType", { name: meta.name })} />}
					{channel.retired_reason === "teams_connector_url" && <Callout tone="failed" title={t("retiredTeamsUrl")} />}
					{failingSince && channel.enabled && (
						<Callout tone="failed" title={t("failingSince", { since: formatDate(failingSince, "datetime", undefined, locale) })}>
							{t("failingBody")}
						</Callout>
					)}
					{!channel.enabled && !channel.retired_reason && (
						<Callout tone="disabled" title={t("paused")}>
							{t("pausedBody")}
						</Callout>
					)}
					<dl className="grid gap-x-6 gap-y-2 text-ui-sm sm:grid-cols-[8rem_1fr]">
						<dt className="text-muted-foreground">{t("type")}</dt>
						<dd>{meta.name}</dd>
						{builtin ? (
							<>
								<dt className="text-muted-foreground">{t("who")}</dt>
								<dd>
									{tc("ownersAndAdmins")}
									<div className="text-muted-foreground">{t("whoOwners")}</div>
								</dd>
							</>
						) : (
							<>
								<dt className="text-muted-foreground">{t("target")}</dt>
								<dd className="font-mono text-ui-xs">
									{meta.credential === "email"
										? channel.recipients.join(", ") || tc("noRecipients")
										: channel.has_secret
											? tc("storedEncrypted")
											: tc("notConfigured")}
								</dd>
							</>
						)}
						{channel.type === "webhook" && (
							<>
								<dt className="text-muted-foreground">{t("format")}</dt>
								<dd>{channel.format === "alertmanager" ? t("formatAlertmanager") : t("formatStandard")}</dd>
								<dt className="text-muted-foreground">{t("signing")}</dt>
								<dd>
									{t("signingFact")}
									{channel.signing_overlap_until && (
										<OverlapNote channel={channel} until={channel.signing_overlap_until} canEnd={hub.canManage} />
									)}
								</dd>
							</>
						)}
						<dt className="text-muted-foreground">{t("usedBy")}</dt>
						<dd className="flex flex-wrap gap-x-2">
							{used.length === 0 && !builtin && <span>{t("noRule")}</span>}
							{used.map((p) => (
								<Button key={p.id} variant="link" size="xs" className="h-auto px-0" onClick={() => overlay.go({ rule: p.id })}>
									{p.name}
								</Button>
							))}
							{builtin && (
								<Button variant="link" size="xs" className="h-auto px-0" onClick={() => overlay.go({ rule: "builtin:builtin" })}>
									{t("builtinRule")}
								</Button>
							)}
						</dd>
					</dl>
					<section aria-label={t("recent")} className="space-y-2">
						<SectionHeading level={3} title={t("recent")} />
						{deliveries.isPending ? (
							<Skeleton className="h-16 w-full" />
						) : deliveries.isError ? (
							<p className="text-ui-sm text-muted-foreground">{t("deliveriesFailed")}</p>
						) : deliveries.data.rows.length === 0 ? (
							<p className="text-ui-sm text-muted-foreground">{t("nothingSent")}</p>
						) : (
							<ul className="divide-y divide-border/60 rounded-md border border-border/60">
								{deliveries.data.rows.map((d) => {
									const failed = d.status === "failed" || d.status === "dead";
									const signal = signalOf(d.event_key);
									return (
										<li key={d.id} data-list-item className="flex items-center gap-3 px-3 py-2 text-ui-sm">
											<StatusBadge
												status={d.status}
												tier={failed ? "failed" : d.status === "sent" ? "active" : "idle"}
												showLabel={false}
											/>
											<span className="min-w-0 flex-1 truncate">{d.title || (signal ? tm(`signal.${signal.id}`) : d.event_key)}</span>
											<span className="shrink-0 text-muted-foreground">
												{rel(d.sent_at ?? d.created_at)}
												{d.status === "dead" && ` · ${t("givenUp")}`}
											</span>
										</li>
									);
								})}
							</ul>
						)}
					</section>
					{verify.isPending && (
						<p role="status" className="text-ui-sm text-muted-foreground">
							{t("testing")}
						</p>
					)}
					{test && !verify.isPending && (
						<div role={test.ok ? "status" : "alert"} className="rounded-md border border-border p-3">
							<div className="flex items-center gap-2 text-ui-sm font-medium">
								<StatusBadge status={test.ok ? "active" : "failed"} tier={test.ok ? "active" : "failed"} showLabel={false} />
								{test.ok ? t("testDelivered") : t("testFailed")}
							</div>
							{!test.ok && (
								<pre className="mt-2 whitespace-pre-wrap font-mono text-ui-xs text-muted-foreground">{test.error}</pre>
							)}
						</div>
					)}
				</DialogBody>
				{hub.canManage ? (
					<DialogFooter className="items-center">
						{!builtin && (
							<DropdownMenu>
								<DropdownMenuTrigger
									render={
										<Button variant="ghost" size="icon" aria-label={t("moreActions")}>
											<MoreHorizontal className="size-4" aria-hidden />
										</Button>
									}
								/>
								<DropdownMenuContent align="start">
									{channel.type === "webhook" && !retiredType && (
										<DropdownMenuItem onSelect={() => overlay.go({ rotate: "1" })}>
											<KeyRound className="size-4" aria-hidden />
											{t("rotate")}
										</DropdownMenuItem>
									)}
									{channel.enabled ? (
										<DropdownMenuItem onSelect={() => overlay.go({ confirm: `dest-pause:${channel.id}` })}>
											<Pause className="size-4" aria-hidden />
											{t("pause")}
										</DropdownMenuItem>
									) : (
										!channel.retired_reason && (
											<DropdownMenuItem onSelect={() => resume.submit({ id: channel.id, enabled: true })}>
												<Play className="size-4" aria-hidden />
												{t("resume")}
											</DropdownMenuItem>
										)
									)}
									<DropdownMenuSeparator />
									<DropdownMenuItem variant="destructive" onSelect={() => overlay.go({ confirm: `dest-delete:${channel.id}` })}>
										<Trash2 className="size-4" aria-hidden />
										{t("delete")}
									</DropdownMenuItem>
								</DropdownMenuContent>
							</DropdownMenu>
						)}
						<span className="grow" />
						{!retiredType && (
							<Button
								variant="ghost"
								pending={verify.isPending}
								onClick={() => {
									setTest(null);
									verify.submit({ id: channel.id });
								}}
							>
								<Send className="size-4" aria-hidden />
								{builtin ? t("sendTestToMe") : t("sendTest")}
							</Button>
						)}
						{!builtin && !retiredType && (
							<Button variant={failingSince ? "default" : "outline"} onClick={() => overlay.go({ edit: "1" })}>
								<Pencil className="size-4" aria-hidden />
								{failingSince && meta.credential === "url" ? t("fixUrl") : t("edit")}
							</Button>
						)}
					</DialogFooter>
				) : (
					<DialogFooter>
						<Button variant="outline" onClick={onClose}>
							{t("close")}
						</Button>
					</DialogFooter>
				)}
			</DialogContent>
		</Dialog>
	);
}

/** The rotation windows, in the order the dialog offers them. */
const ROTATION_WINDOW_CHOICES = ["1h", "24h", "7d"] as const;

/**
 * Rotate a webhook's signing secret: choose how long both secrets sign, then the show-once secret,
 * which names when the old one stops.
 */
function RotateDialog({ channel, onClose }: { channel: ChannelDTO; onClose: () => void }) {
	const t = useTranslations("alerts.dest");
	const locale = dateLocaleFor(useLocale());
	const [window, setWindow] = useState<(typeof ROTATION_WINDOW_CHOICES)[number]>("24h");
	const [rotated, setRotated] = useState<{ secret: string; until: string | null } | null>(null);
	const rotate = useActionMutation(rotateChannelSecret, {
		invalidates: alertsKeys(),
		outcome: { on: "screen" },
		onSuccess: (out) => setRotated({ secret: out.signingSecret, until: out.overlapUntil }),
	});
	// Cancel waits while the new secret is being made; the confirm button carries the motion.
	const busy = rotate.isPending;
	if (rotated)
		return (
			<SigningSecretDialog
				secret={rotated.secret}
				rotated
				overlapUntil={rotated.until ? formatDate(rotated.until, "datetime", undefined, locale) : null}
				onClose={onClose}
			/>
		);
	return (
		<Dialog open onOpenChange={(o) => !o && !busy && onClose()}>
			<DialogContent>
				<DialogHeader>
					<DialogTitle>{t("rotateTitle")}</DialogTitle>
					<DialogDescription>{channel.name}</DialogDescription>
				</DialogHeader>
				<DialogBody className="space-y-4">
					<p className="text-ui-sm">{t("rotateBody")}</p>
					<div className="space-y-2">
						<Label>{t("rotateWindow")}</Label>
						<SegmentedControl
							label={t("rotateWindow")}
							value={window}
							onChange={setWindow}
							options={ROTATION_WINDOW_CHOICES.map((w) => ({ value: w, label: t(`rotateWindowOption.${w}`) }))}
						/>
						<p className="text-ui-sm text-muted-foreground">{t("rotateWindowHelp")}</p>
					</div>
				</DialogBody>
				<DialogFooter>
					<Button variant="ghost" disabled={busy} onClick={onClose}>
						{t("cancel")}
					</Button>
					<Button pending={rotate.isPending} onClick={() => rotate.submit({ id: channel.id, window })}>
						<KeyRound className="size-4" aria-hidden />
						{t("rotateConfirm")}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}

/**
 * While a rotation's overlap runs: when the previous secret stops signing, and — for a manager —
 * "End now". Ending cannot be undone (the previous secret is deleted), so it asks once, inline, and
 * says what a receiver still checking the old secret will do.
 */
function OverlapNote({ channel, until, canEnd }: { channel: ChannelDTO; until: string; canEnd: boolean }) {
	const t = useTranslations("alerts.dest");
	const locale = dateLocaleFor(useLocale());
	const [asking, setAsking] = useState(false);
	const end = useActionMutation(endSigningOverlap, {
		invalidates: alertsKeys(),
		// The overlap line goes away.
		outcome: { on: "screen" },
		onSuccess: () => setAsking(false),
	});
	// Keep waits while the old secret is being dropped; Stop it carries the motion.
	const busy = end.isPending;
	return (
		<div className="mt-1 space-y-1 text-muted-foreground">
			<div className="flex flex-wrap items-center gap-x-2">
				<span>{t("overlapUntil", { at: formatDate(until, "datetime", undefined, locale) })}</span>
				{canEnd && !asking && (
					<Button variant="link" size="xs" className="h-auto px-0" onClick={() => setAsking(true)}>
						{t("overlapEnd")}
					</Button>
				)}
			</div>
			{asking && (
				<div role="group" aria-label={t("overlapEnd")} className="flex flex-wrap items-center gap-2">
					<span className="text-foreground">{t("overlapEndAsk")}</span>
					<Button size="xs" variant="destructive" pending={end.isPending} onClick={() => end.submit({ id: channel.id })}>
						{t("overlapEndConfirm")}
					</Button>
					<Button size="xs" variant="ghost" disabled={busy} onClick={() => setAsking(false)}>
						{t("overlapKeep")}
					</Button>
				</div>
			)}
		</div>
	);
}

/**
 * Pause or delete, each naming exactly what stops arriving here, which rules still reach someone
 * else, and which then reach nobody outside Alethia; a delete offers Pause instead.
 */
function DestinationConfirm({
	kind,
	channel,
	hub,
	onClose,
	onDone,
	onPauseInstead,
}: {
	kind: "pause" | "delete";
	channel: ChannelDTO | null;
	hub: AlertsHub;
	onClose: () => void;
	onDone: (deleted: boolean) => void;
	onPauseInstead: () => void;
}) {
	const t = useTranslations("alerts.dest");
	const pause = useActionMutation(setChannelEnabled, {
		invalidates: alertsKeys(),
		outcome: { on: "screen" },
		onSuccess: () => onDone(false),
	});
	const remove = useActionMutation(deleteChannel, {
		invalidates: alertsKeys(),
		// The destination leaves the map with the dialog; the toast says which one went.
		outcome: { on: "elsewhere", say: () => t("deleted") },
		onSuccess: () => onDone(true),
	});
	if (!channel) {
		return (
			<Dialog open onOpenChange={(o) => !o && onClose()}>
				<DialogContent>
					<DialogHeader>
						<NotFound />
					</DialogHeader>
				</DialogContent>
			</Dialog>
		);
	}
	const rules = rulesSendingTo(hub.policies, channel.id);
	const lone = rules.filter((r) => r.channelIds.length === 1);
	const shared = rules.filter((r) => r.channelIds.length > 1);
	const others = [
		...new Set(
			shared.flatMap((r) =>
				r.channelIds.filter((id) => id !== channel.id).map((id) => hub.channels.find((c) => c.id === id)?.name ?? ""),
			),
		),
	].filter(Boolean);
	const loneNotices = lone.some((r) => r.event_patterns.some((k) => signalOf(k)?.kind === "notice"));
	const busy = pause.isPending || remove.isPending;
	const isPause = kind === "pause";

	return (
		<Dialog open onOpenChange={(o) => !o && !busy && onClose()}>
			<DialogContent>
				<DialogHeader>
					<DialogTitle>{isPause ? t("pauseTitle", { name: channel.name }) : t("deleteTitle", { name: channel.name })}</DialogTitle>
				</DialogHeader>
				<div className="space-y-3 text-ui-sm">
					{rules.length > 0 ? (
						<>
							<p>{isPause ? t("stopsPaused", { name: channel.name }) : t("stops", { name: channel.name })}</p>
							<ul className="list-disc space-y-1 pl-5">
								{rules.map((r) => (
									<li key={r.id}>{r.name}</li>
								))}
							</ul>
						</>
					) : (
						<p>{t("noRuleSends")}</p>
					)}
					{shared.length > 0 && others.length > 0 && (
						<p>{t("stillReach", { rules: shared.map((r) => r.name).join(", "), destinations: others.join(", "), count: shared.length })}</p>
					)}
					{lone.length > 0 && (
						<Callout tone="caution" title={t("loneTitle", { rules: lone.map((r) => r.name).join(", ") })}>
							{loneNotices ? t("loneBodyNotices") : t("loneBody")}
						</Callout>
					)}
					<p className="text-muted-foreground">
						{isPause ? t("pausedBody") : t("historyKept")}
						{!isPause && channel.type === "pagerduty" && ` ${t("pagerdutyOpen")}`}
						{!isPause && channel.type === "incident_io" && ` ${t("incidentIoOpen")}`}
					</p>
				</div>
				<DialogFooter className="items-center">
					{!isPause && channel.enabled && (
						<Button variant="ghost" disabled={busy} onClick={onPauseInstead}>
							{t("pauseInstead")}
						</Button>
					)}
					<span className="grow" />
					<Button variant="ghost" disabled={busy} onClick={onClose}>
						{t("cancel")}
					</Button>
					{isPause ? (
						<Button variant="destructive" pending={pause.isPending} disabled={busy} onClick={() => pause.submit({ id: channel.id, enabled: false })}>
							{t("pauseConfirm")}
						</Button>
					) : (
						<Button variant="destructive" pending={remove.isPending} disabled={busy} onClick={() => remove.submit({ id: channel.id })}>
							{t("deleteConfirm")}
						</Button>
					)}
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
