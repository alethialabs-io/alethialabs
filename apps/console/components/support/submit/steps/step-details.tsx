"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { useTranslations } from "next-intl";
import { useFormContext } from "react-hook-form";
import { AttachmentPicker } from "@/components/support/attachment-picker";
import type { SubmitCaseWizardValues } from "@/components/support/submit/submit-case.wizard";
import { FieldMessage } from "@/components/support/field-message";
import { useFieldErrorText } from "@/components/support/use-field-error-text";
import { Input } from "@repo/ui/input";
import { Label } from "@repo/ui/label";
import { Textarea } from "@repo/ui/textarea";

interface StepDetailsProps {
	/** Selected attachment files (owned by the parent form). */
	files: File[];
	/** Replaces the attachment list. */
	onFilesChange: (files: File[]) => void;
	/** Reports a rejected file so the parent can toast. */
	onFileReject: (reason: string) => void;
}

/** Step 4 — subject, description, and optional attachments. */
export function StepDetails({ files, onFilesChange, onFileReject }: StepDetailsProps) {
	const {
		register,
		formState: { errors },
	} = useFormContext<SubmitCaseWizardValues>();
	const t = useTranslations("support");
	const fieldError = useFieldErrorText();

	return (
		<div className="space-y-5">
			<div className="space-y-2">
				<Label htmlFor="support-subject">{t("submit.details.subject")}</Label>
				<Input
					id="support-subject"
					placeholder={t("submit.details.subjectPlaceholder")}
					aria-invalid={errors.subject ? true : undefined}
					aria-describedby="support-subject-message"
					{...register("subject")}
				/>
				<FieldMessage id="support-subject-message" message={fieldError(errors.subject?.message)} />
			</div>

			<div className="space-y-2">
				<Label htmlFor="support-description">{t("submit.details.description")}</Label>
				<Textarea
					id="support-description"
					rows={7}
					placeholder={t("submit.details.descriptionPlaceholder")}
					aria-invalid={errors.description ? true : undefined}
					aria-describedby="support-description-message"
					{...register("description")}
				/>
				<FieldMessage
					id="support-description-message"
					message={fieldError(errors.description?.message)}
				/>
			</div>

			<div className="space-y-2">
				<Label>{t("submit.details.attachments")}</Label>
				<AttachmentPicker
					files={files}
					onChange={onFilesChange}
					onReject={onFileReject}
				/>
				{/* A file cannot be kept across a reload — the draft holds only what can be written
				    down — so the person is told before it matters. */}
				<p data-slot="attachments-not-kept" className="text-xs text-muted-foreground">
					{t("attachments.notKept")}
				</p>
			</div>
		</div>
	);
}
