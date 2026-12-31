"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// "Create a service token" (AGT-L2 design §4): name, expiry, what it can do, its projects, and the
// environments it may deploy to without a person. A 680px modal over the list (org settings design
// 2026-12-31, Δ1: the console's manage flows are modals, never side sheets), its body scrolling under
// a fixed header and footer. The token's plaintext exists once, in the action's answer, and is handed
// straight to the created dialog; nothing here keeps it.

import { zodResolver } from "@hookform/resolvers/zod";
import { useId, useMemo, useState } from "react";
import { useTranslations } from "next-intl";
import { Controller, useForm, useWatch } from "react-hook-form";
import { z } from "zod";
import { type CreatedServiceToken, createConsoleServiceToken } from "@/app/server/actions/agents/service-tokens";
import { FormRootError } from "@/components/forms/form-root-error";
import { settingsControl, settingsControlSize, SettingsSelect } from "@/components/settings/settings-ui";
import { RegionNotice, useRegionNotice } from "@/lib/actions/region-notice";
import { useActionMutation } from "@/lib/actions/use-action-mutation";
import { AGENT_SCOPES } from "@/lib/approvals/scopes";
import type { ServiceTokenEnvironmentRef } from "@/lib/queries/service-tokens";
import type { PermissionHolders } from "@/lib/rpc/procedures/agents";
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
import { Skeleton } from "@repo/ui/skeleton";
import { cn } from "@repo/ui/utils";
import { CircleAlert } from "lucide-react";
import { AutoApprovePicker, type PickerChoices } from "./auto-approve-picker";
import type { TokensT } from "./token-columns";
import { TokenNotice } from "./token-parts";
import { autoApprovableIds, SERVICE_TOKEN_READS, useTokenEnvironments } from "./token-reads";
import { DEFAULT_SCOPES, EXPIRY_CHOICES, expiryDays } from "./token-vocab";

/**
 * The create form's schema: what a person can submit, with the sentence each refusal reads as, in
 * the interface language.
 */
function createTokenFormSchema(t: TokensT) {
	return z
		.object({
			name: z.string().trim().min(1, t("create.nameRequired")).max(120, t("create.nameTooLong")),
			expires: z.enum(["30", "90", "365", "never"]),
			scopes: z.array(z.enum(AGENT_SCOPES)).min(1, t("create.scopesRequired")),
			projectMode: z.enum(["all", "some"]),
			projectIds: z.array(z.string()),
			autoApprove: z.array(z.string()),
		})
		.superRefine((value, ctx) => {
			if (value.projectMode === "some" && value.projectIds.length === 0) {
				ctx.addIssue({ code: "custom", path: ["projectIds"], message: t("create.projectsRequired") });
			}
		});
}

/** The create form's values. */
type CreateTokenForm = z.infer<ReturnType<typeof createTokenFormSchema>>;

/** A fresh form: a token that can read, plan and ask to deploy, every project, 90 days. */
const BLANK: CreateTokenForm = {
	name: "",
	expires: "90",
	scopes: DEFAULT_SCOPES,
	projectMode: "all",
	projectIds: [],
	autoApprove: [],
};

/** The environments `ids` names, from the picker's choices, in project then environment order. */
function namedEnvironments(choices: PickerChoices, ids: readonly string[]): ServiceTokenEnvironmentRef[] {
	if (choices.state !== "ready" || ids.length === 0) return [];
	const wanted = new Set(ids);
	return choices.projects.flatMap((p) =>
		p.environments
			.filter((e) => wanted.has(e.id))
			.map((e) => ({ id: e.id, name: e.name, projectId: p.projectId, projectName: p.projectName, stage: e.stage })),
	);
}

/** The create dialog's inputs. */
export interface CreateTokenDialogProps {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	/** The viewer holds `org:manage_agents`: the picker is editable. */
	canManageAgents: boolean;
	/** Who holds `org:manage_agents`, when the viewer does not: the picker's notice names them. */
	manageAgentsHolders?: PermissionHolders | null;
	/** Called once, after it is created, with the new token and its auto-approve environments named. */
	onCreated: (token: CreatedServiceToken, autoApprove: ServiceTokenEnvironmentRef[]) => void;
}

/** The "Create a service token" dialog. */
export function CreateTokenDialog({
	open,
	onOpenChange,
	canManageAgents,
	manageAgentsHolders = null,
	onCreated,
}: CreateTokenDialogProps) {
	const t = useTranslations("settings.tokens");
	const ids = { name: useId(), nameHint: useId(), nameError: useId(), scope: useId(), scopesError: useId(), project: useId(), projectsError: useId() };
	const [refusal, setRefusal] = useState<string | null>(null);
	// A failure that is not the person's (the server broke, the network dropped) stays in the dialog,
	// above its buttons, with Retry and the support reference — never only a toast behind the modal.
	const region = useRegionNotice();
	const schema = useMemo(() => createTokenFormSchema(t), [t]);
	const form = useForm<CreateTokenForm>({ resolver: zodResolver(schema), defaultValues: BLANK });
	const [scopes, projectMode, projectIds] = useWatch({ control: form.control, name: ["scopes", "projectMode", "projectIds"] });
	const canDeploy = scopes.includes("apply");
	const limitedTo = projectMode === "all" ? null : projectIds;
	const { choices, projects } = useTokenEnvironments(limitedTo, open);

	const create = useActionMutation(createConsoleServiceToken, {
		outcome: { on: "screen" },
		invalidates: SERVICE_TOKEN_READS,
		form: { instance: form, fields: ["name"] },
		onRefusal: (error) => setRefusal(error.message),
		region,
		closes: (next) => {
			form.reset(BLANK);
			onOpenChange(next);
		},
		onSuccess: (token) => onCreated(token, namedEnvironments(choices, token.autoApproveEnvironmentIds)),
	});

	const submit = form.handleSubmit((values) => {
		setRefusal(null);
		region.clear();
		// Only what the picker could have produced: non-production environments of the chosen
		// projects, on a token that can Deploy, chosen by someone who manages agents. The server
		// checks all of it again.
		const offered = autoApprovableIds(choices);
		const autoApprove =
			canManageAgents && values.scopes.includes("apply") ? values.autoApprove.filter((id) => offered.has(id)) : [];
		create.submit({
			name: values.name,
			scopes: values.scopes,
			projectIds: values.projectMode === "all" ? null : values.projectIds,
			expiresInDays: expiryDays(values.expires),
			autoApproveEnvironmentIds: autoApprove,
		});
	});

	/** Closes the dialog, unless a create is in flight; a closed dialog forgets what was typed. */
	const handleOpenChange = (next: boolean) => {
		if (!next && create.isPending) return;
		if (!next) {
			setRefusal(null);
			region.clear();
			form.reset(BLANK);
		}
		onOpenChange(next);
	};

	const errors = form.formState.errors;
	const nameError = errors.name?.message;

	return (
		<Dialog open={open} onOpenChange={handleOpenChange}>
			<DialogContent size="lg">
				<DialogHeader>
					<DialogTitle className="text-ui-lg font-medium leading-snug">{t("create.title")}</DialogTitle>
					<DialogDescription className="text-ui-sm text-text-secondary">{t("create.description")}</DialogDescription>
				</DialogHeader>
				<DialogBody>
					{/* scroll-mt: when focus scrolls the body to a control (the Name input is focused as the window
					    opens, while it is still scaling in), the label above it stays in view instead of sitting
					    under the header bar. */}
					<form
						id="create-service-token"
						noValidate
						onSubmit={(e) => void submit(e)}
						className="grid gap-6 [&_button]:scroll-mt-10 [&_input]:scroll-mt-10"
					>
						<div className="grid gap-1.5">
							<label htmlFor={ids.name} className="text-ui-sm font-medium text-text-primary">
								{t("create.name")}
							</label>
							<input
								id={ids.name}
								className={cn(settingsControl, settingsControlSize)}
								placeholder={t("create.namePlaceholder")}
								autoComplete="off"
								aria-invalid={nameError ? true : undefined}
								aria-describedby={nameError ? `${ids.nameHint} ${ids.nameError}` : ids.nameHint}
								disabled={create.isPending}
								{...form.register("name")}
							/>
							<p id={ids.nameHint} className="text-ui-sm text-text-tertiary">
								{t("create.nameHint")}
							</p>
							{nameError ? (
								<p id={ids.nameError} role="alert" className="text-ui-sm text-destructive">
									{nameError}
								</p>
							) : null}
						</div>

						<div className="grid gap-1.5">
							<span className="text-ui-sm font-medium text-text-primary" aria-hidden>
								{t("create.expires")}
							</span>
							<Controller
								control={form.control}
								name="expires"
								render={({ field }) => (
									<SettingsSelect
										aria-label={t("create.expires")}
										className="w-full sm:w-56"
										value={field.value}
										onChange={(v) => {
											const choice = EXPIRY_CHOICES.find((c) => c.value === v);
											if (choice) field.onChange(choice.value);
										}}
										options={EXPIRY_CHOICES.map((c) => ({ value: c.value, label: t(`expiry.${c.labelKey}`) }))}
									/>
								)}
							/>
						</div>

						<Controller
							control={form.control}
							name="scopes"
							render={({ field }) => (
								<fieldset className="grid gap-2" aria-describedby={errors.scopes ? ids.scopesError : undefined}>
									<legend className="mb-1 text-ui-sm font-medium text-text-primary">{t("create.whatItCanDo")}</legend>
									<ul className="grid gap-x-6 gap-y-3 sm:grid-cols-2">
										{AGENT_SCOPES.map((scope) => {
											const labelId = `${ids.scope}-${scope}`;
											return (
												<li key={scope}>
													<label className="flex cursor-pointer items-start gap-2.5">
														<Checkbox
															className="mt-0.5"
															checked={field.value.includes(scope)}
															aria-labelledby={labelId}
															aria-describedby={`${labelId}-why`}
															onCheckedChange={(next) => {
																const on = next === true;
																field.onChange(on ? [...field.value.filter((s) => s !== scope), scope] : field.value.filter((s) => s !== scope));
																// A token that cannot ask to deploy has no environments to deploy to.
																if (scope === "apply" && !on) form.setValue("autoApprove", []);
															}}
														/>
														<span className="min-w-0">
															<span id={labelId} className="block text-ui-md font-medium text-text-primary">
																{t(`scopes.${scope}.label`)}
															</span>
															<span id={`${labelId}-why`} className="block text-ui-sm text-text-tertiary">
																{t(`scopes.${scope}.description`)}
															</span>
														</span>
													</label>
												</li>
											);
										})}
									</ul>
									{errors.scopes?.message ? (
										<p id={ids.scopesError} role="alert" className="text-ui-sm text-destructive">
											{errors.scopes.message}
										</p>
									) : null}
								</fieldset>
							)}
						/>

						<fieldset className="grid gap-2" aria-describedby={errors.projectIds ? ids.projectsError : undefined}>
							<legend className="mb-1 text-ui-sm font-medium text-text-primary">{t("create.projects")}</legend>
							<div className="grid gap-2.5">
								<label className="flex cursor-pointer items-start gap-2.5">
									<input
										type="radio"
										value="all"
										className="mt-1 size-3.5 accent-[var(--ink)]"
										{...form.register("projectMode")}
									/>
									<span>
										<span className="block text-ui-md font-medium text-text-primary">{t("allProjects")}</span>
										<span className="block text-ui-sm text-text-tertiary">{t("create.allProjectsHint")}</span>
									</span>
								</label>
								<div>
									<label className="flex cursor-pointer items-start gap-2.5">
										<input
											type="radio"
											value="some"
											className="mt-1 size-3.5 accent-[var(--ink)]"
											{...form.register("projectMode")}
										/>
										<span className="block text-ui-md font-medium text-text-primary">{t("create.onlyThese")}</span>
									</label>
									{projectMode === "some" ? (
										<Controller
											control={form.control}
											name="projectIds"
											render={({ field }) =>
												projects === null ? (
													<div className="mt-2 flex gap-2 pl-6" aria-busy="true" aria-label={t("create.loadingProjects")}>
														<Skeleton className="h-6 w-20" />
														<Skeleton className="h-6 w-24" />
													</div>
												) : projects.length === 0 ? (
													<p className="mt-2 pl-6 text-ui-sm text-text-tertiary">{t("create.noProjects")}</p>
												) : (
													<ul className="mt-2 flex flex-wrap gap-x-4 gap-y-2 pl-6" aria-label={t("create.projectsLabel")}>
														{projects.map((project) => {
															const checked = field.value.includes(project.id);
															const labelId = `${ids.project}-${project.id}`;
															return (
																<li key={project.id}>
																	<label className="inline-flex cursor-pointer items-center gap-2 text-ui-md text-text-primary">
																		<Checkbox
																			checked={checked}
																			aria-labelledby={labelId}
																			onCheckedChange={(next) => {
																				const on = next === true;
																				field.onChange(
																					on
																						? [...field.value.filter((id) => id !== project.id), project.id]
																						: field.value.filter((id) => id !== project.id),
																				);
																				// Unticking a project removes its environments from the selection.
																				if (!on && choices.state === "ready") {
																					const gone = new Set(
																						choices.projects
																							.find((p) => p.projectId === project.id)
																							?.environments.map((env) => env.id) ?? [],
																					);
																					form.setValue(
																						"autoApprove",
																						form.getValues("autoApprove").filter((id) => !gone.has(id)),
																					);
																				}
																			}}
																		/>
																		<span id={labelId}>{project.name}</span>
																	</label>
																</li>
															);
														})}
													</ul>
												)
											}
										/>
									) : null}
								</div>
							</div>
							{errors.projectIds?.message ? (
								<p id={ids.projectsError} role="alert" className="text-ui-sm text-destructive">
									{errors.projectIds.message}
								</p>
							) : null}
						</fieldset>

						<Controller
							control={form.control}
							name="autoApprove"
							render={({ field }) => (
								<AutoApprovePicker
									choices={choices}
									value={field.value}
									onChange={field.onChange}
									canDeploy={canDeploy}
									canManageAgents={canManageAgents}
									holders={manageAgentsHolders}
									noProjectChosen={projectMode === "some" && projectIds.length === 0}
								/>
							)}
						/>
					</form>
				</DialogBody>
				<DialogFooter className="flex-col gap-3 sm:flex-col group-data-[framed]/dialog:items-stretch">
					{refusal ? (
						<div role="alert">
							<TokenNotice icon={<CircleAlert />} title={t("create.notCreated")}>
								{refusal}
							</TokenNotice>
						</div>
					) : null}
					<RegionNotice handle={region} />
					<FormRootError form={form} />
					<div className="flex justify-end gap-2">
						<Button type="button" variant="outline" disabled={create.isPending} onClick={() => handleOpenChange(false)}>
							{t("create.cancel")}
						</Button>
						<Button type="submit" form="create-service-token" pending={create.isPending}>
							{create.isPending ? t("create.creating") : t("createButton")}
						</Button>
					</div>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
