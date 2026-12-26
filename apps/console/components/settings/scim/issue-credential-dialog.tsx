"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// "Issue a new credential for Okta" (EDN-E7-UI, #8652; design board 7): rotation's first step. The
// current credential keeps working; the identity provider is given the new one, then the old one is
// revoked. The button that opens this is disabled while two are live (MAX_LIVE_CREDENTIALS), so the
// plugin's 409 here is the race with another admin only, said in the action's own words (shared with
// the CLI) inside the dialog. The secret goes straight to the show-once dialog.

import { zodResolver } from "@hookform/resolvers/zod";
import { Alert, AlertDescription, AlertTitle } from "@repo/ui/alert";
import { Button } from "@repo/ui/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@repo/ui/dialog";
import { CircleAlert } from "lucide-react";
import { useLocale, useTranslations } from "next-intl";
import { useId, useMemo, useState } from "react";
import { Controller, useForm, useWatch } from "react-hook-form";
import { z } from "zod";
import { type IssuedScimCredential, issueScimCredential } from "@/app/server/actions/scim";
import { FormRootError } from "@/components/forms/form-root-error";
import type { Locale } from "@/i18n/locales";
import { useActionMutation } from "@/lib/actions/use-action-mutation";
import { orpc } from "@/lib/rpc/client";
import { CREDENTIAL_DEFAULTS, credentialFormFields, DaysInput, FormField, ScopesField } from "./scim-form-parts";

/** The issue form. */
const issueFormSchema = (locale: Locale) => z.object(credentialFormFields(locale));

/** The issue form's values. */
type IssueForm = z.infer<ReturnType<typeof issueFormSchema>>;

/** The connection a credential is issued for. */
export interface IssueTarget {
	connectionId: string;
	/** How the dialog names it. */
	label: string;
}

/** The props of {@link IssueCredentialDialog}. */
export interface IssueCredentialDialogProps {
	/** The connection; null while the dialog is closed. */
	target: IssueTarget | null;
	onClose: () => void;
	/** Called once, with the new credential and its secret. */
	onIssued: (issued: IssuedScimCredential) => void;
}

/** The issue dialog. */
export function IssueCredentialDialog({ target, onClose, onIssued }: IssueCredentialDialogProps) {
	const ids = { days: useId(), daysHint: useId(), daysError: useId() };
	const [refusal, setRefusal] = useState<string | null>(null);
	const t = useTranslations("access.scim.issue");
	const locale = useLocale();
	const schema = useMemo(() => issueFormSchema(locale), [locale]);
	const form = useForm<IssueForm>({ resolver: zodResolver(schema), defaultValues: CREDENTIAL_DEFAULTS });
	const days = useWatch({ control: form.control, name: "expiresInDays" });

	const issue = useActionMutation(issueScimCredential, {
		outcome: { on: "screen" },
		invalidates: [orpc.scim.key()],
		form: { instance: form, fields: ["expiresInDays", "scopes"] },
		onRefusal: (error) => setRefusal(error.message),
		onEntitlement: (_feature, message) => setRefusal(message),
		closes: () => {
			form.reset(CREDENTIAL_DEFAULTS);
			onClose();
		},
		onSuccess: (issued) => onIssued(issued),
	});

	const close = () => {
		if (issue.isPending) return;
		setRefusal(null);
		form.reset(CREDENTIAL_DEFAULTS);
		onClose();
	};

	const submit = form.handleSubmit((values) => {
		if (!target) return;
		setRefusal(null);
		issue.submit({ connectionId: target.connectionId, ...values });
	});

	const daysError = form.formState.errors.expiresInDays?.message;

	return (
		<Dialog open={target !== null} onOpenChange={(next) => (next ? undefined : close())}>
			<DialogContent className="sm:max-w-lg">
				<DialogHeader>
					<DialogTitle>{t("title", { name: target?.label ?? t("thisConnection") })}</DialogTitle>
					<DialogDescription>{t("description", { name: target?.label ?? t("yourIdp") })}</DialogDescription>
				</DialogHeader>
				{refusal ? (
					// A refusal replaces the form: nothing was issued, and the way on is to revoke one.
					<Alert variant="destructive">
						<CircleAlert aria-hidden />
						<AlertTitle>{t("nothingIssued")}</AlertTitle>
						<AlertDescription>{refusal}</AlertDescription>
					</Alert>
				) : (
					<form id="issue-scim-credential" noValidate onSubmit={(e) => void submit(e)} className="grid gap-5">
						<FormField
							label={t("expiresAfter")}
							htmlFor={ids.days}
							hint={t("hint")}
							hintId={ids.daysHint}
							error={daysError}
							errorId={ids.daysError}
						>
							<DaysInput
								id={ids.days}
								days={days}
								invalid={daysError !== undefined}
								describedBy={daysError ? `${ids.daysHint} ${ids.daysError}` : ids.daysHint}
								disabled={issue.isPending}
								inputProps={form.register("expiresInDays", { valueAsNumber: true })}
							/>
						</FormField>
						<Controller
							control={form.control}
							name="scopes"
							render={({ field }) => (
								<ScopesField
									value={field.value}
									onChange={field.onChange}
									error={form.formState.errors.scopes?.message}
									disabled={issue.isPending}
								/>
							)}
						/>
						<FormRootError form={form} />
					</form>
				)}
				<DialogFooter>
					{refusal ? (
						<Button type="button" size="sm" variant="outline" onClick={close}>
							{t("close")}
						</Button>
					) : (
						<>
							<Button type="button" size="sm" variant="ghost" disabled={issue.isPending} onClick={close}>
								{t("cancel")}
							</Button>
							<Button type="submit" form="issue-scim-credential" size="sm" pending={issue.isPending}>
								{issue.isPending ? t("issuing") : t("issue")}
							</Button>
						</>
					)}
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
