"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// "Set up SCIM" (EDN-E7-UI, #8652; design board 3): a name, one way the identity provider signs in
// (#8652 Q1, radio cards, Q9), a lifetime of 1 to 365 days (a year by default), the scopes under
// Advanced (all four by default, Q8), and what changes when it is created — just-in-time
// provisioning stops — said before the button that does it.
//
// A DetailSheet, as Service tokens' create sheet. The secret exists once, in the action's answer,
// and is handed straight to the show-once dialog; nothing here keeps it. A refusal (the plan, the
// instance, a conflict) is said inside the sheet above its footer, where the person can act on it.

import { zodResolver } from "@hookform/resolvers/zod";
import { Alert, AlertDescription, AlertTitle } from "@repo/ui/alert";
import { Button } from "@repo/ui/button";
import { DetailSheet } from "@repo/ui/detail-sheet";
import { cn } from "@repo/ui/utils";
import { CircleAlert, Info } from "lucide-react";
import { createTranslator, useLocale, useTranslations } from "next-intl";
import { useId, useMemo, useState } from "react";
import { Controller, useForm, useWatch } from "react-hook-form";
import { z } from "zod";
import { createScimConnection, type IssuedScimCredential } from "@/app/server/actions/scim";
import { FormRootError } from "@/components/forms/form-root-error";
import type { Locale } from "@/i18n/locales";
import { ACCESS_MESSAGES } from "@/i18n/messages/access";
import { settingsControl, settingsControlSize } from "@/components/settings/settings-ui";
import { useActionMutation } from "@/lib/actions/use-action-mutation";
import { SCIM_AUTH_MODES, SCIM_CONNECTION_NAME_MAX } from "@/lib/db/schema/enterprise-identity";
import { orpc } from "@/lib/rpc/client";
import { CREDENTIAL_DEFAULTS, credentialFormFields, DaysInput, FormField, ModeCards, ScopesField } from "./scim-form-parts";

/** The setup form: what a person can submit, with the sentence each refusal reads as. */
function setupFormSchema(locale: Locale) {
	const t = createTranslator({ locale, messages: ACCESS_MESSAGES[locale], namespace: "access.scim.form" });
	return z.object({
		name: z
			.string()
			.trim()
			.min(1, t("nameRequired"))
			.max(SCIM_CONNECTION_NAME_MAX, t("nameMax", { max: String(SCIM_CONNECTION_NAME_MAX) })),
		authMode: z.enum(SCIM_AUTH_MODES),
		...credentialFormFields(locale),
	});
}

/** The setup form's values. */
type SetupForm = z.infer<ReturnType<typeof setupFormSchema>>;

/** A fresh form: no name, a bearer token, a year, all four scopes. */
const BLANK: SetupForm = { name: "", authMode: "bearer", ...CREDENTIAL_DEFAULTS };

/** The props of {@link CreateScimSheet}. */
export interface CreateScimSheetProps {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	/** The organization's display name, as the JIT sentence names it. */
	orgName: string;
	/** The verified SSO domains SCIM may add addresses on (Q16); empty when there is none yet. */
	verifiedDomains: readonly string[];
	/** Called once, after it is created, with the credential and its secret. */
	onCreated: (issued: IssuedScimCredential) => void;
}

/** The "Set up SCIM" sheet. */
export function CreateScimSheet({ open, onOpenChange, orgName, verifiedDomains, onCreated }: CreateScimSheetProps) {
	const ids = {
		name: useId(),
		nameHint: useId(),
		nameError: useId(),
		days: useId(),
		daysHint: useId(),
		daysError: useId(),
	};
	const [refusal, setRefusal] = useState<string | null>(null);
	const t = useTranslations("access.scim.create");
	const locale = useLocale();
	const schema = useMemo(() => setupFormSchema(locale), [locale]);
	const form = useForm<SetupForm>({ resolver: zodResolver(schema), defaultValues: BLANK });
	const [typedName, days] = useWatch({ control: form.control, name: ["name", "expiresInDays"] });
	const provider = typedName.trim() || t("yourIdp");

	const create = useActionMutation(createScimConnection, {
		outcome: { on: "screen" },
		invalidates: [orpc.scim.key()],
		form: { instance: form, fields: ["name", "authMode", "expiresInDays", "scopes"] },
		onRefusal: (error) => setRefusal(error.message),
		onEntitlement: (_feature, message) => setRefusal(message),
		closes: (next) => {
			form.reset(BLANK);
			onOpenChange(next);
		},
		onSuccess: (issued) => onCreated(issued),
	});

	const submit = form.handleSubmit((values) => {
		setRefusal(null);
		create.submit(values);
	});

	/** Closes the sheet, unless a create is in flight; a closed sheet forgets what was typed. */
	const handleOpenChange = (next: boolean) => {
		if (!next && create.isPending) return;
		if (!next) {
			setRefusal(null);
			form.reset(BLANK);
		}
		onOpenChange(next);
	};

	const errors = form.formState.errors;
	const nameError = errors.name?.message;
	const daysError = errors.expiresInDays?.message;

	return (
		<DetailSheet
			open={open}
			onOpenChange={handleOpenChange}
			className="w-full sm:max-w-[600px]"
			title={t("title")}
			description={t("description")}
			footer={
				<div className="flex w-full flex-col gap-3">
					{refusal ? (
						<Alert variant="destructive">
							<CircleAlert aria-hidden />
							<AlertTitle>{t("notCreated")}</AlertTitle>
							<AlertDescription>{refusal}</AlertDescription>
						</Alert>
					) : null}
					<FormRootError form={form} />
					<div className="flex justify-end gap-2">
						<Button type="button" variant="ghost" size="sm" disabled={create.isPending} onClick={() => handleOpenChange(false)}>
							{t("cancel")}
						</Button>
						<Button type="submit" form="create-scim-connection" size="sm" pending={create.isPending}>
							{create.isPending ? t("creating") : t("create")}
						</Button>
					</div>
				</div>
			}
		>
			<form id="create-scim-connection" noValidate onSubmit={(e) => void submit(e)} className="grid gap-6">
				<FormField
					label={t("name")}
					htmlFor={ids.name}
					hint={t("nameHint")}
					hintId={ids.nameHint}
					error={nameError}
					errorId={ids.nameError}
				>
					<input
						id={ids.name}
						aria-label={t("name")}
						className={cn(settingsControl, settingsControlSize)}
						placeholder={t("namePlaceholder")}
						autoComplete="off"
						aria-invalid={nameError ? true : undefined}
						aria-describedby={nameError ? `${ids.nameHint} ${ids.nameError}` : ids.nameHint}
						disabled={create.isPending}
						{...form.register("name")}
					/>
				</FormField>

				<Controller
					control={form.control}
					name="authMode"
					render={({ field }) => <ModeCards value={field.value} onChange={field.onChange} disabled={create.isPending} />}
				/>

				<FormField
					label={t("secretExpires")}
					htmlFor={ids.days}
					hint={t("daysHint")}
					hintId={ids.daysHint}
					error={daysError}
					errorId={ids.daysError}
				>
					<DaysInput
						id={ids.days}
						days={days}
						invalid={daysError !== undefined}
						describedBy={daysError ? `${ids.daysHint} ${ids.daysError}` : ids.daysHint}
						disabled={create.isPending}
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
							error={errors.scopes?.message}
							disabled={create.isPending}
						/>
					)}
				/>

				<Alert role="note" data-slot="scim-jit-note">
					<Info aria-hidden />
					<AlertTitle>{t("whatChanges")}</AlertTitle>
					<AlertDescription>
						<p>{t("jit", { org: orgName, provider })}</p>
						<p>{verifiedDomainLine(provider, verifiedDomains, locale)}</p>
					</AlertDescription>
				</Alert>
			</form>
		</DetailSheet>
	);
}

/** Which addresses the identity provider can add (Q16): those on a verified SSO domain. */
export function verifiedDomainLine(provider: string, verifiedDomains: readonly string[], locale: Locale = "en"): string {
	const t = createTranslator({ locale, messages: ACCESS_MESSAGES[locale], namespace: "access.scim.create" });
	if (verifiedDomains.length === 0) return t("noDomain", { provider });
	return t("domains", { provider, domains: verifiedDomains.join(", ") });
}
