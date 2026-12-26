"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// WHERE GROUPS COME FROM (#8651, artboards Main, source-none, source-switch): the organization's one
// group source and the claim that carries the groups, as one form (react-hook-form over the server's
// own `groupMappingSettingsSchema`).
//
// SAVE IS DESTRUCTIVE WHEN THE SOURCE CHANGES. A different source makes the old kind's mappings stop
// applying at once: a linked team on a claim group has nobody in it under SCIM, so it is emptied
// (owners aside). So a change of source first reads the server's source-switch preview (Q1) and, when
// it would move anyone or any mapping, asks: the confirmation names every team and role it changes,
// its button says the effect ("Switch and empty 2 teams"), and a tick is required when anyone is taken
// off a team. A change that moves nothing saves straight away; a claim-only change never asks.

import { zodResolver } from "@hookform/resolvers/zod";
import { Button } from "@repo/ui/button";
import { Checkbox } from "@repo/ui/checkbox";
import { cn } from "@repo/ui/utils";
import { useQueryClient } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { useId, useState } from "react";
import { Controller, useForm, useWatch } from "react-hook-form";
import { notify } from "@repo/ui/notify";
import type { z } from "zod";
import { updateGroupMappingSettings } from "@/app/server/actions/sso-group-mapping";
import { ConfirmAction } from "@/components/confirm/confirm-action";
import { FormRootError } from "@/components/forms/form-root-error";
import { settingsControl, settingsControlSize } from "@/components/settings/settings-ui";
import { ROOT_SERVER_ERROR } from "@/lib/actions/form-errors";
import { useActionMutation } from "@/lib/actions/use-action-mutation";
import { orpc } from "@/lib/rpc/client";
import type { GroupMappingBootstrap, GroupSourceSwitchPreview } from "@/lib/rpc/procedures/sso-group-mapping";
import { groupMappingSettingsSchema } from "@/lib/validations/sso-group-mapping";
import {
	ownersStay,
	reconcileSummary,
	sourceOptions,
	switchConfirmLabel,
	switchDescription,
	switchNeedsConfirm,
	switchTick,
	switchTitle,
} from "./group-mapping-copy";
import { SourceSwitchWarning } from "./source-switch-warning";

/** The form's values: the server's own settings input. */
type SettingsInput = z.input<typeof groupMappingSettingsSchema>;

/** The tick a switch that takes people off a team needs. */
interface TickInput {
	understood: boolean;
}

/** The props of {@link GroupSourceForm}. */
export interface GroupSourceFormProps {
	bootstrap: GroupMappingBootstrap;
	/** Whether any mapping exists, for the help under the choices. */
	hasMappings: boolean;
}

/** The group source and claim form, with the switch confirmation. */
export function GroupSourceForm({ bootstrap, hasMappings }: GroupSourceFormProps) {
	const queryClient = useQueryClient();
	const t = useTranslations("access.groupMapping.source");
	const locale = useLocale();
	const claimId = useId();
	const claimHelpId = useId();
	const [preview, setPreview] = useState<GroupSourceSwitchPreview | null>(null);
	const [pending, setPending] = useState<SettingsInput | null>(null);
	const [previewing, setPreviewing] = useState(false);

	const form = useForm<SettingsInput>({
		resolver: zodResolver(groupMappingSettingsSchema),
		values: { groupSource: bootstrap.groupSource, groupClaim: bootstrap.groupClaim },
	});
	const tick = useForm<TickInput>({ defaultValues: { understood: false } });
	const understood = useWatch({ control: tick.control, name: "understood" });
	const source = useWatch({ control: form.control, name: "groupSource" });

	const save = useActionMutation(updateGroupMappingSettings, {
		outcome: { on: "screen" },
		invalidates: [orpc.ssoGroupMapping.key(), orpc.members.key()],
		form: { instance: form, fields: ["groupSource", "groupClaim"] },
		onSuccess: (result) => {
			setPreview(null);
			setPending(null);
			// What it changed lands on Members (row 3).
			notify.done(t("saved", { summary: reconcileSummary(result.reconciled, locale) }), { subject: "group-mapping:source" });
		},
	});

	const samlProviders = bootstrap.providers.filter((p) => p.type === "saml").map((p) => p.providerId);

	const submit = form.handleSubmit(async (values) => {
		if (values.groupSource === bootstrap.groupSource) {
			save.submit(values);
			return;
		}
		setPreviewing(true);
		try {
			const next = await queryClient.fetchQuery(
				orpc.ssoGroupMapping.sourceSwitchPreview.queryOptions({ input: { groupSource: values.groupSource }, staleTime: 0 }),
			);
			if (!switchNeedsConfirm(next)) {
				save.submit(values);
				return;
			}
			tick.reset({ understood: false });
			setPending(values);
			setPreview(next);
		} catch (err: unknown) {
			form.setError(ROOT_SERVER_ERROR, {
				message: err instanceof Error ? err.message : t("previewFailed"),
			});
		} finally {
			setPreviewing(false);
		}
	});

	const needsTick = preview !== null && preview.peopleTakenOff > 0;

	return (
		<>
			<form noValidate onSubmit={(e) => void submit(e)} className="space-y-3" data-slot="group-source-form">
				<fieldset className="space-y-2">
					<legend className="text-ui-md font-medium text-text-primary">{t("legend")}</legend>
					<p className="text-ui-sm text-text-secondary">
						{t("oneAtATime")} {hasMappings ? t("otherKind") : t("pickHint")}
					</p>
					<Controller
						control={form.control}
						name="groupSource"
						render={({ field }) => (
							<div role="radiogroup" aria-label={t("groupSource")} className="grid gap-2 sm:grid-cols-3">
								{sourceOptions(locale).map((o) => (
									<label
										key={o.value}
										className={cn(
											"flex cursor-pointer gap-2 rounded-md border px-3 py-2.5",
											field.value === o.value ? "border-border-strong bg-surface-sunken" : "border-border",
										)}
									>
										<input
											type="radio"
											name={field.name}
											value={o.value}
											checked={field.value === o.value}
											onChange={() => field.onChange(o.value)}
											disabled={save.isPending || previewing}
											className="mt-0.5"
										/>
										<span className="space-y-0.5">
											<span className="block text-ui-md font-medium text-text-primary">{o.label}</span>
											<span className="block text-ui-sm text-text-secondary">{o.help}</span>
										</span>
									</label>
								))}
							</div>
						)}
					/>
				</fieldset>

				{source === "sso_claim" ? (
					<div className="grid gap-1.5 sm:max-w-md">
						<label htmlFor={claimId} className="text-ui-xs text-text-tertiary">
							{t("claimLabel")}
						</label>
						<input
							id={claimId}
							className={cn(settingsControl, settingsControlSize, "font-mono")}
							autoComplete="off"
							spellCheck={false}
							aria-describedby={claimHelpId}
							aria-invalid={form.formState.errors.groupClaim ? true : undefined}
							disabled={save.isPending || previewing}
							{...form.register("groupClaim")}
						/>
						<p id={claimHelpId} className="text-ui-xs text-text-tertiary">
							{t.rich("claimHelp", { code: (chunks) => <span className="font-mono">{chunks}</span> })}
							{samlProviders.length > 0 ? t("claimSaml", { providers: samlProviders.join(", ") }) : null}
						</p>
						{form.formState.errors.groupClaim?.message ? (
							<p role="alert" className="text-ui-xs text-destructive">
								{form.formState.errors.groupClaim.message}
							</p>
						) : null}
					</div>
				) : null}

				<FormRootError form={form} />
				<div className="flex justify-end">
					<Button
						type="submit"
						size="sm"
						disabled={!form.formState.isDirty}
						pending={save.isPending || previewing}
					>
						{save.isPending ? t("saving") : previewing ? t("checking") : t("save")}
					</Button>
				</div>
			</form>

			{preview ? (
				<ConfirmAction<SettingsInput>
					open
					onOpenChange={(open) => {
						if (!open) {
							setPreview(null);
							setPending(null);
						}
					}}
					title={switchTitle(preview, locale)}
					description={switchDescription(preview, locale)}
					confirmLabel={switchConfirmLabel(preview, locale)}
					pendingLabel={t("switching")}
					severity={{ level: "confirm" }}
					gateLabel={t("whatChanges")}
					gate={
						<div className="space-y-3">
							<SourceSwitchWarning preview={preview} />
							{needsTick ? (
								<Controller
									control={tick.control}
									name="understood"
									render={({ field }) => (
										<label className="flex items-start gap-2 text-ui-sm text-text-primary">
											<Checkbox
												checked={field.value}
												onCheckedChange={(checked) => field.onChange(checked === true)}
												className="mt-0.5"
											/>
											<span>
												{switchTick(preview, locale)} {ownersStay(locale)}
											</span>
										</label>
									)}
								/>
							) : null}
						</div>
					}
					blocked={needsTick && !understood}
					mutation={save}
					variables={pending}
				/>
			) : null}
		</>
	);
}
