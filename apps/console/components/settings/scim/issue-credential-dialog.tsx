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
import { useId, useState } from "react";
import { Controller, useForm, useWatch } from "react-hook-form";
import { z } from "zod";
import { type IssuedScimCredential, issueScimCredential } from "@/app/server/actions/scim";
import { FormRootError } from "@/components/forms/form-root-error";
import { useActionMutation } from "@/lib/actions/use-action-mutation";
import { orpc } from "@/lib/rpc/client";
import { CREDENTIAL_DEFAULTS, credentialFormFields, DaysInput, FormField, ScopesField } from "./scim-form-parts";

/** The issue form. */
const issueFormSchema = z.object(credentialFormFields);

/** The issue form's values. */
type IssueForm = z.infer<typeof issueFormSchema>;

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
	const form = useForm<IssueForm>({ resolver: zodResolver(issueFormSchema), defaultValues: CREDENTIAL_DEFAULTS });
	const days = useWatch({ control: form.control, name: "expiresInDays" });

	const issue = useActionMutation(issueScimCredential, {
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
					<DialogTitle>Issue a new credential for {target?.label ?? "this connection"}</DialogTitle>
					<DialogDescription>
						The current one keeps working. Give {target?.label ?? "your identity provider"} the new one, then revoke the old
						one.
					</DialogDescription>
				</DialogHeader>
				{refusal ? (
					// A refusal replaces the form: nothing was issued, and the way on is to revoke one.
					<Alert variant="destructive">
						<CircleAlert aria-hidden />
						<AlertTitle>Nothing was issued</AlertTitle>
						<AlertDescription>{refusal}</AlertDescription>
					</Alert>
				) : (
					<form id="issue-scim-credential" noValidate onSubmit={(e) => void submit(e)} className="grid gap-5">
						<FormField
							label="Expires after"
							htmlFor={ids.days}
							hint="1 to 365 days. Owners get an email 30 and 7 days before it expires."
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
							Close
						</Button>
					) : (
						<>
							<Button type="button" size="sm" variant="ghost" disabled={issue.isPending} onClick={close}>
								Cancel
							</Button>
							<Button type="submit" form="issue-scim-credential" size="sm" pending={issue.isPending}>
								{issue.isPending ? "Issuing…" : "Issue credential"}
							</Button>
						</>
					)}
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
