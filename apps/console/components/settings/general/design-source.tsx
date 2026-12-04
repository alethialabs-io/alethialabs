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
		{ invalidates: designSourceKeys(), form: { instance: form, fields: ["repoRowId", "branch", "path"] } },
	);

	if (settings.repositories.length === 0) {
		return (
			<div className="space-y-2 px-[22px] py-4 text-ui-sm">
				<p>The GitHub app has no repository it can write for this organization.</p>
				<Button variant="outline" size="sm" render={<Link href={`${orgHref(orgSlug)}/~/connectors?connect=github`} />}>
					Open GitHub in Connectors
				</Button>
			</div>
		);
	}

	const preconditions = [
		{ ok: chosen !== null, text: chosen ? `The GitHub app can write to ${chosen.fullName}` : "Pick a repository the GitHub app can write" },
		{ ok: settings.stagedChanges === 0, text: settings.stagedChanges === 0 ? "Nothing is staged on the board" : "Changes are staged on the board: deploy or discard them first" },
		{ ok: settings.runningJobs === 0, text: settings.runningJobs === 0 ? "No job is running" : "A job is running: wait for it to finish" },
	];
	const blocked = !settings.canEdit
		? "You may not edit this project."
		: preconditions.find((p) => !p.ok)?.text ?? null;

	return (
		<form noValidate aria-label="Switch to git" onSubmit={form.handleSubmit((values) => start.submit(values))}>
			<fieldset disabled={!settings.canEdit} className="m-0 min-w-0 border-0 p-0 py-1">
				<SettingsField label="Repository" hint="A repository the GitHub app installation can write.">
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
				<SettingsField label="Branch" hint="Pull requests from the board merge into it.">
					<SettingsInput className={cn(settingsControl, settingsControlSize)} autoComplete="off" {...form.register("branch")} />
					{form.formState.errors.branch && (
						<span role="alert" className="text-ui-xs text-destructive">
							Use a plain branch name.
						</span>
					)}
				</SettingsField>
				<SettingsField label="File" hint="A YAML file at this path holds the design.">
					<SettingsInput className={cn(settingsControl, settingsControlSize)} autoComplete="off" {...form.register("path")} />
					{form.formState.errors.path && (
						<span role="alert" className="text-ui-xs text-destructive">
							Use a plain path ending in .yaml or .yml.
						</span>
					)}
				</SettingsField>
				<ul className="space-y-1 px-[22px] pb-3 text-ui-sm" aria-label="Before the switch">
					{preconditions.map((p) => (
						<li key={p.text} className="flex items-center gap-2">
							<StatusBadge status={p.ok ? "ready" : "blocked"} tier={p.ok ? "active" : "failed"} showLabel={false} aria-hidden />
							{p.text}
						</li>
					))}
				</ul>
				<p className="px-[22px] pb-3 text-ui-sm text-text-secondary">
					This opens a pull request that adds {form.getValues("path") || "the file"}, exported from the current design. The
					project switches when that pull request merges and the first sync plans no change. Secrets and cloud account
					references stay in Alethia.
				</p>
			</fieldset>
			<FormRootError form={form} className="mx-[22px] mb-3" />
			<SettingsCardFoot>
				<DisabledReason reason={blocked}>
					<Button type="submit" size="sm" pending={start.isPending}>
						{start.isPending ? "Opening pull request…" : "Open pull request to switch"}
					</Button>
				</DisabledReason>
			</SettingsCardFoot>
		</form>
	);
}

/** A ui → git switch that waits on its pull request or its first sync, and how to cancel it. */
function SwitchWaiting({ projectId, settings, view }: { projectId: string; settings: DesignSourceSettings; view: SwitchView }) {
	const cancel = useActionMutation(
		async (input: { projectId: string }) => {
			const { cancelProjectModeSwitch } = await import("@/app/server/actions/git/management-mode");
			return cancelProjectModeSwitch(input);
		},
		{ invalidates: designSourceKeys(), successMessage: "Switch cancelled" },
	);
	const { management } = settings;
	return (
		<div className="space-y-3 px-[22px] py-4 text-ui-sm" data-testid="design-source-switching" data-status={management.switch?.status}>
			<p className="flex items-center gap-2 font-medium">
				<StatusBadge status={view.tone} tier={view.tier} showLabel={false} aria-hidden />
				{view.title}
			</p>
			<p className="font-mono text-ui-xs text-text-secondary">
				{management.repository}@{management.branch} · {management.path}
			</p>
			<p>{view.sentence}</p>
			{settings.switchRefusalText && <p className="text-text-secondary">{settings.switchRefusalText}</p>}
			<p className="text-text-secondary">
				{view.refused
					? "The project stays in the console so nothing is deployed by surprise."
					: "Keep editing here if you need to. Anything you deploy before the pull request merges makes the file out of date, and the switch will stop at the first sync."}
			</p>
			<div className="flex flex-wrap gap-2">
				{view.pullRequestUrl && (
					<Button variant="outline" size="sm" render={<a href={view.pullRequestUrl} target="_blank" rel="noreferrer" />}>
						View #{management.switch?.pull_request_number} on GitHub
					</Button>
				)}
				<DisabledReason reason={settings.canEdit ? null : "You may not edit this project."}>
					<Button variant="outline" size="sm" pending={cancel.isPending} onClick={() => cancel.submit({ projectId })}>
						{cancel.isPending ? "Cancelling…" : "Cancel the switch"}
					</Button>
				</DisabledReason>
			</div>
			<p className="text-ui-xs text-text-tertiary">
				Cancelling closes the pull request if it is open and keeps the design in the console. Nothing in{" "}
				{management.repository ?? "the repository"} changes.
			</p>
		</div>
	);
}

/** A git-managed project: where its file is, and the owner's way back to the console. */
function ManagedInGit({ projectId, settings }: { projectId: string; settings: DesignSourceSettings }) {
	const [confirming, setConfirming] = useState(false);
	const leave = useActionMutation(
		async (input: { projectId: string; confirm: boolean }) => {
			const { switchProjectToUi } = await import("@/app/server/actions/git/management-mode");
			return switchProjectToUi(input);
		},
		{ invalidates: designSourceKeys() },
	);
	const { management } = settings;
	const synced = management.last_synced_sha ? ` · synced ${management.last_synced_sha.slice(0, 7)}` : " · not synced yet";
	return (
		<>
			<div className="flex flex-wrap items-center justify-between gap-3 px-[22px] py-4 text-ui-sm">
				<p>
					In git ·{" "}
					<span className="font-mono">
						{management.repository}@{management.branch} · {management.path}
					</span>
					{synced}
				</p>
				<DisabledReason reason={settings.canLeaveGit ? null : "Only an owner can do this."}>
					<Button variant="outline" size="sm" onClick={() => setConfirming(true)}>
						Manage in the console
					</Button>
				</DisabledReason>
			</div>
			<ConfirmAction
				open={confirming}
				onOpenChange={setConfirming}
				title="Manage this project in the console?"
				description={`Alethia stops reading ${management.path ?? "the design file"}. The board becomes the design's only writer. Alethia checks on open pull requests finish as neutral, with this switch as the reason. Your staged changes are kept. The file stays in ${management.repository ?? "the repository"}; delete it yourself if you no longer want it.`}
				confirmLabel="Manage in the console"
				pendingLabel="Switching…"
				severity={{ level: "confirm" }}
				mutation={leave}
				variables={confirming ? { projectId, confirm: true } : null}
			/>
		</>
	);
}

/** The re-scan opt-in (GIT-G12): a push to a source repository proposes the file's change. */
function RescanSwitch({ projectId, settings }: { projectId: string; settings: DesignSourceSettings }) {
	const toggle = useActionMutation(
		async (input: { projectId: string; enabled: boolean }) => {
			const { setRescanOnPush } = await import("@/app/server/actions/git/management-mode");
			return setRescanOnPush(input);
		},
		{ invalidates: [orpc.settings.designSource.key()] },
	);
	return (
		<SettingsField
			label="Re-scan source repositories on push"
			hint="When a source repository changes what it needs, Alethia opens a pull request proposing the change to the design file. Off by default. On Hobby, re-scan by hand only."
		>
			<DisabledReason reason={settings.canEdit ? null : "You may not edit this project."}>
				<Switch
					aria-label="Re-scan source repositories on push"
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
	const query = useQuery(orpc.settings.designSource.queryOptions({ input: { projectId } }));
	const [choice, setChoice] = useState<"console" | "git">("console");
	const settings = query.data;
	if (!settings) return null;
	const { management } = settings;
	const view = switchView(management);

	return (
		<SettingsSection title="Where the design lives">
			<SettingsPanel>
				<p className="px-[22px] pt-4 text-ui-sm text-text-secondary">
					Pick one writer. The console, or a file in a repository that changes through pull requests.
				</p>
				{management.mode === "git" ? (
					<ManagedInGit projectId={projectId} settings={settings} />
				) : view ? (
					<SwitchWaiting projectId={projectId} settings={settings} view={view} />
				) : (
					<>
						<div role="radiogroup" aria-label="Where the design lives" className="grid gap-2 px-[22px] py-3 sm:grid-cols-2">
							{(
								[
									{ value: "console", title: "In the console", body: "Edit on the Architecture board, then deploy." },
									{ value: "git", title: "In git", body: "A design file in one repository. Board edits open pull requests." },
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
