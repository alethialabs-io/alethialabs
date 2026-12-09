"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { useTranslations } from "next-intl";
import { Controller, useFormContext, useWatch } from "react-hook-form";
import type { SubmitCaseWizardValues } from "@/components/support/submit/submit-case.wizard";
import { FieldMessage } from "@/components/support/field-message";
import { Input } from "@repo/ui/input";
import { Label } from "@repo/ui/label";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@repo/ui/select";

interface StepContactProps {
	/** Attachment count, surfaced in the review summary. */
	attachmentCount: number;
}

/** A single label / value row in the review summary. */
function SummaryRow({ label, value }: { label: string; value: string }) {
	return (
		<div className="flex items-baseline justify-between gap-4 py-1.5">
			<span className="text-sm text-muted-foreground">{label}</span>
			<span className="min-w-0 truncate text-sm font-medium">{value}</span>
		</div>
	);
}

/** Step 5 — where to notify the customer, plus a review summary before submit. */
export function StepContact({ attachmentCount }: StepContactProps) {
	const {
		control,
		register,
		formState: { errors },
	} = useFormContext<SubmitCaseWizardValues>();
	const values = useWatch<SubmitCaseWizardValues>({ control });
	const t = useTranslations("support");

	return (
		<div className="space-y-5">
			<div className="space-y-2">
				<Label htmlFor="support-notify-email">{t("submit.contact.email")}</Label>
				<Input
					id="support-notify-email"
					type="email"
					placeholder={t("submit.contact.emailPlaceholder")}
					className="max-w-md"
					aria-invalid={errors.contact?.notifyEmail ? true : undefined}
					aria-describedby="support-notify-email-message"
					{...register("contact.notifyEmail")}
				/>
				<FieldMessage
					id="support-notify-email-message"
					message={errors.contact?.notifyEmail ? t("fieldErrors.email") : undefined}
				/>
			</div>

			<div className="space-y-2">
				<Label htmlFor="support-channel">{t("submit.contact.channel")}</Label>
				<Controller
					control={control}
					name="contact.channel"
					render={({ field }) => (
						<Select value={field.value} onValueChange={field.onChange}>
							<SelectTrigger id="support-channel" ref={field.ref} className="w-full max-w-md">
								<SelectValue />
							</SelectTrigger>
							<SelectContent>
								<SelectItem value="email">{t("submit.contact.channelEmail")}</SelectItem>
								<SelectItem value="in_app">{t("submit.contact.channelInApp")}</SelectItem>
							</SelectContent>
						</Select>
					)}
				/>
			</div>

			<div className="space-y-2 pt-1">
				<Label>{t("submit.contact.review")}</Label>
				<div className="divide-y rounded-lg border px-4">
					<SummaryRow
						label={t("submit.contact.type")}
						value={values.type ? t(`labels.type.${values.type}`) : "—"}
					/>
					<SummaryRow
						label={t("submit.contact.area")}
						value={values.category ? t(`labels.category.${values.category}`) : "—"}
					/>
					<SummaryRow
						label={t("submit.contact.severity")}
						value={values.severity ? t(`labels.severity.${values.severity}`) : "—"}
					/>
					<SummaryRow label={t("submit.contact.subject")} value={values.subject || "—"} />
					<SummaryRow label={t("submit.contact.attachments")} value={String(attachmentCount)} />
				</div>
			</div>
		</div>
	);
}
