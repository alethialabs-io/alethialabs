"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// MAP A GROUP TO A ROLE (#8651, artboard role-mapping): Admin or Member, never Owner (the role enum
// has no owner, Q10). The group list is the CURRENT source's groups — claim groups while the source is
// the SSO claim, SCIM groups while it is SCIM — and both, under two headings, while it is None, when
// the help says nothing applies yet. On success every active member is reconciled; the toast reads
// what that changed.

import { zodResolver } from "@hookform/resolvers/zod";
import { Button } from "@repo/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@repo/ui/dialog";
import { cn } from "@repo/ui/utils";
import { useLocale, useTranslations } from "next-intl";
import { useMemo } from "react";
import { Controller, useForm, useWatch } from "react-hook-form";
import { notify } from "@repo/ui/notify";
import { z } from "zod";
import { createRoleMapping } from "@/app/server/actions/sso-group-mapping";
import { FormRootError } from "@/components/forms/form-root-error";
import { ROOT_SERVER_ERROR } from "@/lib/actions/form-errors";
import { useActionMutation } from "@/lib/actions/use-action-mutation";
import { IDP_MAPPED_MEMBER_ROLES } from "@/lib/db/schema/enterprise-identity";
import { orpc } from "@/lib/rpc/client";
import type { MappingSource } from "@/lib/validations/sso-group-mapping";
import { reconcileSummary, roleLabel } from "./group-mapping-copy";
import { type GroupOption, GroupPicker, sourceOfOption } from "./group-picker";

/** The form: one group (by its picker value) and one mapped role; `pickGroup` words a missing group. */
const roleMappingForm = (pickGroup: string) =>
	z.object({
		group: z.string().min(1, pickGroup),
		role: z.enum(IDP_MAPPED_MEMBER_ROLES),
	});

/** The form's values. */
type RoleMappingInput = z.input<ReturnType<typeof roleMappingForm>>;

/** The props of {@link RoleMappingDialog}. */
export interface RoleMappingDialogProps {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	orgName: string;
	/** The groups a mapping can read, for the current source. */
	groups: readonly GroupOption[];
	/** Shown under the group picker: which source's groups these are. */
	groupsHelp: string;
}

/** The Map to a role dialog. */
export function RoleMappingDialog({ open, onOpenChange, orgName, groups, groupsHelp }: RoleMappingDialogProps) {
	const t = useTranslations("access.groupMapping.role");
	const locale = useLocale();
	const schema = useMemo(() => roleMappingForm(t("pickGroup")), [t]);
	const form = useForm<RoleMappingInput>({
		resolver: zodResolver(schema),
		defaultValues: { group: "", role: "admin" },
	});
	const role = useWatch({ control: form.control, name: "role" });
	const create = useActionMutation(
		(input: RoleMappingInput & { source: MappingSource }) => createRoleMapping({ source: input.source, role: input.role }),
		{
			outcome: { on: "screen" },
			invalidates: [orpc.ssoGroupMapping.key(), orpc.members.key()],
			onRefusal: (error) => form.setError(ROOT_SERVER_ERROR, { message: error.message }),
			closes: () => {
				form.reset({ group: "", role: "admin" });
				onOpenChange(false);
			},
			onSuccess: (result, input) => {
				const name = groups.find((g) => g.value === input.group)?.name ?? t("theGroup");
				// What it changed lands on Members, not here (row 3).
				notify.done(t("created", { name, role: roleLabel(input.role, locale), summary: reconcileSummary(result.reconciled, locale) }), {
					subject: `group-mapping:${input.group}`,
				});
			},
		},
	);

	return (
		<Dialog
			open={open}
			onOpenChange={(next) => {
				if (!next && create.isPending) return;
				onOpenChange(next);
			}}
		>
			<DialogContent className="sm:max-w-lg">
				<form
					noValidate
					onSubmit={(e) =>
						void form.handleSubmit((v) => {
							const source = sourceOfOption(groups, v.group);
							if (!source) {
								form.setError("group", { message: t("pickGroup") });
								return;
							}
							create.submit({ ...v, source });
						})(e)
					}
					className="grid gap-4"
				>
					<DialogHeader>
						<DialogTitle>{t("title")}</DialogTitle>
						<DialogDescription>{t("description", { org: orgName })}</DialogDescription>
					</DialogHeader>
					<FormRootError form={form} />
					<Controller
						control={form.control}
						name="group"
						render={({ field, fieldState }) => (
							<GroupPicker
								label={t("group")}
								groups={groups}
								value={field.value}
								onChange={field.onChange}
								help={groupsHelp}
								error={fieldState.error?.message}
							/>
						)}
					/>
					<Controller
						control={form.control}
						name="role"
						render={({ field }) => (
							<fieldset className="grid gap-2">
								<legend className="mb-1.5 text-ui-xs text-text-tertiary">{t("role")}</legend>
								<div role="radiogroup" aria-label={t("role")} className="grid gap-2 sm:grid-cols-2">
									{IDP_MAPPED_MEMBER_ROLES.map((r) => (
										<label
											key={r}
											className={cn(
												"flex cursor-pointer gap-2 rounded-md border px-3 py-2.5",
												field.value === r ? "border-border-strong bg-surface-sunken" : "border-border",
											)}
										>
											<input
												type="radio"
												name={field.name}
												value={r}
												checked={field.value === r}
												onChange={() => field.onChange(r)}
												className="mt-0.5"
											/>
											<span>
												<span className="block text-ui-md font-medium text-text-primary">{roleLabel(r, locale)}</span>
												<span className="block text-ui-sm text-text-secondary">{t(`help.${r}`)}</span>
											</span>
										</label>
									))}
								</div>
							</fieldset>
						)}
					/>
					<p className="text-ui-sm text-text-secondary">{t("ownerNote")}</p>
					<DialogFooter>
						<Button type="button" variant="ghost" size="sm" disabled={create.isPending} onClick={() => onOpenChange(false)}>
							{t("cancel")}
						</Button>
						<Button type="submit" size="sm" pending={create.isPending}>
							{create.isPending ? t("mapping") : t("mapTo", { role: roleLabel(role, locale) })}
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);
}
