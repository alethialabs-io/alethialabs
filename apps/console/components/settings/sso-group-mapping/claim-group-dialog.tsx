"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// ADD OR RENAME A CLAIM GROUP (#8651, artboard claim-group-add): react-hook-form over the server's
// own schemas (`createClaimGroupSchema`, `renameClaimGroupSchema`), so the browser and the server
// refuse with the same words. The value is matched exactly and never changes after creation; only
// the name renames.
//
// PICK, DON'T TYPE (Q7). The values the organization's providers have actually sent
// (`rpc.ssoGroupMapping.claimValuesSeen`, values only) are offered under the value field; picking one
// fills it. Typing stays possible, for a group nobody has signed in with yet.

import { zodResolver } from "@hookform/resolvers/zod";
import { formatRelative } from "@repo/format";
import { Button } from "@repo/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@repo/ui/dialog";
import { cn } from "@repo/ui/utils";
import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { useId } from "react";
import { Controller, useForm, useWatch } from "react-hook-form";
import type { z } from "zod";
import { createClaimGroup, renameClaimGroup } from "@/app/server/actions/sso-group-mapping";
import { FormRootError } from "@/components/forms/form-root-error";
import { useFormatLocale } from "@/components/i18n/primitive-words";
import { SettingsSelect, settingsControl, settingsControlSize } from "@/components/settings/settings-ui";
import { ROOT_SERVER_ERROR } from "@/lib/actions/form-errors";
import { useActionMutation } from "@/lib/actions/use-action-mutation";
import { orpc } from "@/lib/rpc/client";
import type { ClaimGroupRow, GroupMappingBootstrap } from "@/lib/rpc/procedures/sso-group-mapping";
import { retryUnlessRefused } from "@/lib/rpc/refusal";
import { createClaimGroupSchema, renameClaimGroupSchema } from "@/lib/validations/sso-group-mapping";

/** The add form's values. */
type AddInput = z.input<typeof createClaimGroupSchema>;
/** The rename form's values. */
type RenameInput = z.input<typeof renameClaimGroupSchema>;

/** How many seen values the picker lists. */
const PICKER_SHOWN = 12;

/** The props of {@link ClaimGroupDialog}. */
export interface ClaimGroupDialogProps {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	providers: GroupMappingBootstrap["providers"];
	/** The group to rename; null to add one. */
	renaming: ClaimGroupRow | null;
}

/** The Add / Rename claim group dialog. */
export function ClaimGroupDialog({ open, onOpenChange, providers, renaming }: ClaimGroupDialogProps) {
	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent className="sm:max-w-lg">
				{renaming ? (
					<RenameForm group={renaming} onDone={() => onOpenChange(false)} />
				) : (
					<AddForm providers={providers} onDone={() => onOpenChange(false)} />
				)}
			</DialogContent>
		</Dialog>
	);
}

/** One labelled field with its error. */
function Field({
	id,
	label,
	help,
	error,
	children,
}: {
	id: string;
	label: string;
	help?: string;
	error?: string;
	children: React.ReactNode;
}) {
	return (
		<div className="grid gap-1.5">
			<label htmlFor={id} className="text-ui-xs text-text-tertiary">
				{label}
			</label>
			{children}
			{error ? (
				<p role="alert" className="text-ui-xs text-destructive">
					{error}
				</p>
			) : null}
			{help ? <p className="text-ui-xs text-text-tertiary">{help}</p> : null}
		</div>
	);
}

/** Adds a claim group of one provider. */
function AddForm({ providers, onDone }: { providers: GroupMappingBootstrap["providers"]; onDone: () => void }) {
	const valueId = useId();
	const labelId = useId();
	const providerId = useId();
	const t = useTranslations("access.groupMapping.claim");
	const formatLocale = useFormatLocale();
	const form = useForm<AddInput>({
		resolver: zodResolver(createClaimGroupSchema),
		defaultValues: { ssoProviderId: providers[0]?.id ?? "", claimValue: "", label: "" },
	});
	const chosenProvider = useWatch({ control: form.control, name: "ssoProviderId" });
	const typed = useWatch({ control: form.control, name: "claimValue" });
	const seen = useQuery(orpc.ssoGroupMapping.claimValuesSeen.queryOptions({ input: undefined, retry: retryUnlessRefused }));
	const offered = (seen.data ?? [])
		.filter((v) => v.ssoProviderId === chosenProvider && !v.mapped)
		.filter((v) => typed === "" || v.claimValue.includes(typed))
		.slice(0, PICKER_SHOWN);

	const create = useActionMutation(createClaimGroup, {
		invalidates: [orpc.ssoGroupMapping.key()],
		form: { instance: form, fields: ["ssoProviderId", "claimValue", "label"] },
		onRefusal: (error) => form.setError(ROOT_SERVER_ERROR, { message: error.message }),
		successMessage: t("added"),
		closes: () => onDone(),
	});
	const errors = form.formState.errors;
	const provider = providers.find((p) => p.id === chosenProvider);

	return (
		<form noValidate onSubmit={(e) => void form.handleSubmit((v) => create.submit(v))(e)} className="grid gap-4">
			<DialogHeader>
				<DialogTitle>{t("addTitle")}</DialogTitle>
				<DialogDescription>{t("addDescription")}</DialogDescription>
			</DialogHeader>
			<FormRootError form={form} />
			{providers.length > 1 ? (
				<Field id={providerId} label={t("provider")} error={errors.ssoProviderId?.message}>
					<Controller
						control={form.control}
						name="ssoProviderId"
						render={({ field }) => (
							<SettingsSelect
								aria-label={t("provider")}
								value={field.value}
								onChange={field.onChange}
								options={providers.map((p) => ({ value: p.id, label: `${p.providerId} · ${p.type.toUpperCase()}` }))}
							/>
						)}
					/>
				</Field>
			) : provider ? (
				<p className="text-ui-sm text-text-secondary">
					{t.rich("providerIs", {
						provider: provider.providerId,
						code: (chunks) => <span className="font-mono text-text-primary">{chunks}</span>,
					})}
				</p>
			) : null}
			<Field
				id={valueId}
				label={t("value")}
				error={errors.claimValue?.message}
				help={t("valueHelp")}
			>
				<input
					id={valueId}
					aria-label={t("value")}
					className={cn(settingsControl, settingsControlSize, "font-mono")}
					autoComplete="off"
					spellCheck={false}
					aria-invalid={errors.claimValue ? true : undefined}
					disabled={create.isPending}
					{...form.register("claimValue")}
				/>
			</Field>
			{offered.length > 0 ? (
				<section aria-label={t("seenLabel")} className="space-y-1.5">
					<p className="text-ui-xs text-text-tertiary">{t("seenLead")}</p>
					<ul className="max-h-40 divide-y divide-border overflow-y-auto rounded-md border border-border">
						{offered.map((v) => (
							<li key={v.claimValue}>
								<button
									type="button"
									className="flex w-full items-center justify-between gap-3 px-3 py-1.5 text-left text-ui-sm hover:bg-surface-sunken"
									onClick={() => form.setValue("claimValue", v.claimValue, { shouldDirty: true, shouldValidate: true })}
								>
									<span className="min-w-0 truncate font-mono text-text-primary">{v.claimValue}</span>
									<span className="shrink-0 text-ui-xs text-text-secondary">{formatRelative(v.lastSeenAt, undefined, formatLocale)}</span>
								</button>
							</li>
						))}
					</ul>
				</section>
			) : null}
			<Field id={labelId} label={t("name")} error={errors.label?.message} help={t("nameHelp")}>
				<input
					id={labelId}
					aria-label={t("name")}
					className={cn(settingsControl, settingsControlSize)}
					autoComplete="off"
					aria-invalid={errors.label ? true : undefined}
					disabled={create.isPending}
					{...form.register("label")}
				/>
			</Field>
			<DialogFooter>
				<Button type="button" variant="ghost" size="sm" disabled={create.isPending} onClick={onDone}>
					{t("cancel")}
				</Button>
				<Button type="submit" size="sm" pending={create.isPending}>
					{create.isPending ? t("adding") : t("add")}
				</Button>
			</DialogFooter>
		</form>
	);
}

/** Renames a claim group; its value is shown, read-only. */
function RenameForm({ group, onDone }: { group: ClaimGroupRow; onDone: () => void }) {
	const labelId = useId();
	const t = useTranslations("access.groupMapping.claim");
	const form = useForm<RenameInput>({
		resolver: zodResolver(renameClaimGroupSchema),
		defaultValues: { id: group.id, label: group.label },
	});
	const rename = useActionMutation(renameClaimGroup, {
		invalidates: [orpc.ssoGroupMapping.key(), orpc.members.key()],
		form: { instance: form, fields: ["label"] },
		onRefusal: (error) => form.setError(ROOT_SERVER_ERROR, { message: error.message }),
		successMessage: t("renamed"),
		closes: () => onDone(),
	});
	return (
		<form noValidate onSubmit={(e) => void form.handleSubmit((v) => rename.submit(v))(e)} className="grid gap-4">
			<DialogHeader>
				<DialogTitle>{t("renameTitle")}</DialogTitle>
				<DialogDescription>{t("renameDescription")}</DialogDescription>
			</DialogHeader>
			<FormRootError form={form} />
			<div className="grid gap-1">
				<span className="text-ui-xs text-text-tertiary">{t("valueLabel")}</span>
				<span className="break-all font-mono text-ui-sm text-text-primary">{group.claimValue}</span>
			</div>
			<Field id={labelId} label={t("name")} error={form.formState.errors.label?.message}>
				<input
					id={labelId}
					aria-label={t("name")}
					className={cn(settingsControl, settingsControlSize)}
					autoComplete="off"
					disabled={rename.isPending}
					{...form.register("label")}
				/>
			</Field>
			<DialogFooter>
				<Button type="button" variant="ghost" size="sm" disabled={rename.isPending} onClick={onDone}>
					{t("cancel")}
				</Button>
				<Button type="submit" size="sm" pending={rename.isPending}>
					{rename.isPending ? t("renaming") : t("rename")}
				</Button>
			</DialogFooter>
		</form>
	);
}
