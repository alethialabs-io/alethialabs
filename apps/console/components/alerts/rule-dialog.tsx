"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Alerts page · the rule dialogs (alerts final design §1, P2-3): the signal picker, the rule form
// (new and edit), the built-in rule, and the delete confirm. Each lives in the URL (§4):
//   ?new=1               the picker            ?new=1&with=<key>[&to=<destination>]  the new-rule form
//   ?rule=<id>           the rule (`builtin:builtin` is the built-in one)   ?confirm=rule-delete:<id>  the delete confirm
// A read-only member opens the same rule with every control disabled and no save.

import { zodResolver } from "@hookform/resolvers/zod";
import { ChevronLeft, ChevronRight, Lock, MoreHorizontal, Plus, Power, Search, Trash2, X } from "lucide-react";
import { useMemo, useState } from "react";
import { useTranslations } from "next-intl";
import { useForm, useWatch } from "react-hook-form";
import { useQuery } from "@tanstack/react-query";
import { createPolicy, deletePolicy, type PolicyDTO, togglePolicy, updatePolicy } from "@/app/server/actions/alerts";
import type { AlertsHub } from "@/components/alerts/alerts-hub";
import { useAlertsOverlay } from "@/components/alerts/alerts-overlay";
import { ChannelIcon } from "@/components/alerts/channel-icon";
import {
	hasEnvSignal,
	newRuleValues,
	onlyNotices,
	type RuleFormValues,
	ruleFormSchema,
	ruleFormProblem,
	rulePolicyInput,
	ruleValuesOf,
	signalOf,
} from "@/components/alerts/rule-form";
import { SEVERITY_TIER } from "@/components/alerts/severity";
import { DiscardPrompt, useUnsavedGuard } from "@/components/confirm/use-unsaved-guard";
import { FormRootError } from "@/components/forms/form-root-error";
import { MAP_GROUPS, MAP_SIGNALS, type MapSignal } from "@/lib/alerts/map-catalogue";
import { useActionMutation } from "@/lib/actions/use-action-mutation";
import { alertsKeys, useAlertsUndo } from "@/lib/query/use-alerts-query";
import { orpc } from "@/lib/rpc/client";
import { Button } from "@repo/ui/button";
import { Checkbox } from "@repo/ui/checkbox";
import {
	Dialog,
	DialogBody,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@repo/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@repo/ui/dropdown-menu";
import { EmptyState } from "@repo/ui/empty";
import { Input } from "@repo/ui/input";
import { Label } from "@repo/ui/label";
import { SegmentedControl } from "@repo/ui/segmented-control";
import { StatusBadge } from "@repo/ui/status-badge";
import { cn } from "@repo/ui/utils";

/** The fields the form re-renders on, in the order {@link RuleFormDialog} reads them back. */
const WATCHED = [
	"name",
	"signals",
	"extraPatterns",
	"projectMode",
	"projectIds",
	"stageMode",
	"environmentIds",
	"channelIds",
	"repeat",
	"notifyOnResolve",
] as const;

/** Mounts whichever rule dialog the URL names. */
export function RuleDialogs({ hub }: { hub: AlertsHub }) {
	const overlay = useAlertsOverlay();
	const isNew = overlay.get("new") !== null;
	const withKey = overlay.get("with");
	const ruleId = overlay.get("rule");
	const confirm = overlay.get("confirm");
	const deleteId = confirm?.startsWith("rule-delete:") ? confirm.slice("rule-delete:".length) : null;
	const close = (keys: ("new" | "with" | "to" | "rule" | "confirm")[]) =>
		overlay.go(Object.fromEntries(keys.map((k) => [k, null])));

	const existing = ruleId ? (hub.policies.find((p) => p.id === ruleId) ?? null) : null;
	const builtin = ruleId?.startsWith("builtin:") ?? false;

	return (
		<>
			{isNew && !withKey && (
				<Dialog open onOpenChange={(o) => !o && close(["new", "with", "to"])}>
					<DialogContent size="lg">
						<SignalPicker
							policies={hub.policies}
							enterprise={hub.advancedAlerting}
							onPick={(key) => overlay.go({ with: key }, "replace")}
						/>
					</DialogContent>
				</Dialog>
			)}
			{isNew && withKey && (
				<RuleFormDialog
					key={`new:${withKey}`}
					hub={hub}
					existing={null}
					start={newRuleValues(
						withKey.split(","),
						overlay.get("to"),
						hub.channels.find((c) => c.audience === "owners_and_admins")?.id ?? null,
					)}
					onBack={() => overlay.go({ with: null }, "replace")}
					onClose={() => close(["new", "with", "to"])}
					onAddDestination={() => overlay.go({ add: "1" })}
				/>
			)}
			{ruleId && builtin && <BuiltinRuleDialog onClose={() => close(["rule"])} />}
			{ruleId && !builtin && hub.policiesKnown && existing === null && (
				<Dialog open onOpenChange={(o) => !o && close(["rule"])}>
					<DialogContent>
						<EmptyRule />
					</DialogContent>
				</Dialog>
			)}
			{existing && (
				<RuleFormDialog
					key={`rule:${existing.id}`}
					hub={hub}
					existing={existing}
					start={ruleValuesOf(existing)}
					onClose={() => close(["rule"])}
					onAddDestination={() => overlay.go({ add: "1" })}
					onDelete={() => overlay.go({ confirm: `rule-delete:${existing.id}` })}
				/>
			)}
			{deleteId && (
				<DeleteRuleDialog
					rule={hub.policies.find((p) => p.id === deleteId) ?? null}
					policies={hub.policies}
					onClose={() => close(["confirm"])}
					onDeleted={() => close(["confirm", "rule"])}
				/>
			)}
		</>
	);
}

/** "Rule not found": a link to a rule that was deleted. */
function EmptyRule() {
	const t = useTranslations("alerts.rule");
	return (
		<DialogHeader>
			<DialogTitle>{t("notFoundTitle")}</DialogTitle>
			<DialogDescription>{t("notFoundBody")}</DialogDescription>
		</DialogHeader>
	);
}

/** The catalogue, grouped and searchable; each signal says which rules already send it. */
function SignalPicker({
	policies,
	enterprise,
	onPick,
	adding,
	onBack,
	exclude = [],
}: {
	policies: PolicyDTO[];
	enterprise: boolean;
	onPick: (key: string) => void;
	adding?: boolean;
	onBack?: () => void;
	exclude?: readonly string[];
}) {
	const t = useTranslations("alerts.rule");
	const tm = useTranslations("alerts.map");
	const [query, setQuery] = useState("");
	const sentBy = useMemo(() => {
		const by = new Map<string, string[]>();
		for (const p of policies) {
			if (!p.enabled) continue;
			for (const k of p.event_patterns) by.set(k, [...(by.get(k) ?? []), p.name]);
		}
		return by;
	}, [policies]);
	const q = query.trim().toLowerCase();
	const groups = MAP_GROUPS.filter((g) => g.id !== "alerting")
		.map((g) => ({
			g,
			items: g.signals.filter(
				(s) =>
					s.kind !== "builtin" &&
					!exclude.includes(s.key) &&
					(!q || `${tm(`signal.${s.id}`)} ${tm(`desc.${s.id}`)} ${tm(`group.${g.id}`)}`.toLowerCase().includes(q)),
			),
		}))
		.filter((x) => x.items.length > 0);

	return (
		<>
			<DialogHeader>
				<div className="flex items-center gap-2">
					{onBack && (
						<Button variant="ghost" size="icon-xs" onClick={onBack} aria-label={t("back")}>
							<ChevronLeft className="size-4" aria-hidden />
						</Button>
					)}
					<DialogTitle>{adding ? t("addSignalTitle") : t("newTitle")}</DialogTitle>
				</div>
				<DialogDescription>{adding ? t("addSignalDescription") : t("newDescription")}</DialogDescription>
			</DialogHeader>
			<DialogBody className="space-y-4">
				<div className="relative">
					<Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
					<Input
						autoFocus
						className="pl-8"
						value={query}
						onChange={(e) => setQuery(e.target.value)}
						placeholder={t("searchSignals")}
						aria-label={t("searchSignalsLabel")}
					/>
				</div>
				{groups.length === 0 ? (
					<EmptyState title={t("noSignalTitle", { query })} description={t("noSignalBody")} />
				) : (
					groups.map(({ g, items }) => (
						<div key={g.id} role="group" aria-labelledby={`pick-${g.id}`} className="space-y-1">
							<div id={`pick-${g.id}`} className="text-ui-xs font-medium text-muted-foreground">
								{tm(`group.${g.id}`)}
							</div>
							{items.map((s) => (
								<SignalOption
									key={s.id}
									signal={s}
									locked={s.plan === "enterprise" && !enterprise}
									sentBy={sentBy.get(s.key) ?? []}
									onPick={() => onPick(s.key)}
								/>
							))}
						</div>
					))
				)}
			</DialogBody>
		</>
	);
}

/** One row of the picker. An Enterprise signal below the plan is shown, locked. */
function SignalOption({
	signal,
	locked,
	sentBy,
	onPick,
}: {
	signal: MapSignal;
	locked: boolean;
	sentBy: string[];
	onPick: () => void;
}) {
	const t = useTranslations("alerts.rule");
	const tm = useTranslations("alerts.map");
	return (
		<button
			type="button"
			onClick={locked ? undefined : onPick}
			aria-disabled={locked || undefined}
			className={cn(
				"flex w-full items-start gap-3 rounded-md px-2 py-2 text-left hover:bg-muted/40 focus-visible:outline-2 focus-visible:outline-ring",
				locked && "cursor-not-allowed hover:bg-transparent",
			)}
		>
			<StatusBadge status={signal.severity} tier={SEVERITY_TIER[signal.severity]} showLabel={false} className="mt-1" />
			<span className="min-w-0 flex-1">
				<span className="block text-ui-base font-medium">{tm(`signal.${signal.id}`)}</span>
				<span className="block text-ui-sm text-muted-foreground">{tm(`desc.${signal.id}`)}</span>
				{sentBy.length > 0 && (
					<span className="block text-ui-sm text-text-tertiary">{t("alreadySentBy", { rules: sentBy.join(", ") })}</span>
				)}
			</span>
			<span className="flex shrink-0 items-center gap-2 text-ui-xs text-muted-foreground">
				{signal.kind === "notice" && <span>{t("notice")}</span>}
				{locked ? (
					<span className="inline-flex items-center gap-1">
						<Lock className="size-3" aria-hidden />
						{t("enterprise")}
					</span>
				) : (
					<ChevronRight className="size-4" aria-hidden />
				)}
			</span>
		</button>
	);
}

/** The rule form, new or existing. */
function RuleFormDialog({
	hub,
	existing,
	start,
	onBack,
	onClose,
	onAddDestination,
	onDelete,
}: {
	hub: AlertsHub;
	existing: PolicyDTO | null;
	start: RuleFormValues;
	onBack?: () => void;
	onClose: () => void;
	onAddDestination: () => void;
	onDelete?: () => void;
}) {
	const t = useTranslations("alerts.rule");
	const tm = useTranslations("alerts.map");
	const readOnly = !hub.canManage;
	const [adding, setAdding] = useState(false);
	// The new rule is named after its first signal now that the labels are at hand.
	const initial = useMemo<RuleFormValues>(() => {
		const first = start.signals.length ? signalOf(start.signals[0]) : undefined;
		if (existing || !first) return start;
		const label = tm(`signal.${first.id}`);
		return { ...start, name: start.stageMode === "production" ? t("nameInProduction", { name: label }) : label };
	}, [existing, start, t, tm]);
	const form = useForm<RuleFormValues>({
		resolver: zodResolver(ruleFormSchema),
		defaultValues: initial,
		mode: "onChange",
	});
	const watched = useWatch({ control: form.control, name: WATCHED });
	const values: RuleFormValues = {
		name: watched[0],
		signals: watched[1],
		extraPatterns: watched[2],
		projectMode: watched[3],
		projectIds: watched[4],
		stageMode: watched[5],
		environmentIds: watched[6],
		channelIds: watched[7],
		repeat: watched[8],
		notifyOnResolve: watched[9],
	};
	const unsaved = useUnsavedGuard(form);
	const stats = useQuery({ ...orpc.alerts.ruleStats.queryOptions(), enabled: existing !== null });
	const routing = useQuery(orpc.alerts.routing.queryOptions());
	const failing = new Set((routing.data?.failing ?? []).map((f) => f.channelId));

	const create = useActionMutation(createPolicy, {
		invalidates: alertsKeys(),
		outcome: { on: "screen" },
		onSuccess: () => onClose(),
		form: { instance: form, fields: ["name", "channelIds"], keys: { channels: "channelIds", event_patterns: "signals" } },
	});
	const update = useActionMutation(updatePolicy, {
		invalidates: alertsKeys(),
		outcome: { on: "screen" },
		onSuccess: () => onClose(),
		form: { instance: form, fields: ["name", "channelIds"], keys: { channels: "channelIds", event_patterns: "signals" } },
	});
	const toggle = useActionMutation(togglePolicy, { invalidates: alertsKeys(), outcome: { on: "screen" } });
	const saving = create.isPending || update.isPending;

	const requestClose = () => {
		if (saving) return;
		unsaved.guard(onClose);
	};
	// Turning off closes the dialog (through the unsaved-edits guard): the dialog is modal, so while it
	// is open the toast's Undo cannot be clicked and ⌘Z, which never fires inside a dialog, cannot reach it.
	// Closed, the map shows the rule Off and the toast is the way back.
	const turnOff = useTurnOffRule(existing?.name ?? "", requestClose);
	const submit = form.handleSubmit((v) => {
		const input = rulePolicyInput(v, existing ?? undefined);
		if (existing) update.submit({ id: existing.id, ...input });
		else create.submit(input);
	});

	const signals = (values.signals ?? []).map((k) => signalOf(k)).filter((s): s is MapSignal => s !== undefined);
	const envSignals = signals.filter((s) => s.scope === "env");
	const orgSignals = signals.filter((s) => s.scope === "org");
	const notices = signals.filter((s) => s.kind === "notice");
	const noticesOnly = onlyNotices(values);
	// One reason the save is off, the first a person would fix; the same rules the schema applies.
	const why = ruleFormProblem(values);
	const stat = existing ? stats.data?.find((s) => s.ruleId === existing.id) : undefined;
	const destinations = hub.channels.filter((c) => c.retired_reason === null);
	const options = hub.conditionOptions;

	const toggleIn = (field: "projectIds" | "environmentIds" | "channelIds", id: string) => {
		const cur = form.getValues(field);
		form.setValue(field, cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id], {
			shouldDirty: true,
			shouldValidate: true,
		});
	};
	/** How a choice in the form is written: it dirties the form and re-checks it. */
	const CHANGE = { shouldDirty: true, shouldValidate: true } as const;

	return (
		<>
			<Dialog open onOpenChange={(o) => !o && requestClose()}>
				<DialogContent size="lg">
					{adding ? (
						<SignalPicker
							policies={hub.policies}
							enterprise={hub.advancedAlerting}
							adding
							exclude={values.signals}
							onBack={() => setAdding(false)}
							onPick={(key) => {
								form.setValue("signals", [...form.getValues("signals"), key], { shouldDirty: true, shouldValidate: true });
								setAdding(false);
							}}
						/>
					) : (
						<>
							<DialogHeader>
								<div className="flex items-center gap-2">
									{onBack && (
										<Button variant="ghost" size="icon-xs" onClick={onBack} aria-label={t("back")}>
											<ChevronLeft className="size-4" aria-hidden />
										</Button>
									)}
									<DialogTitle>{existing ? existing.name : t("newTitle")}</DialogTitle>
								</div>
								{existing && <DialogDescription>{t("editDescription")}</DialogDescription>}
							</DialogHeader>
							<DialogBody>
								<form id="rule-form" onSubmit={submit} className="space-y-6">
									{existing && (
										<p className="flex flex-wrap items-center gap-x-4 gap-y-1 text-ui-sm text-muted-foreground">
											<StatusBadge status={existing.enabled ? "active" : "disabled"} tier={existing.enabled ? "active" : "disabled"} label={existing.enabled ? t("on") : t("off")} />
											<span>{t("facts", { fired: stat?.fired7d ?? 0, sent: stat?.sent7d ?? 0 })}</span>
										</p>
									)}
									<div className="space-y-2">
										<Label htmlFor="rule-name">{t("name")}</Label>
										<Input id="rule-name" disabled={readOnly} {...form.register("name")} />
									</div>

									<fieldset className="space-y-2">
										<legend className="text-ui-sm font-medium">{t("when")}</legend>
										<div className="flex flex-wrap items-center gap-2">
											{signals.map((s) => (
												<span key={s.key} className="inline-flex items-center gap-1.5 rounded-md border border-border/60 px-2 py-1 text-ui-sm">
													<StatusBadge status={s.severity} tier={SEVERITY_TIER[s.severity]} showLabel={false} />
													{tm(`signal.${s.id}`)}
													{s.kind === "notice" && <span className="text-text-tertiary">· {t("notice")}</span>}
													{values.signals.length > 1 && !readOnly && (
														<button
															type="button"
															aria-label={t("removeSignal", { signal: tm(`signal.${s.id}`) })}
															className="text-muted-foreground hover:text-foreground"
															onClick={() =>
																form.setValue(
																	"signals",
																	form.getValues("signals").filter((k) => k !== s.key),
																	{ shouldDirty: true, shouldValidate: true },
																)
															}
														>
															<X className="size-3" aria-hidden />
														</button>
													)}
												</span>
											))}
											{!readOnly && (
												<Button type="button" variant="ghost" size="xs" onClick={() => setAdding(true)}>
													<Plus className="size-3" aria-hidden />
													{t("addSignal")}
												</Button>
											)}
										</div>
										{values.extraPatterns.length > 0 && (
											<p className="text-ui-sm text-muted-foreground">
												{t("otherEvents", { n: values.extraPatterns.length })} · {t("otherEventsHelp")}
											</p>
										)}
										{notices.length > 0 && (
											<p className="text-ui-sm text-muted-foreground">
												{t("noticeHelp", { notices: notices.map((s) => tm(`signal.${s.id}`)).join(", ") })}
											</p>
										)}
									</fieldset>

									<fieldset className="space-y-3">
										<legend className="text-ui-sm font-medium">{t("where")}</legend>
										{!hasEnvSignal(values) ? (
											<p className="text-ui-sm">{t("orgWide")}</p>
										) : (
											<>
												<ScopeRow label={t("projects")}>
													<SegmentedControl
														label={t("projects")}
														value={values.projectMode}
														onChange={(v) => !readOnly && form.setValue("projectMode", v, CHANGE)}
														options={[
															{ value: "all", label: t("allProjects") },
															{ value: "some", label: t("choose") },
														]}
													/>
												</ScopeRow>
												{values.projectMode === "some" && (
													<PickChips
														label={t("chooseProjects")}
														items={options.projects}
														chosen={values.projectIds}
														disabled={readOnly}
														onToggle={(id) => toggleIn("projectIds", id)}
													/>
												)}
												<ScopeRow label={t("environments")}>
													<SegmentedControl
														label={t("environments")}
														value={values.stageMode}
														onChange={(v) => !readOnly && form.setValue("stageMode", v, CHANGE)}
														options={[
															{ value: "any", label: t("anyStage") },
															{ value: "production", label: t("production") },
															{ value: "nonprod", label: t("notProduction") },
															{ value: "some", label: t("choose") },
														]}
													/>
												</ScopeRow>
												{values.stageMode === "some" && (
													<PickChips
														label={t("chooseEnvironments")}
														items={options.environments.filter(
															(e) => values.projectMode === "all" || values.projectIds.includes(e.projectId),
														)}
														chosen={values.environmentIds}
														disabled={readOnly}
														onToggle={(id) => toggleIn("environmentIds", id)}
													/>
												)}
												{orgSignals.length > 0 && envSignals.length > 0 && (
													<p className="text-ui-sm text-muted-foreground">
														{t("orgSignalsAlways", { signals: orgSignals.map((s) => tm(`signal.${s.id}`)).join(", ") })}
													</p>
												)}
											</>
										)}
									</fieldset>

									<fieldset className="space-y-2">
										<legend className="text-ui-sm font-medium">{t("tell")}</legend>
										<div className="divide-y divide-border/60 rounded-md border border-border/60">
											<div className="flex items-center gap-3 px-3 py-2 text-ui-sm">
												<Checkbox checked disabled aria-label={t("inapp")} />
												<span className="font-medium">{t("inapp")}</span>
												<span className="ml-auto text-muted-foreground">{noticesOnly ? t("inappNotices") : t("inappAlways")}</span>
											</div>
											{destinations.map((c) => {
												const id = `rule-dest-${c.id}`;
												return (
													<div key={c.id} className="flex items-center gap-3 px-3 py-2 text-ui-sm">
														<Checkbox
															id={id}
															disabled={readOnly}
															checked={values.channelIds.includes(c.id)}
															onCheckedChange={() => toggleIn("channelIds", c.id)}
														/>
														<ChannelIcon type={c.type} size={16} active={c.enabled} />
														<label htmlFor={id} className="font-medium">
															{c.name}
														</label>
														{failing.has(c.id) && <StatusBadge status="failed" tier="failed" label={t("failing")} />}
														{!c.enabled && <StatusBadge status="disabled" tier="disabled" label={t("paused")} />}
													</div>
												);
											})}
										</div>
										{!readOnly && (
											<Button type="button" variant="link" size="xs" className="px-0" onClick={onAddDestination}>
												{t("addDestination")}
											</Button>
										)}
									</fieldset>

									{noticesOnly ? (
										<div className="space-y-1">
											<div className="text-ui-sm font-medium">{t("howOften")}</div>
											<p className="text-ui-sm">{t("noticeRate")}</p>
										</div>
									) : (
										<fieldset className="space-y-2">
											<legend className="text-ui-sm font-medium">{t("whileOpen")}</legend>
											<SegmentedControl
												label={t("whileOpen")}
												value={values.repeat}
												onChange={(v) => !readOnly && form.setValue("repeat", v, CHANGE)}
												options={[
													{ value: "once", label: t("tellOnce") },
													{ value: "1h", label: t("remindHour") },
													{ value: "4h", label: t("remind4h") },
												]}
											/>
											<p className="text-ui-sm text-muted-foreground">
												{values.repeat === "once"
													? t("repeatOnce")
													: t("repeatEvery", { interval: values.repeat === "1h" ? t("hour") : t("fourHours") })}
											</p>
											<div className="flex items-center gap-2 pt-1">
												<Checkbox
													id="rule-on-resolve"
													disabled={readOnly}
													checked={values.notifyOnResolve}
													onCheckedChange={(c) => form.setValue("notifyOnResolve", c === true, CHANGE)}
												/>
												<label htmlFor="rule-on-resolve" className="text-ui-sm">
													{t("notifyOnResolve")}
												</label>
											</div>
											<p className="text-ui-sm text-muted-foreground">{t("notifyOnResolveHelp")}</p>
										</fieldset>
									)}
									<FormRootError form={form} />
								</form>
							</DialogBody>
							<DialogFooter className="items-center">
								{existing && !readOnly && (
									<DropdownMenu>
										<DropdownMenuTrigger
											render={
												<Button variant="ghost" size="icon" aria-label={t("moreActions")}>
													<MoreHorizontal className="size-4" aria-hidden />
												</Button>
											}
										/>
										<DropdownMenuContent align="start">
											<DropdownMenuItem
												onSelect={() =>
													existing.enabled
														? turnOff.submit({ id: existing.id, enabled: false })
														: toggle.submit({ id: existing.id, enabled: true })
												}
											>
												<Power className="size-4" aria-hidden />
												{existing.enabled ? t("turnOff") : t("turnOn")}
											</DropdownMenuItem>
											<DropdownMenuSeparator />
											<DropdownMenuItem variant="destructive" onSelect={onDelete}>
												<Trash2 className="size-4" aria-hidden />
												{t("delete")}
											</DropdownMenuItem>
										</DropdownMenuContent>
									</DropdownMenu>
								)}
								<span className="grow" />
								{why && !readOnly && (
									<span role="note" className="text-ui-sm text-muted-foreground">
										{t(why)}
									</span>
								)}
								<Button variant="ghost" onClick={requestClose}>
									{readOnly ? t("close") : t("cancel")}
								</Button>
								{!readOnly && (
									<Button type="submit" form="rule-form" pending={saving} disabled={why !== null}>
										{existing ? t("save") : t("create")}
									</Button>
								)}
							</DialogFooter>
						</>
					)}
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

/** One labelled row of the scope grid. */
function ScopeRow({ label, children }: { label: string; children: React.ReactNode }) {
	return (
		<div className="flex flex-wrap items-center gap-3">
			<span className="w-28 text-ui-sm text-muted-foreground">{label}</span>
			{children}
		</div>
	);
}

/** Toggle chips for a chosen set of projects or environments. */
function PickChips({
	label,
	items,
	chosen,
	disabled,
	onToggle,
}: {
	label: string;
	items: { value: string; label: string }[];
	chosen: string[];
	disabled: boolean;
	onToggle: (id: string) => void;
}) {
	return (
		<div role="group" aria-label={label} className="flex flex-wrap gap-1.5 sm:pl-31">
			{items.map((i) => {
				const on = chosen.includes(i.value);
				return (
					<button
						key={i.value}
						type="button"
						aria-pressed={on}
						disabled={disabled}
						onClick={() => onToggle(i.value)}
						className={cn(
							"rounded-md border px-2 py-1 text-ui-sm",
							on ? "border-foreground bg-muted/40 font-medium" : "border-border/60 text-muted-foreground hover:text-foreground",
						)}
					>
						{i.label}
					</button>
				);
			})}
		</div>
	);
}

/** The built-in rule: read only, always on. */
function BuiltinRuleDialog({ onClose }: { onClose: () => void }) {
	const t = useTranslations("alerts.rule");
	const tm = useTranslations("alerts.map");
	const builtins = MAP_SIGNALS.filter((s) => s.kind === "builtin");
	return (
		<Dialog open onOpenChange={(o) => !o && onClose()}>
			<DialogContent>
				<DialogHeader>
					<DialogTitle className="flex items-center gap-2">
						<Lock className="size-4" aria-hidden />
						{t("builtinTitle")}
					</DialogTitle>
					<DialogDescription>{t("builtinTag")}</DialogDescription>
				</DialogHeader>
				<p className="text-ui-sm">{t("builtinLead")}</p>
				<dl className="grid gap-x-4 gap-y-2 text-ui-sm sm:grid-cols-[auto_1fr]">
					<dt className="text-muted-foreground">{t("when")}</dt>
					<dd>
						{builtins.map((s) => (
							<div key={s.id}>
								{tm(`signal.${s.id}`)} <span className="text-text-tertiary">· {tm(`desc.${s.id}`)}</span>
							</div>
						))}
					</dd>
					<dt className="text-muted-foreground">{t("tell")}</dt>
					<dd>{t("builtinTell")}</dd>
				</dl>
				<DialogFooter>
					<Button variant="outline" onClick={onClose}>
						{t("close")}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}


/**
 * Turns a rule off in one click and offers Undo, which turns it back on at the server. Off is the
 * softer action the delete confirm offers (SPEC §1), so it is not itself asked about; the toast is
 * the way back. `after` runs once the rule is off (the delete confirm closes itself with it).
 */
function useTurnOffRule(name: string, after?: () => void) {
	const t = useTranslations("alerts.rule");
	const undo = useAlertsUndo();
	return useActionMutation(togglePolicy, {
		invalidates: alertsKeys(),
		subject: (v) => `rule-off:${v.id}`,
		outcome: {
			on: "undoable",
			say: () => t("turnedOff", { name }),
			undo: (_r, v) => undo(() => togglePolicy({ id: v.id, enabled: true })),
		},
		onSuccess: () => after?.(),
	});
}

/** "Delete <rule>?": what stops arriving, which signals then reach nobody, and "Turn it off instead". */
function DeleteRuleDialog({
	rule,
	policies,
	onClose,
	onDeleted,
}: {
	rule: PolicyDTO | null;
	policies: PolicyDTO[];
	onClose: () => void;
	onDeleted: () => void;
}) {
	const t = useTranslations("alerts.rule");
	const tm = useTranslations("alerts.map");
	const remove = useActionMutation(deletePolicy, {
		invalidates: alertsKeys(),
		// The rule leaves the map with the dialog; the toast says which one went.
		outcome: { on: "elsewhere", say: () => t("deleted") },
		onSuccess: onDeleted,
	});
	const off = useTurnOffRule(rule?.name ?? "", onDeleted);
	if (!rule) {
		return (
			<Dialog open onOpenChange={(o) => !o && onClose()}>
				<DialogContent>
					<EmptyRule />
				</DialogContent>
			</Dialog>
		);
	}
	const label = (k: string) => {
		const s = signalOf(k);
		return s ? tm(`signal.${s.id}`) : k;
	};
	const alone = rule.event_patterns.filter(
		(k) => !policies.some((o) => o.id !== rule.id && o.enabled && o.event_patterns.includes(k)),
	);
	const busy = remove.isPending || off.isPending;
	return (
		<Dialog open onOpenChange={(o) => !o && !busy && onClose()}>
			<DialogContent>
				<DialogHeader>
					<DialogTitle>{t("deleteTitle", { name: rule.name })}</DialogTitle>
				</DialogHeader>
				<div className="space-y-3 text-ui-sm">
					<p>{t("deleteStops")}</p>
					<ul className="list-disc space-y-1 pl-5">
						<li>{rule.event_patterns.map(label).join(", ")}</li>
					</ul>
					{rule.enabled && alone.length > 0 && <p>{t("deleteNobody", { signals: alone.map(label).join(", "), count: alone.length })}</p>}
					<p className="text-muted-foreground">{t("deleteOpen")}</p>
				</div>
				<DialogFooter className="items-center">
					{rule.enabled && (
						<Button variant="ghost" disabled={busy} pending={off.isPending} onClick={() => off.submit({ id: rule.id, enabled: false })}>
							{t("turnOffInstead")}
						</Button>
					)}
					<span className="grow" />
					<Button variant="ghost" disabled={busy} onClick={onClose}>
						{t("cancel")}
					</Button>
					<Button variant="destructive" pending={remove.isPending} disabled={busy} onClick={() => remove.submit({ id: rule.id })}>
						{t("deleteConfirm")}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
