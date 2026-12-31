"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// "Edit <token>" (AGT-L2 design §4, state "Edit environments"; org settings design 2026-12-31, Δ1 and
// Δ3): the one thing about a token that can change after it is minted is the list of environments it
// deploys to without a person. A 680px modal, never a side sheet. It opens with what does not change:
// the prefix, who created it and when (a token acts as its creator), when it expires, what it can do
// ("To change this, create a new token.") and its projects — no write exists for those. The token
// itself does not change, so pipelines using it keep working.

import { zodResolver } from "@hookform/resolvers/zod";
import { useState } from "react";
import { useTranslations } from "next-intl";
import { Controller, useForm } from "react-hook-form";
import { z } from "zod";
import { updateServiceTokenAutoApprove } from "@/app/server/actions/agents/service-tokens";
import { FormRootError } from "@/components/forms/form-root-error";
import { RegionNotice, useRegionNotice } from "@/lib/actions/region-notice";
import { useActionMutation } from "@/lib/actions/use-action-mutation";
import type { ServiceTokenListItem } from "@/lib/queries/service-tokens";
import type { PermissionHolders } from "@/lib/rpc/procedures/agents";
import { useFormatLocale } from "@/components/i18n/primitive-words";
import { Button } from "@repo/ui/button";
import { formatDate } from "@repo/format";
import {
	Dialog,
	DialogBody,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@repo/ui/dialog";
import { CircleAlert } from "lucide-react";
import { AutoApprovePicker } from "./auto-approve-picker";
import { TokenNotice } from "./token-parts";
import { autoApprovableIds, SERVICE_TOKEN_READS, useTokenEnvironments } from "./token-reads";
import { useExpiresText } from "./token-columns";
import { scopeWords } from "./token-vocab";

/** The edit form's schema: the environment list alone. */
const editTokenFormSchema = z.object({ autoApprove: z.array(z.string()) });

/** The edit form's values. */
type EditTokenForm = z.infer<typeof editTokenFormSchema>;

/** The edit dialog's inputs. */
export interface EditTokenDialogProps {
	/** The token being edited; null while the dialog is closed. */
	token: ServiceTokenListItem | null;
	onOpenChange: (open: boolean) => void;
	/** The viewer holds `org:manage_agents`: the picker is editable and the dialog can save. */
	canManageAgents: boolean;
	/** Who holds `org:manage_agents`, when the viewer does not: the picker's notice names them. */
	manageAgentsHolders?: PermissionHolders | null;
}

/**
 * The "Edit <token>" dialog. It keeps showing the last token while it fades closed, and starts a
 * fresh form for each token opened (the body is keyed on the token's id), so one token's unsaved
 * choices never carry over to the next.
 */
export function EditTokenDialog({ token, onOpenChange, canManageAgents, manageAgentsHolders = null }: EditTokenDialogProps) {
	const [shown, setShown] = useState(token);
	if (token !== null && token !== shown) setShown(token);
	return (
		<EditTokenDialogBody
			key={shown?.id ?? "none"}
			token={shown}
			open={token !== null}
			onOpenChange={onOpenChange}
			canManageAgents={canManageAgents}
			manageAgentsHolders={manageAgentsHolders}
		/>
	);
}

/** The dialog itself, for one token. */
function EditTokenDialogBody({
	token,
	open,
	onOpenChange,
	canManageAgents,
	manageAgentsHolders,
}: {
	token: ServiceTokenListItem | null;
	open: boolean;
	onOpenChange: (open: boolean) => void;
	canManageAgents: boolean;
	manageAgentsHolders: PermissionHolders | null;
}) {
	const t = useTranslations("settings.tokens");
	const locale = useFormatLocale();
	const expires = useExpiresText();
	const [refusal, setRefusal] = useState<string | null>(null);
	// A failure that is not the person's (the server broke, the network dropped) stays in the dialog,
	// above its buttons, with Retry and the support reference — never only a toast behind the modal.
	const region = useRegionNotice();
	const form = useForm<EditTokenForm>({
		resolver: zodResolver(editTokenFormSchema),
		defaultValues: { autoApprove: token?.autoApproveEnvironmentIds ?? [] },
	});
	const { choices } = useTokenEnvironments(token?.projectIds ?? null, open);

	const save = useActionMutation(updateServiceTokenAutoApprove, {
		invalidates: SERVICE_TOKEN_READS,
		form: { instance: form, fields: [] },
		onRefusal: (error) => setRefusal(error.message),
		region,
		outcome: { on: "screen" },
		closes: (next) => onOpenChange(next),
	});

	const submit = form.handleSubmit((values) => {
		if (!token) return;
		setRefusal(null);
		region.clear();
		const offered = autoApprovableIds(choices);
		save.submit({ tokenId: token.id, environmentIds: values.autoApprove.filter((id) => offered.has(id)) });
	});

	/** Closes the dialog, unless a save is in flight. */
	const handleOpenChange = (next: boolean) => {
		if (!next && save.isPending) return;
		if (!next) {
			setRefusal(null);
			region.clear();
		}
		onOpenChange(next);
	};

	const canDeploy = token?.scopes.includes("apply") ?? false;
	const canSave = canManageAgents && canDeploy;
	const created = token ? formatDate(token.createdAt, "date", "UTC", locale) : "";
	const creator = token?.createdBy?.name ?? null;

	return (
		<Dialog open={open} onOpenChange={handleOpenChange}>
			<DialogContent size="lg">
				<DialogHeader>
					<DialogTitle className="text-ui-lg font-medium leading-snug">{token ? t("editSheet.title", { name: token.name }) : t("editSheet.titleFallback")}</DialogTitle>
					<DialogDescription className="text-ui-sm text-text-secondary">{t("editSheet.description")}</DialogDescription>
				</DialogHeader>
				<DialogBody>
					{token ? (
						<form id="edit-service-token" noValidate onSubmit={(e) => void submit(e)} className="grid gap-6">
							<dl
								data-slot="token-facts"
								className="grid gap-x-6 gap-y-1.5 rounded-sm border border-border bg-surface-sunken px-4 py-3 text-ui-sm sm:grid-cols-[120px_1fr]"
							>
								<dt className="text-text-tertiary">{t("editSheet.token")}</dt>
								<dd className="font-mono text-text-primary">{token.tokenPrefix}…</dd>
								<dt className="text-text-tertiary">{t("editSheet.created")}</dt>
								<dd className="text-text-primary">
									{creator ? t("editSheet.createdBy", { date: created, name: creator }) : created}
								</dd>
								<dt className="text-text-tertiary">{t("editSheet.expires")}</dt>
								<dd className="text-text-primary">{expires(token)}</dd>
								<dt className="text-text-tertiary">{t("editSheet.whatItCanDo")}</dt>
								<dd className="text-text-primary">
									{t("editSheet.canChangeHint", {
										scopes: scopeWords(token.scopes, (scope) => t(`scopes.${scope}.label`)),
									})}
								</dd>
								<dt className="text-text-tertiary">{t("editSheet.projects")}</dt>
								<dd className="text-text-primary">
									{token.projects === null ? t("allProjects") : token.projects.map((p) => p.name).join(", ") || "—"}
								</dd>
							</dl>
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
										keeps={token.autoApproveEnvironments}
										editing
									/>
								)}
							/>
						</form>
					) : null}
				</DialogBody>
				<DialogFooter className="flex-col gap-3 sm:flex-col group-data-[framed]/dialog:items-stretch">
					{refusal ? (
						<div role="alert">
							<TokenNotice icon={<CircleAlert />} title={t("editSheet.nothingChanged")}>
								{refusal}
							</TokenNotice>
						</div>
					) : null}
					<RegionNotice handle={region} />
					<FormRootError form={form} />
					<div className="flex justify-end gap-2">
						{canSave ? (
							<>
								<Button type="button" variant="outline" disabled={save.isPending} onClick={() => handleOpenChange(false)}>
									{t("editSheet.cancel")}
								</Button>
								<Button type="submit" form="edit-service-token" pending={save.isPending}>
									{save.isPending ? t("editSheet.saving") : t("editSheet.save")}
								</Button>
							</>
						) : (
							<Button type="button" variant="outline" onClick={() => handleOpenChange(false)}>
								{t("editSheet.done")}
							</Button>
						)}
					</div>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
