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
import { Controller, useForm, useWatch } from "react-hook-form";
import { toast } from "sonner";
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

/** The form: one group (by its picker value) and one mapped role. */
const roleMappingForm = z.object({
	group: z.string().min(1, "Pick a group"),
	role: z.enum(IDP_MAPPED_MEMBER_ROLES),
});

/** The form's values. */
type RoleMappingInput = z.input<typeof roleMappingForm>;

/** What each mapped role lets a person do, as the members page describes it. */
const ROLE_HELP: Record<(typeof IDP_MAPPED_MEMBER_ROLES)[number], string> = {
	admin: "Manages members, teams, SSO and billing.",
	member: "Works in projects their teams can reach.",
};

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
	const form = useForm<RoleMappingInput>({
		resolver: zodResolver(roleMappingForm),
		defaultValues: { group: "", role: "admin" },
	});
	const role = useWatch({ control: form.control, name: "role" });
	const create = useActionMutation(
		(input: RoleMappingInput & { source: MappingSource }) => createRoleMapping({ source: input.source, role: input.role }),
		{
			invalidates: [orpc.ssoGroupMapping.key(), orpc.members.key()],
			onRefusal: (error) => form.setError(ROOT_SERVER_ERROR, { message: error.message }),
			closes: () => {
				form.reset({ group: "", role: "admin" });
				onOpenChange(false);
			},
			onSuccess: (result, input) => {
				const name = groups.find((g) => g.value === input.group)?.name ?? "The group";
				toast.success(`${name} now maps to ${roleLabel(input.role)}`, { description: reconcileSummary(result.reconciled) });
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
								form.setError("group", { message: "Pick a group" });
								return;
							}
							create.submit({ ...v, source });
						})(e)
					}
					className="grid gap-4"
				>
					<DialogHeader>
						<DialogTitle>Map a group to a role</DialogTitle>
						<DialogDescription>Everyone in the group holds this role in {orgName}, as long as they stay in it.</DialogDescription>
					</DialogHeader>
					<FormRootError form={form} />
					<Controller
						control={form.control}
						name="group"
						render={({ field, fieldState }) => (
							<GroupPicker
								label="Group"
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
								<legend className="mb-1.5 text-ui-xs text-text-tertiary">Role</legend>
								<div role="radiogroup" aria-label="Role" className="grid gap-2 sm:grid-cols-2">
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
												<span className="block text-ui-md font-medium text-text-primary">{roleLabel(r)}</span>
												<span className="block text-ui-sm text-text-secondary">{ROLE_HELP[r]}</span>
											</span>
										</label>
									))}
								</div>
							</fieldset>
						)}
					/>
					<p className="text-ui-sm text-text-secondary">
						Owner is not offered: your identity provider never makes or unmakes an owner, and never changes an
						owner&apos;s role. If a person is in groups mapped to both roles, Admin wins. When they leave every mapped
						group, the role they had before comes back. A role changed by hand is set back at the next sign-in or daily
						sync.
					</p>
					<DialogFooter>
						<Button type="button" variant="ghost" size="sm" disabled={create.isPending} onClick={() => onOpenChange(false)}>
							Cancel
						</Button>
						<Button type="submit" size="sm" pending={create.isPending}>
							{create.isPending ? "Mapping…" : `Map to ${roleLabel(role)}`}
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);
}
