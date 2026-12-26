"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Alerts hub · Channels panel. A master-detail: a rail of channels + an inline detail.
// Adding a channel opens the guided ChannelSheet (which verifies before creating); existing
// channels edit in place (no edit button) with a dirty Save/Discard bar, a standalone
// enable switch that confirms on disable, the unified ChannelVerify re-verify control, and
// a confirmed Delete. "Used by" cross-links into the Policies section.
//
// The inline editor is the add sheet's form (channel-form.ts): react-hook-form + zod, errors
// inline under their field. The form lives HERE, not in the detail, so that a selection moving off
// a channel with unsaved edits — a rail click, or a cross-link from the Policies section — is held
// behind a discard question instead of silently dropping the edits, the same rule the Policies
// panel follows. A viewer who may not manage alerts sees every mutation control disabled with its
// reason, never a missing button.
//
// Every write goes through `useActionMutation` (#6125) — pending state on its trigger, one toast
// for a refusal, and invalidation of every key that shows alert data. The panel's body follows the
// view's READ STATE: a skeleton while the first answer is in flight, a region error when it failed,
// "No channels yet" only once the org's channels were read and there are none.

import { zodResolver } from "@hookform/resolvers/zod";
import { AlertCircle, KeyRound, Plus, Send, Trash2 } from "lucide-react";
import { useId, useMemo, useState } from "react";
import { useTranslations } from "next-intl";
import { useAlertsLabels, useChannelFormMessages } from "@/components/alerts/alerts-labels";
import {
	type UseFormReturn,
	useForm,
	useFormState,
	useWatch,
} from "react-hook-form";
import {
	type ChannelDTO,
	deleteChannel,
	type PolicyDTO,
	rotateChannelSecret,
	setChannelEnabled,
	updateChannel,
} from "@/app/server/actions/alerts";
import { SigningSecretDialog } from "@/components/alerts/signing-secret-dialog";
import type { AlertsHub } from "@/components/alerts/alerts-hub";
import { AlertsPanelSkeleton } from "@/components/alerts/alerts-skeleton";
import {
	type ChannelFormValues,
	channelEditSchema,
	channelFormFrom,
	NEW_CHANNEL_FORM,
	toChannelInput,
} from "@/components/alerts/channel-form";
import { manageReason } from "@/components/errors/manage-gate";
import { RegionError } from "@repo/ui/region-error";
import { FormRootError } from "@/components/forms/form-root-error";
import { useActionMutation } from "@/lib/actions/use-action-mutation";
import { alertsKeys } from "@/lib/query/use-alerts-query";
import { ChannelIcon } from "@/components/alerts/channel-icon";
import { channelToolbarFacets } from "@/components/alerts/alerts-facets";
import { DEFAULT_CHANNEL_FILTERS } from "@/components/alerts/alerts-query";
import type { ChannelsView } from "@/components/alerts/alerts-filters";
import { channelBadge, policyBadge } from "@/components/alerts/alerts-status";
import { ClassificationChips } from "@/components/classification/classification-chips";
import { ClassificationControl } from "@/components/classification/classification-control";
import type { AssignedValue } from "@/lib/queries/classification";
import { useAssignmentsForKind } from "@/lib/query/use-classification-query";
import { ChannelSheet } from "@/components/alerts/channel-sheet";
import { ChannelVerify } from "@/components/alerts/channel-verify";
import { CHANNEL_TYPE_META } from "@/components/alerts/channel-meta";
import { ConfirmAction } from "@/components/confirm/confirm-action";
import { DiscardPrompt } from "@/components/confirm/use-unsaved-guard";
import { FieldHelp } from "@/components/alerts/field-help";
import { RecipientsEditor } from "@/components/alerts/recipients-editor";
import { countActiveFilters } from "@/lib/stores/create-filter-store";
import { useAlertChannelFilters } from "@/lib/stores/use-alerts-filters";
import { useListSearchShortcut } from "@/lib/shortcuts/use-list-search-shortcut";
import { useAlertsSection } from "@/lib/stores/use-alerts-section";
import { Button } from "@repo/ui/button";
import { DisabledReason } from "@repo/ui/disabled-reason";
import { EmptyState } from "@repo/ui/empty";
import { FilterEmpty } from "@repo/ui/filter-bar";
import { ListToolbar } from "@repo/ui/list-toolbar";
import { Input } from "@repo/ui/input";
import { Label } from "@repo/ui/label";
import { StatusBadge } from "@repo/ui/status-badge";
import { Switch } from "@repo/ui/switch";
import { cn } from "@repo/ui/utils";

/** The channel's destination as the rail and the detail summarise it, in the interface language. */
function targetOf(
	c: ChannelDTO,
	t: (key: "noRecipients" | "endpointConfigured" | "notConfigured" | "ownersAndAdmins") => string,
): string {
	if (c.audience === "owners_and_admins") return t("ownersAndAdmins");
	if (c.type === "email")
		return c.recipients.length
			? c.recipients[0] +
					(c.recipients.length > 1 ? ` +${c.recipients.length - 1}` : "")
			: t("noRecipients");
	return c.has_secret ? t("endpointConfigured") : t("notConfigured");
}

/** Every edit-form field a server validation key can name directly; the rest go to the root error. */
const CHANNEL_SERVER_FIELDS = ["name", "recipients"] as const;

/** Marks a programmatic write as an edit, and re-validates the field it wrote. */
const EDIT = { shouldDirty: true, shouldValidate: true } as const;

interface ChannelsPanelProps {
	hub: AlertsHub;
	/** The filter standard's resolved view — rows, facets, read state, active-filter count. */
	view: ChannelsView;
	onOpenPolicy: (id?: string) => void;
}

/** Channels master-detail. */
export function ChannelsPanel({ hub, view, onOpenPolicy }: ChannelsPanelProps) {
	const { channels, policies, policiesKnown, canManage, encryptionConfigured } = hub;
	const t = useTranslations("alerts.channels");
	const tf = useTranslations("alerts.facets");
	const formMessages = useChannelFormMessages();
	const editSchema = useMemo(() => channelEditSchema(formMessages), [formMessages]);
	const selectedId = useAlertsSection((s) => s.selectedChannelId);
	const setSelectedId = useAlertsSection((s) => s.setSelectedChannelId);

	const [sheetOpen, setSheetOpen] = useState(false);
	const [deleteTarget, setDeleteTarget] = useState<ChannelDTO | null>(null);
	const reason = manageReason(hub);

	const selected =
		channels.find((c) => c.id === selectedId) ?? channels[0] ?? null;

	// The channel whose values the edit form holds. Set during render whenever the detail moves to
	// another channel with nothing to lose, so it always names the channel the form is about.
	const [formFor, setFormFor] = useState<string | null>(null);
	const formChannel =
		formFor === null ? null : (channels.find((c) => c.id === formFor) ?? null);
	// The edit form, held at the panel so a selection change can be asked about (see header).
	// `values` keeps it on the channel it is about: another channel resets it, and so does a change
	// to this channel's SAVED values (compared by value — every live refetch hands back a new row
	// object, and resetting on identity would throw away an edit in progress each time).
	const form = useForm<ChannelFormValues>({
		resolver: zodResolver(editSchema),
		defaultValues: NEW_CHANNEL_FORM,
		values: formChannel ? channelFormFrom(formChannel) : undefined,
	});
	// Read during render: react-hook-form tracks `isDirty` only for a component that reads it.
	const formDirty = form.formState.isDirty;
	// The selection moved off the channel being edited while it holds unsaved edits: the detail
	// HOLDS on that channel and the discard question is asked. Keep puts the selection back.
	const held =
		canManage && formDirty && formChannel !== null && selected?.id !== formChannel.id;
	const shown = held ? formChannel : selected;
	if (!held && (shown?.id ?? null) !== formFor) {
		setFormFor(shown?.id ?? null);
	}

	// One batched query hydrates every channel row's classification chips.
	const { data: classMap = {} } = useAssignmentsForKind(
		"alert_channel",
		channels.map((c) => c.id),
	);
	const { rows, facets, stale } = view;
	const filters = useAlertChannelFilters((s) => s.filters);
	const setFilter = useAlertChannelFilters((s) => s.set);
	const resetFilters = useAlertChannelFilters((s) => s.reset);
	// Three sections share the page, so `/` answers only the section in view (the scroll-spy's).
	const inView = useAlertsSection((s) => s.active === "channels");
	const { inputRef, shortcut } = useListSearchShortcut({ enabled: inView });

	const remove = useActionMutation(deleteChannel, {
		invalidates: alertsKeys(),
		successMessage: t("deleted"),
		onSuccess: () => {
			setSelectedId(null);
			setDeleteTarget(null);
		},
	});

	// Rendered for every viewer; a viewer who may not add one is told why on the button.
	const addBtn = (
		<DisabledReason reason={reason}>
			<Button size="sm" onClick={() => setSheetOpen(true)}>
				<Plus className="mr-1 size-3.5" /> {t("add")}
			</Button>
		</DisabledReason>
	);

	const policiesUsing = (id: string) =>
		policies.filter((p) => p.channelIds.includes(id));

	return (
		<div>
			{view.state === "loading" ? (
				<AlertsPanelSkeleton kind="channels" />
			) : view.state === "error" ? (
				<RegionError title={t("loadFailed")} onRetry={view.retry} />
			) : view.universeEmpty ? (
				<EmptyState
					icon={<Send />}
					// `level={3}` under the section's own `h2`. EmptyState renders its title as a
					// plain `<div>` by default (correct inside a card or a table cell), and this
					// state heads the whole Channels region — so without the level the heading the
					// hand-rolled empty state used to carry is silently dropped from the outline,
					// which is the regression EmptyState's own docstring warns about.
					level={3}
					title={t("emptyTitle")}
					description={t("emptyDescription")}
					action={addBtn}
				/>
			) : (
				<>
					<ListToolbar
						search={{
							value: filters.search,
							onChange: (value) => setFilter("search", value),
							placeholder: t("searchPlaceholder"),
							inputRef,
							shortcut,
						}}
						facets={channelToolbarFacets(filters, setFilter, facets, tf)}
						reset={{ count: countActiveFilters(filters, DEFAULT_CHANNEL_FILTERS), onReset: resetFilters }}
						actions={addBtn}
					/>

					{/* master-detail */}
					<div className="flex flex-wrap items-start gap-4">
						{/* The filter standard's `isPlaceholderData` dim: while `stale` is true these rows are
						    the PREVIOUS query's answer, kept so the rail does not blank on a filter change
						    and marked so they are not read as the current one. */}
						<div
							className={cn(
								"min-w-[290px] flex-1 overflow-hidden rounded-xl border border-border/60 bg-background shadow-sm",
								stale && "opacity-60 transition-opacity",
							)}
						>
							<div className="px-4 py-3 font-mono text-ui-3xs uppercase tracking-[0.14em] text-text-tertiary">
								{t("configured")}
							</div>
							{rows.length === 0 ? (
								// The shared empty state, not a line of muted text: the zero-result answer
								// is the same component on every console list, and it carries the way out
								// (the audit's F10 reads `[data-slot="empty"]` for exactly this, #4939).
								<FilterEmpty noun={t("noun")} onClear={resetFilters} />
							) : (
								/*
								 * A single-select rail, so it is a listbox of options — not a stack of
								 * buttons. Two things turn on that: a screen reader gets "3 of 7,
								 * selected" instead of seven unrelated buttons, and the rail row for a
								 * channel stops COLLIDING by role with the "Used by" pill that names the
								 * same resource in the detail beside it. The listbox wraps only the rows
								 * (the "Configured channels" caption stays outside it) because a
								 * listbox's children must all be options.
								 */
								<div role="listbox" aria-label={t("configured")}>
									{rows.map((c) => (
										<ChannelRow
											key={c.id}
											channel={c}
											selected={shown?.id === c.id}
											onSelect={() => setSelectedId(c.id)}
											assignments={classMap[c.id]}
										/>
									))}
								</div>
							)}
						</div>

						<div className="min-w-[min(500px,100%)] flex-[100]">
							{shown ? (
								<ChannelDetail
									key={shown.id}
									channel={shown}
									form={form}
									// The form holds this channel's values only once `formFor` names it; for
									// the one render in which it does not yet, the detail shows the saved values.
									formReady={formFor === shown.id}
									canManage={canManage}
									reason={reason}
									encryptionConfigured={encryptionConfigured}
									usingPolicies={policiesUsing(shown.id)}
									onRequestDelete={() => setDeleteTarget(shown)}
									onOpenPolicy={onOpenPolicy}
								/>
							) : (
								<div className="rounded-xl border border-border/60 bg-background p-12 text-center text-muted-foreground text-sm shadow-sm">
									{t("selectPrompt")}
								</div>
							)}
						</div>
					</div>
				</>
			)}

			{canManage && (
				<ChannelSheet
					open={sheetOpen}
					onOpenChange={setSheetOpen}
					encryptionConfigured={encryptionConfigured}
				/>
			)}

			<DiscardPrompt
				open={held}
				title={t("discardTitle")}
				description={t("discardDescription", { name: formChannel?.name ?? "" })}
				confirmLabel={t("discardConfirm")}
				// Keep editing: back to the channel being edited, edits intact.
				onKeep={() => {
					if (formFor !== null) setSelectedId(formFor);
				}}
				// The selection has already moved; the form takes the newly selected channel's values,
				// which is what lets it through.
				onDiscard={() => form.reset(selected ? channelFormFrom(selected) : NEW_CHANNEL_FORM)}
			/>

			<ConfirmAction
				open={deleteTarget !== null}
				onOpenChange={(o) => !o && setDeleteTarget(null)}
				title={t("deleteTitle", { name: deleteTarget?.name ?? "" })}
				description={
					// Without the policies read there is no answer to "what routes here" — say so rather
					// than imply nothing does.
					!policiesKnown
						? t("deleteUnknown")
						: deleteTarget && policiesUsing(deleteTarget.id).length > 0
							? t("deleteRouted", { count: policiesUsing(deleteTarget.id).length })
							: t("deleteDescription")
				}
				confirmLabel={t("deleteConfirm")}
				pendingLabel={t("deleting")}
				severity={{ level: "confirm" }}
				mutation={remove}
				variables={deleteTarget ? { id: deleteTarget.id } : null}
			/>
		</div>
	);
}

function ChannelRow({
	channel,
	selected,
	onSelect,
	assignments,
}: {
	channel: ChannelDTO;
	selected: boolean;
	onSelect: () => void;
	assignments?: AssignedValue[];
}) {
	const t = useTranslations("alerts.channels");
	const labels = useAlertsLabels();
	return (
		<button
			type="button"
			role="option"
			// The list-item marker (#7673, components/data-table.tsx).
			data-list-item=""
			aria-selected={selected}
			onClick={onSelect}
			className={cn(
				"flex w-full items-center gap-3 border-b border-l-2 border-border/60 px-3.5 py-3 text-left transition-colors last:border-b-0 hover:bg-muted/40",
				selected ? "border-l-foreground bg-muted/40" : "border-l-transparent",
			)}
		>
			<ChannelTile type={channel.type} active={channel.is_verified} />
			<span className="min-w-0 flex-1">
				<span className="block truncate font-medium text-ui-md">
					{channel.name}
				</span>
				<span className="truncate font-mono text-ui-2xs text-muted-foreground">
					{targetOf(channel, t)}
				</span>
				<ClassificationChips
					kind="alert_channel"
					id={channel.id}
					initialAssignments={assignments}
					className="mt-1 flex"
				/>
			</span>
			<StatusBadge {...channelBadge(channel, labels.channelStatus)} showLabel={false} />
		</button>
	);
}

interface ChDetailProps {
	channel: ChannelDTO;
	/** The panel's edit form; it holds THIS channel's values while `formReady` is true. */
	form: UseFormReturn<ChannelFormValues>;
	formReady: boolean;
	canManage: boolean;
	/** Why the viewer cannot change this channel, or null when they can. */
	reason: string | null;
	encryptionConfigured: boolean;
	usingPolicies: PolicyDTO[];
	onRequestDelete: () => void;
	onOpenPolicy: (id?: string) => void;
}

/** Inline view/edit of one channel; editable in place for a manager. */
function ChannelDetail({
	channel,
	form,
	formReady,
	canManage,
	reason,
	encryptionConfigured,
	usingPolicies,
	onRequestDelete,
	onOpenPolicy,
}: ChDetailProps) {
	const meta = CHANNEL_TYPE_META[channel.type];
	const t = useTranslations("alerts.channels");
	const tt = useTranslations("alerts.types");
	const labels = useAlertsLabels();
	// A destination Alethia switched off. One of a retired type is read-only (it can only be deleted);
	// a Teams one on a retired connector URL stays editable, so a Workflows URL can bring it back.
	const retired = channel.retired_reason;
	// Editable only once the form holds this channel's values; until then the saved ones show.
	const editable = canManage && formReady && retired !== "type_removed";
	// A rotated webhook secret, held only while the show-once dialog is open.
	const [rotatedSecret, setRotatedSecret] = useState<string | null>(null);
	// Each field's `id`, paired with its `<Label htmlFor>` so the label names it.
	const routingKeyId = useId();
	const urlId = useId();
	const nameErrorId = useId();
	const [disableConfirm, setDisableConfirm] = useState(false);
	const [watchedRecipients] = useWatch({ control: form.control, name: ["recipients"] });
	const { errors, isDirty } = useFormState({ control: form.control });
	const recipients = editable ? watchedRecipients : channel.recipients;
	const dirty = editable && isDirty;

	const update = useActionMutation(updateChannel, {
		invalidates: alertsKeys(),
		successMessage: t("saved"),
		// The saved values are what the form now holds; the credential fields go back to blank
		// ("keep the stored one"), so nothing reads as unsaved after a save.
		onSuccess: () => form.reset({ ...form.getValues(), url: "", routingKey: "" }),
		form: { instance: form, fields: CHANNEL_SERVER_FIELDS },
	});
	const rotate = useActionMutation(rotateChannelSecret, {
		invalidates: alertsKeys(),
		onSuccess: (out) => setRotatedSecret(out.signingSecret),
	});
	const toggle = useActionMutation(setChannelEnabled, {
		invalidates: alertsKeys(),
		onSuccess: () => setDisableConfirm(false),
	});
	const saving = update.isPending;
	const togglePending = toggle.isPending;
	const needsKey = meta.credential !== "email" && !encryptionConfigured;

	const discard = () => form.reset();
	const save = form.handleSubmit((values) =>
		update.submit({ id: channel.id, ...toChannelInput(values, channel.enabled) }),
	);

	const applyEnabled = (next: boolean) => {
		if (togglePending) return;
		toggle.mutate({ id: channel.id, enabled: next });
	};
	const onToggle = (next: boolean) => {
		if (!next) setDisableConfirm(true); // confirm only when disabling
		else applyEnabled(true);
	};

	return (
		<div className="overflow-hidden rounded-xl border border-border/60 bg-background shadow-sm">
			{/* header */}
			<div className="flex items-start justify-between gap-4 border-b border-border/60 p-5">
				<div className="flex min-w-0 gap-3">
					<ChannelTile type={channel.type} active={channel.is_verified} size="lg" />
					<div className="min-w-0 space-y-1.5">
						{editable ? (
							<div className="space-y-1">
								{/*
								 * The detail header's name field is a real, editable input and was
								 * reachable only through its placeholder — which is not a label: it
								 * disappears the moment the field has a value, which for this field is
								 * always. The label is visually hidden because the field's own text IS
								 * the heading of the panel, so painting "Channel name" above it would
								 * say the same thing twice.
								 */}
								<Label htmlFor={`channel-name-${channel.id}`} className="sr-only">
									{t("name")}
								</Label>
								<Input
									id={`channel-name-${channel.id}`}
									placeholder={t("name")}
									aria-invalid={errors.name ? true : undefined}
									aria-describedby={errors.name ? nameErrorId : undefined}
									className="h-8 w-64 font-display font-semibold text-lg"
									{...form.register("name")}
								/>
								{errors.name && (
									<p id={nameErrorId} className="text-destructive text-xs">
										{errors.name.message}
									</p>
								)}
							</div>
						) : (
							<span className="font-display font-semibold text-lg tracking-tight">
								{channel.name}
							</span>
						)}
						<p className="max-w-prose text-muted-foreground text-xs leading-relaxed">
							{tt(`${channel.type}.desc`)}
						</p>
						{/* Classification (Workstream B) — chips + a picker for managers. */}
						<ClassificationControl
							kind="alert_channel"
							id={channel.id}
							canEdit={canManage}
							className="pt-1"
						/>
					</div>
				</div>
				<StatusBadge {...channelBadge(channel, labels.channelStatus)} className="flex-none text-ui-2xs" />
			</div>

			{/* meta */}
			<div className="flex flex-wrap border-b border-border/60">
				<MetaCell k={t("transport")} v={tt(`${channel.type}.transport`)} />
				<MetaCell k={t("target")} v={targetOf(channel, t)} mono />
				<MetaCell
					k={t("usedBy")}
					v={t("policyCount", { count: usingPolicies.length })}
				/>
			</div>

			{/* config */}
			<div className="space-y-4 border-b border-border/60 p-5">
				<div className="flex items-center gap-1.5">
					<span className="font-mono text-ui-2xs uppercase tracking-wider text-muted-foreground">
						{meta.credential === "email"
							? t("recipients")
							: meta.credential === "routingKey"
								? t("connection")
								: t("endpoint")}
					</span>
					<FieldHelp title={t("configuration")}>{tt(`${channel.type}.help`)}</FieldHelp>
				</div>

				{needsKey && (
					<div className="rounded-md border border-border/60 bg-muted/30 px-3 py-2 text-muted-foreground text-xs">
						{t.rich("needsKey", {
							code: (chunks) => <code className="font-mono text-foreground">{chunks}</code>,
						})}
					</div>
				)}

				{meta.credential === "email" && (
					<div className="space-y-1.5">
						<RecipientsEditor
							recipients={recipients}
							editable={editable}
							onChange={(next) => form.setValue("recipients", next, EDIT)}
						/>
						{editable && errors.recipients && (
							<p className="text-destructive text-xs">{errors.recipients.message}</p>
						)}
					</div>
				)}

				{meta.credential === "routingKey" && (
					<div className="space-y-2">
						<Label htmlFor={routingKeyId}>{t("routingKey")}</Label>
						{editable ? (
							<Input
								id={routingKeyId}
								placeholder={t("keepCurrentMasked")}
								className="font-mono text-xs"
								{...form.register("routingKey")}
							/>
						) : (
							<p className="font-mono text-muted-foreground text-xs">
								{channel.has_secret ? t("storedEncrypted") : t("notConfigured")}
							</p>
						)}
					</div>
				)}

				{meta.credential === "url" && (
					<div className="space-y-4">
						<div className="space-y-2">
							<Label htmlFor={urlId}>
								{channel.type === "webhook"
									? t("payloadUrl")
									: t("webhookUrl", { name: meta.name })}
							</Label>
							{editable ? (
								<Input
									id={urlId}
									placeholder={t("keepCurrentMasked")}
									aria-invalid={errors.url ? true : undefined}
									className="font-mono text-xs"
									{...form.register("url")}
								/>
							) : (
								<p className="font-mono text-muted-foreground text-xs">
									{channel.has_secret
										? t("storedEncrypted")
										: t("notConfigured")}
								</p>
							)}
							{editable && errors.url && (
								<p className="text-destructive text-xs">{errors.url.message}</p>
							)}
						</div>
						{channel.type === "webhook" && (
							<div className="space-y-2">
								<div className="flex items-center gap-1.5">
									<Label>{t("signingSecret")}</Label>
									<FieldHelp title={t("signingSecret")}>
										{t.rich("signingSecretHelp", {
											code: (chunks) => <code className="font-mono">{chunks}</code>,
										})}
									</FieldHelp>
								</div>
								{editable && (
									<Button
										variant="outline"
										size="sm"
										onClick={() => rotate.mutate({ id: channel.id })}
										pending={rotate.isPending}
									>
										<KeyRound className="size-3.5" />
										{t("rotateSecret")}
									</Button>
								)}
								<SigningSecretDialog
									secret={rotatedSecret}
									rotated
									onClose={() => setRotatedSecret(null)}
								/>
							</div>
						)}
					</div>
				)}
			</div>

			{retired && (
				<div className="flex items-start gap-2.5 border-b border-border/60 bg-muted/20 p-5 text-ui-xs text-muted-foreground">
					<AlertCircle className="mt-0.5 size-3.5 shrink-0" />
					<p className="leading-relaxed">
						{retired === "type_removed" ? t("retiredType", { name: meta.name }) : t("retiredTeamsUrl")}
					</p>
				</div>
			)}

			{/* enable — standalone, confirm on disable; shown to every viewer, usable by a manager */}
			<div className="flex items-center justify-between gap-4 border-b border-border/60 p-5">
				<div>
					<div className="text-sm">
						{channel.enabled ? t("enabled") : t("disabled")}
					</div>
					<div className="text-muted-foreground text-xs">
						{channel.enabled
							? t("enabledHint")
							: t("disabledHint")}
					</div>
				</div>
				{/*
				 * The name is "Enabled" in BOTH states — it names the control, not the state,
				 * which `aria-checked` already carries. It is also the name
				 * `apps/console/destructive-actions.yaml` records for `alerts.channel.disable`
				 * (`control: { role: switch, name: "Enabled" }`), which until now was a claim
				 * about a switch that announced nothing at all.
				 */}
				<DisabledReason reason={reason}>
					<Switch
						aria-label={t("enabled")}
						checked={channel.enabled}
						disabled={togglePending || (retired !== null && !channel.enabled)}
						onCheckedChange={onToggle}
					/>
				</DisabledReason>
			</div>

			{/* verification */}
			<div className="border-b border-border/60 p-5">
				<ChannelVerify
					channelId={channel.id}
					isVerified={channel.is_verified}
					lastVerifiedAt={channel.last_verified_at}
					reason={reason}
				/>
			</div>

			{/* used by */}
			<div className="space-y-3 border-b border-border/60 p-5">
				<div className="flex items-center gap-2">
					<span className="font-mono text-ui-2xs uppercase tracking-wider text-muted-foreground">
						{t("usedBy")}
					</span>
					{/* An in-page LINK to the Policies section, not a button that scrolls (#7673). The
					    button moved the viewport and nothing else — focus stayed here, so a keyboard
					    or screen-reader user pressed it and was told nothing, and R8 filed it inert.
					    A fragment link moves the reading position with the view and puts the section
					    in the URL; the hub's scroll-spy follows it in the sidebar. */}
					<a
						href="#policies"
						className="ml-auto text-muted-foreground text-xs hover:text-foreground"
					>
						{t("allPolicies")}
					</a>
				</div>
				{usingPolicies.length === 0 ? (
					<p className="text-muted-foreground text-xs">
						{t("unreferenced")}
					</p>
				) : (
					<div className="flex flex-wrap gap-2">
						{usingPolicies.map((p) => (
							<button
								key={p.id}
								type="button"
								onClick={() => onOpenPolicy(p.id)}
								className="flex items-center gap-2 rounded-full border border-border/60 px-3 py-1 text-muted-foreground text-xs transition-colors hover:border-foreground/30 hover:text-foreground"
							>
								<StatusBadge {...policyBadge(p, labels.policyStatus)} showLabel={false} />
								{p.name} →
							</button>
						))}
					</div>
				)}
			</div>

			{/* footer: delete */}
			<div className="flex items-center justify-end bg-muted/20 px-5 py-3">
				<DisabledReason reason={reason}>
					<Button
						variant="ghost"
						size="sm"
						onClick={onRequestDelete}
						className="text-destructive hover:text-destructive"
					>
						<Trash2 className="mr-1.5 size-3.5" /> {t("deleteConfirm")}
					</Button>
				</DisabledReason>
			</div>

			{/* dirty save bar */}
			{dirty && (
				<div className="sticky bottom-0 flex items-center justify-between gap-4 border-t border-border bg-background/95 px-5 py-3 backdrop-blur">
					<div className="min-w-0 space-y-1">
						<span className="text-muted-foreground text-xs">{t("unsaved")}</span>
						<FormRootError form={form} />
					</div>
					<div className="flex items-center gap-2">
						<Button variant="ghost" size="sm" onClick={discard} disabled={saving}>
							{t("discard")}
						</Button>
						<Button size="sm" onClick={save} disabled={saving}>
							{saving ? t("saving") : t("save")}
						</Button>
					</div>
				</div>
			)}

			<ConfirmAction
				open={disableConfirm}
				onOpenChange={setDisableConfirm}
				title={t("disableTitle")}
				description={t("disableDescription")}
				confirmLabel={t("disable")}
				pendingLabel={t("disabling")}
				severity={{ level: "confirm" }}
				mutation={toggle}
				variables={{ id: channel.id, enabled: false }}
			/>
		</div>
	);
}

function ChannelTile({
	type,
	active,
	size = "sm",
}: {
	type: ChannelDTO["type"];
	active: boolean;
	size?: "sm" | "lg";
}) {
	return (
		<span
			className={cn(
				"flex flex-none items-center justify-center rounded-md border border-border/60 bg-muted/30",
				size === "lg" ? "size-10" : "size-8",
			)}
		>
			<ChannelIcon type={type} active={active} size={size === "lg" ? 22 : 16} />
		</span>
	);
}

function MetaCell({ k, v, mono }: { k: string; v: string; mono?: boolean }) {
	return (
		<div className="min-w-[120px] flex-1 border-r border-border/60 px-5 py-3 last:border-r-0">
			<div className="font-mono text-ui-3xs uppercase tracking-wider text-muted-foreground">
				{k}
			</div>
			<div
				className={cn("mt-1.5 truncate text-ui-md", mono && "font-mono text-ui-xs")}
			>
				{v}
			</div>
		</div>
	);
}
