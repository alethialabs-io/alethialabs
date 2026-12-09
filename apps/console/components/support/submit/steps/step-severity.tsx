"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { useTranslations } from "next-intl";
import { Controller, useFormContext } from "react-hook-form";
import { ChoiceCards } from "@/components/support/submit/choice-cards";
import type { SubmitCaseWizardValues } from "@/components/support/submit/submit-case.wizard";
import { FieldMessage } from "@/components/support/field-message";
import { supportCaseSeverity } from "@/lib/db/schema/enums";

/** Step 3 — pick severity, with per-option expected-response guidance. */
export function StepSeverity() {
	const {
		control,
		formState: { errors },
	} = useFormContext<SubmitCaseWizardValues>();
	const t = useTranslations("support");
	// The cards, most urgent last, with each option's expected-response guidance.
	const options = supportCaseSeverity.enumValues.map((value) => ({
		value,
		label: t(`labels.severity.${value}`),
		description: t(`labels.severityGuidance.${value}`),
	}));

	return (
		<div className="space-y-4">
			<Controller
				control={control}
				name="severity"
				render={({ field }) => (
					<ChoiceCards
						label={t("submit.severity.label")}
						name="support-severity"
						options={options}
						value={supportCaseSeverity.enumValues.find((value) => value === field.value)}
						onChange={field.onChange}
						inputRef={field.ref}
						invalid={errors.severity !== undefined}
						describedBy="support-severity-message"
						className="grid gap-2"
					/>
				)}
			/>
			<FieldMessage
				id="support-severity-message"
				message={errors.severity ? t("submit.severity.required") : undefined}
			/>
		</div>
	);
}
