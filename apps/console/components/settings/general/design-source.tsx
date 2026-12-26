"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Settings › General › "Where the design lives" (GIT-G7b, #6937; canvas section 7; founder rulings
// 2026-12-02: the mode switch lives here, and a ui → git switch can be cancelled while it waits).
//
//   In the console   the board writes the design.                       [ Switch to git ▸ form ]
//   switching        #12 adds alethia.yaml; the project switches when it merges and the first sync
//                    plans no change.                                    [ View #12 ] [ Cancel ]
//   In git           acme/shop-infra@main · alethia.yaml · synced 3f9c2e1  [ Manage in the console ]
//
// Pick one writer. Every write goes through the actions in app/server/actions/git/management-mode.ts,
// which the CLI's management routes share; they are loaded when pressed, because their module graph is
// the git loop's (see lib/canvas/store/changeset-sink.ts).

import { zodResolver } from "@hookform/resolvers/zod";
import { useQuery } from "@tanstack/react-query";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { useEffect, useState } from "react";
import { Controller, useForm, useWatch } from "react-hook-form";
import type { z } from "zod";
import { Button } from "@repo/ui/button";
import { DisabledReason } from "@repo/ui/disabled-reason";
import { StatusBadge } from "@repo/ui/status-badge";
import { Switch } from "@repo/ui/switch";
import { ConfirmAction } from "@/components/confirm/confirm-action";
import { FormRootError } from "@/components/forms/form-root-error";
import {
	SettingsCardFoot,
	SettingsField,
	SettingsInput,
	SettingsPanel,
	SettingsSection,
	SettingsSelect,
	settingsControl,
	settingsControlSize,
} from "@/components/settings/settings-ui";
import { useActionMutation } from "@/lib/actions/use-action-mutation";
import { designTargetSchema } from "@/lib/management-mode/design-target";
import { orgHref } from "@/lib/routing";
import { orpc } from "@/lib/rpc/client";
import type { DesignSourceSettings } from "@/lib/rpc/procedures/settings";
import { cn } from "@repo/ui/utils";
import { type SwitchView, switchView } from "./design-source-state";

type TargetForm = z.input<typeof designTargetSchema>;

/** The queries a design-source write moves: this section, and the board's git state. */
function designSourceKeys() {
	return [orpc.settings.designSource.key(), orpc.canvas.gitBoard.key()];
}

/** The ui → git set-up: where the file goes, what must hold first, and the switch itself. */
function SwitchToGitForm({ projectId, orgSlug, settings }: { projectId: string; orgSlug: string; settings: DesignSourceSettings }) {
	const t = useTranslations("settings.designSource");
	const first = settings.repositories[0];
	const form = useForm<TargetForm>({
		resolver: zodResolver(designTargetSchema),
		defaultValues: { repoRowId: first?.id ?? "", branch: first?.defaultBranch ?? "main", path: "alethia.yaml" },
	});
	const repoRowId = useWatch({ control: form.control, name: "repoRowId" });
	const chosen = settings.repositories.find((r) => r.id === repoRowId) ?? null;
	// A newly picked repository starts on its own default branch.
	useEffect(() => {
		if (chosen) form.setValue("branch", chosen.defaultBranch);
	}, [chosen, form]);

	const start = useActionMutation(
		async (target: TargetForm) => {
			const { switchProjectToGit } = await import("@/app/server/actions/git/management-mode");
			return switchProjectToGit({ projectId, target });
		},
		{
			invalidates: designSourceKeys(),
			outcome: { on: "screen" },
			form: { instance: form, fields: ["repoRowId", "branch", "path"] },
		},
	);

	if (settings.repositories.length === 0) {
		return (
			<div className="space-y-2 px-[22px] py-4 text-ui-sm">
				<p>{t("noRepository")}</p>
				<Button variant="outline" size="sm" render={<Link href={`${orgHref(orgSlug)}/~/connectors?connect=github`} />}>
					{t("openConnectors")}
				</Button>
			</div>
		);
	}

	const preconditions = [
		{ ok: chosen !== null, text: chosen ? t("canWrite", { repository: chosen.fullName }) : t("pickRepository") },
		{ ok: settings.stagedChanges === 0, text: settings.stagedChanges === 0 ? t("nothingStaged") : t("staged") },
		{ ok: settings.runningJobs === 0, text: settings.runningJobs === 0 ? t("noJob") : t("jobRunning") },
	];
	const blocked = !settings.canEdit
		? t("mayNotEdit")
		: preconditions.find((p) => !p.ok)?.text ?? null;

	return (
		<form noValidate aria-label={t("switchFormLabel")} onSubmit={form.handleSubmit((values) => start.submit(values))}>
			<fieldset disabled={!settings.canEdit} className="m-0 min-w-0 border-0 p-0 py-1">
				<SettingsField label={t("repositoryLabel")} hint={t("repositoryHint")}>
					<Controller
						control={form.control}
						name="repoRowId"
						render={({ field }) => (
							<SettingsSelect
								value={field.value}
								onChange={field.onChange}
								options={settings.repositories.map((r) => ({ value: r.id, label: r.fullName }))}
								className={settingsControlSize}
							/>
						)}
					/>
				</SettingsField>
				<SettingsField label={t("branchLabel")} hint={t("branchHint")}>
					<SettingsInput className={cn(settingsControl, settingsControlSize)} autoComplete="off" {...form.register("branch")} />
					{form.formState.errors.branch && (
						<span role="alert" className="text-ui-xs text-destructive">
							{t("branchError")}
						</span>
					)}
				</SettingsField>
				<SettingsField label={t("fileLabel")} hint={t("fileHint")}>
					<SettingsInput className={cn(settingsControl, settingsControlSize)} autoComplete="off" {...form.register("path")} />
					{form.formState.errors.path && (
						<span role="alert" className="text-ui-xs text-destructive">
							{t("fileError")}
						</span>
					)}
				</SettingsField>
				<ul className="space-y-1 px-[22px] pb-3 text-ui-sm" aria-label={t("beforeSwitch")}>
					{preconditions.map((p) => (
						<li key={p.text} className="flex items-center gap-2">
							<StatusBadge status={p.ok ? "ready" : "blocked"} tier={p.ok ? "active" : "failed"} showLabel={false} aria-hidden />
							{p.text}
						</li>
					))}
				</ul>
				<p className="px-[22px] pb-3 text-ui-sm text-text-secondary">
					{t("switchExplainer", { file: form.getValues("path") || t("theFile") })}
				</p>
			</fieldset>
			<FormRootError form={form} className="mx-[22px] mb-3" />
			<SettingsCardFoot>
				<DisabledReason reason={blocked}>
					<Button type="submit" size="sm" pending={start.isPending}>
						{start.isPending ? t("opening") : t("openSwitch")}
					</Button>
				</DisabledReason>
			</SettingsCardFoot>
		</form>
	);
}

/** A ui → git switch that waits on its pull request or its first sync, and how to cancel it. */
function SwitchWaiting({ projectId, settings, view }: { projectId: string; settings: DesignSourceSettings; view: SwitchView }) {
	const t = useTranslations("settings.designSource");
	const cancel = useActionMutation(
		async (input: { projectId: string }) => {
			const { cancelProjectModeSwitch } = await import("@/app/server/actions/git/management-mode");
			return cancelProjectModeSwitch(input);
		},
		{ invalidates: designSourceKeys(), outcome: { on: "screen" } },
	);
	const { management } = settings;
	const n = management.switch?.pull_request_number ?? null;
	const sentenceValues = {
		file: management.path ?? t("theDesignFile"),
		pr: n === null ? t("thePullRequest") : `#${n}`,
	};
	return (
		<div className="space-y-3 px-[22px] py-4 text-ui-sm" data-testid="design-source-switching" data-status={management.switch?.status}>
			<p className="flex items-center gap-2 font-medium">
				<StatusBadge status={view.tone} tier={view.tier} showLabel={false} aria-hidden />
				{t(`switch.${view.titleKey}`)}
			</p>
			<p className="font-mono text-ui-xs text-text-secondary">
				{management.repository}@{management.branch} · {management.path}
			</p>
			<p>{t(`switch.${view.sentenceKey}`, sentenceValues)}</p>
			{settings.switchRefusalText && <p className="text-text-secondary">{settings.switchRefusalText}</p>}
			<p className="text-text-secondary">
				{view.refused
					? t("refusedStays")
					: t("keepEditing")}
			</p>
			<div className="flex flex-wrap gap-2">
				{view.pullRequestUrl && (
					<Button variant="outline" size="sm" render={<a href={view.pullRequestUrl} target="_blank" rel="noreferrer" />}>
						{t("viewOnGitHub", { number: String(management.switch?.pull_request_number ?? "") })}
					</Button>
				)}
				<DisabledReason reason={settings.canEdit ? null : t("mayNotEdit")}>
					<Button variant="outline" size="sm" pending={cancel.isPending} onClick={() => cancel.submit({ projectId })}>
						{cancel.isPending ? t("cancelling") : t("cancelSwitch")}
					</Button>
				</DisabledReason>
			</div>
			<p className="text-ui-xs text-text-tertiary">
				{t("cancelNote", { repository: management.repository ?? t("theRepository") })}
			</p>
		</div>
	);
}

/** A git-managed project: where its file is, and the owner's way back to the console. */
function ManagedInGit({ projectId, settings }: { projectId: string; settings: DesignSourceSettings }) {
	const t = useTranslations("settings.designSource");
	const [confirming, setConfirming] = useState(false);
	const leave = useActionMutation(
		async (input: { projectId: string; confirm: boolean }) => {
			const { switchProjectToUi } = await import("@/app/server/actions/git/management-mode");
			return switchProjectToUi(input);
		},
		{ invalidates: designSourceKeys(), outcome: { on: "screen" } },
	);
	const { management } = settings;
	const synced = management.last_synced_sha
		? t("syncedAt", { sha: management.last_synced_sha.slice(0, 7) })
		: t("notSynced");
	return (
		<>
			<div className="flex flex-wrap items-center justify-between gap-3 px-[22px] py-4 text-ui-sm">
				<p>
					{t.rich("inGit", {
						synced,
						where: () => (
							<span className="font-mono">
								{management.repository}@{management.branch} · {management.path}
							</span>
						),
					})}
				</p>
				<DisabledReason reason={settings.canLeaveGit ? null : t("ownerOnly")}>
					<Button variant="outline" size="sm" onClick={() => setConfirming(true)}>
						{t("manageInConsole")}
					</Button>
				</DisabledReason>
			</div>
			<ConfirmAction
				open={confirming}
				onOpenChange={setConfirming}
				title={t("leaveTitle")}
				description={t("leaveDescription", {
					file: management.path ?? t("theDesignFile"),
					repository: management.repository ?? t("theRepository"),
				})}
				confirmLabel={t("manageInConsole")}
				pendingLabel={t("switching")}
				severity={{ level: "confirm" }}
				mutation={leave}
				variables={confirming ? { projectId, confirm: true } : null}
			/>
		</>
	);
}

/** The re-scan opt-in (GIT-G12): a push to a source repository proposes the file's change. */
function RescanSwitch({ projectId, settings }: { projectId: string; settings: DesignSourceSettings }) {
	const t = useTranslations("settings.designSource");
	const toggle = useActionMutation(
		async (input: { projectId: string; enabled: boolean }) => {
			const { setRescanOnPush } = await import("@/app/server/actions/git/management-mode");
			return setRescanOnPush(input);
		},
		{ invalidates: [orpc.settings.designSource.key()], outcome: { on: "screen" } },
	);
	return (
		<SettingsField
			label={t("rescanLabel")}
			hint={t("rescanHint")}
		>
			<DisabledReason reason={settings.canEdit ? null : t("mayNotEdit")}>
				<Switch
					aria-label={t("rescanLabel")}
					checked={settings.rescanOnPush}
					disabled={toggle.isPending}
					onCheckedChange={(enabled) => toggle.submit({ projectId, enabled })}
				/>
			</DisabledReason>
		</SettingsField>
	);
}

/** Settings › General › "Where the design lives", for project `projectId`. */
export function DesignSourceSection({ projectId, orgSlug }: { projectId: string; orgSlug: string }) {
	const t = useTranslations("settings.designSource");
	const query = useQuery(orpc.settings.designSource.queryOptions({ input: { projectId } }));
	const [choice, setChoice] = useState<"console" | "git">("console");
	const settings = query.data;
	if (!settings) return null;
	const { management } = settings;
	const view = switchView(management);

	return (
		<SettingsSection title={t("title")}>
			<SettingsPanel>
				<p className="px-[22px] pt-4 text-ui-sm text-text-secondary">
					{t("intro")}
				</p>
				{management.mode === "git" ? (
					<ManagedInGit projectId={projectId} settings={settings} />
				) : view ? (
					<SwitchWaiting projectId={projectId} settings={settings} view={view} />
				) : (
					<>
						<div role="radiogroup" aria-label={t("title")} className="grid gap-2 px-[22px] py-3 sm:grid-cols-2">
							{(
								[
									{ value: "console", title: t("consoleTitle"), body: t("consoleBody") },
									{ value: "git", title: t("gitTitle"), body: t("gitBody") },
								] satisfies { value: "console" | "git"; title: string; body: string }[]
							).map((option) => (
								<button
									key={option.value}
									type="button"
									role="radio"
									aria-checked={choice === option.value}
									onClick={() => setChoice(option.value)}
									className={cn(
										"rounded-md border p-3 text-left text-ui-sm",
										choice === option.value ? "border-foreground" : "border-border",
									)}
								>
									<span className="block font-medium">{option.title}</span>
									<span className="block text-text-secondary">{option.body}</span>
								</button>
							))}
						</div>
						{choice === "git" && <SwitchToGitForm projectId={projectId} orgSlug={orgSlug} settings={settings} />}
					</>
				)}
				{(management.mode === "git" || choice === "git") && (
					<div className="border-t border-border py-1">
						<RescanSwitch projectId={projectId} settings={settings} />
					</div>
				)}
			</SettingsPanel>
		</SettingsSection>
	);
}
