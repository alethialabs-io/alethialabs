"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// "Renew the exception" (S4, MODALS.md): the Exception window's `renew` step, as the approved mockup
// draws it — a callout that says the check still fails on this design and when the current exception
// ends, why it is still acceptable, "Ends after" (24 hours / 3 days / 7 days, counted from the current
// end), the Owner, and one primary action that names the new end.
//
// What happens is said as it is: an exception is read at a deploy's gate, so the one already sealed
// into this deploy's receipt keeps its end. Renewing sets the exception the environment's NEXT deploy
// carries (lib/evidence/pending-exception.ts). The length is counted from the current end and bounded
// by the organization's maximum measured from now; the form previews that rule and the server decides
// it again. An exact end is offered only when the maximum leaves no preset after the current end.
//
// "Still fails on this design" is judged on the plan-time report of the apply in force — the design
// that runs and that the exception covers. When a newer plan passes the check, the callout says that
// too, with its date: the next deploy may be of that plan.

import { zodResolver } from "@hookform/resolvers/zod";
import { formatRecentDate } from "@repo/format";
import { Button } from "@repo/ui/button";
import { Input } from "@repo/ui/input";
import { SegmentedControl } from "@repo/ui/segmented-control";
import { Textarea } from "@repo/ui/textarea";
import { cn } from "@repo/ui/utils";
import { useTranslations } from "next-intl";
import { useId, useState } from "react";
import { Controller, useForm, useWatch } from "react-hook-form";
import { z } from "zod";
import { renewExceptionAction } from "@/app/server/actions/evidence-exceptions";
import { useFormatLocale } from "@/components/i18n/primitive-words";
import { useDisplayZone } from "@/components/time/relative-time";
import { useActionMutation } from "@/lib/actions/use-action-mutation";
import { EXCEPTION_REASON_MAX, renewalPresetsWithin, resolveExceptionEnd } from "@/lib/evidence/exception-policy";
import type { EvidenceWaiver } from "@/lib/queries/evidence";
import type { ExceptionContext } from "@/lib/rpc/procedures/evidence";
import { orpc } from "@/lib/rpc/client";
import {
	EvidenceDialog,
	EvidenceDialogBody,
	EvidenceDialogFooter,
	EvidenceDialogHeader,
	useCheckName,
} from "./evidence-dialog";
import { localInputValue } from "./exception-new";
import { Callout, FIELD_LABEL, OwnerField, sentenceCase } from "./exception-parts";

/** The form: a reason, and the length as a preset or an exact local end. */
function formSchema(reasonRequired: string, reasonTooLong: string, endRequired: string) {
	return z
		.object({
			reason: z.string().trim().min(1, reasonRequired).max(EXCEPTION_REASON_MAX, reasonTooLong),
			length: z.string(),
			customEnd: z.string(),
		})
		.refine((v) => v.length !== "custom" || v.customEnd !== "", { path: ["customEnd"], message: endRequired });
}

type FormValues = z.infer<ReturnType<typeof formSchema>>;

/** The `renew` step of the Exception window, for the exception `waiver` (one with an end, in force). */
export function ExceptionRenew({
	provider,
	scope,
	waiver,
	context,
	stillFails,
	finding,
	newerPassesAt,
	now,
	onBack,
	onClose,
	onRenewed,
}: {
	provider: string | null;
	scope: string;
	waiver: EvidenceWaiver & { expiry: string };
	context: ExceptionContext;
	/**
	 * Whether the design that runs still fails these checks — the apply in force's plan-time report:
	 * true when it fails one, false when it passes them all, null when there is no report to say.
	 */
	stillFails: boolean | null;
	/** What the check found on that design, when the report says; opens the callout's second line. */
	finding: string | null;
	/** When a newer plan that passes these checks ran; null when there is none. */
	newerPassesAt: string | null;
	now: number;
	onBack: () => void;
	onClose: () => void;
	onRenewed: () => void;
}) {
	const t = useTranslations("evidence.exceptionWindow.renewWindow");
	const tn = useTranslations("evidence.exceptionWindow.new");
	const tw = useTranslations("evidence.exceptionWindow");
	const locale = useFormatLocale();
	const zone = useDisplayZone();
	const day = (iso: string) => formatRecentDate(iso, "date", undefined, zone, locale);
	const checkName = useCheckName();
	const reasonId = useId();
	const reasonHelpId = useId();
	const endId = useId();
	const lengthLabelId = useId();
	const [refusal, setRefusal] = useState<string | null>(null);

	const { capHours, renewal } = context;
	const currentEnd = new Date(waiver.expiry);
	const presets = renewalPresetsWithin(capHours, currentEnd, new Date(now));
	const form = useForm<FormValues>({
		resolver: zodResolver(formSchema(t("reasonRequired"), t("reasonTooLong"), tn("endRequired"))),
		defaultValues: {
			// Pre-filled with the reason being renewed: usually it still holds, and editing beats retyping.
			reason: waiver.reason.slice(0, EXCEPTION_REASON_MAX),
			length: presets[0] !== undefined ? String(presets[0]) : "custom",
			customEnd: presets[0] !== undefined ? "" : localInputValue(Math.min(currentEnd.getTime() + 24 * 3_600_000, now + capHours * 3_600_000)),
		},
	});
	const renew = useActionMutation(renewExceptionAction, {
		invalidates: [orpc.evidence.page.key(), orpc.evidence.exceptionContext.key()],
		// The window returns to the exception, which now shows the pending renewal: that is the answer.
		outcome: { on: "screen" },
		onRefusal: (error) => setRefusal(error.message),
		onSuccess: () => onRenewed(),
	});
	const [length, customEnd, reason] = useWatch({ control: form.control, name: ["length", "customEnd", "reason"] });

	const preview =
		length === "custom"
			? customEnd
				? resolveExceptionEnd({ endsAt: new Date(customEnd).toISOString() }, { now: new Date(), from: currentEnd, capHours })
				: null
			: resolveExceptionEnd({ hours: Number(length) }, { now: new Date(), from: currentEnd, capHours });
	const when = (iso: string) => formatRecentDate(iso, "datetime", undefined, zone, locale);
	const endLabel = preview?.ok ? when(preview.endsAt.toISOString()) : null;
	const presetLabel = (h: number) =>
		h === 24 ? tn("preset.24") : h === 72 ? tn("preset.72") : h === 168 ? tn("preset.168") : tn("capHours", { count: h });
	const checks = [...new Set(waiver.controls.map((id) => checkName(id)))].join(", ");
	const capLabel = capHours % 24 === 0 ? tn("capDays", { count: capHours / 24 }) : tn("capHours", { count: capHours });
	const errors = form.formState.errors;

	return (
		<EvidenceDialog onClose={onClose}>
			<EvidenceDialogHeader provider={provider} title={t("title")} scope={scope} />
			<form
				className="flex min-h-0 flex-1 flex-col"
				noValidate
				onSubmit={form.handleSubmit((v) => {
					setRefusal(null);
					renew.mutate({
						jobId: waiver.jobId,
						reason: v.reason,
						...(v.length === "custom" ? { endsAt: new Date(v.customEnd).toISOString() } : { hours: Number(v.length) }),
					});
				})}
			>
				<EvidenceDialogBody>
					{stillFails === false ? (
						<Callout tier="active" title={t("passesTitle", { check: checks })}>
							{t("currentEnds", { when: when(waiver.expiry) })}
						</Callout>
					) : stillFails === null ? (
						<Callout tier="caution" title={t("unknownTitle", { check: checks })}>
							{t("currentEnds", { when: when(waiver.expiry) })}
						</Callout>
					) : (
						<Callout tier="caution" title={t("stillFailsTitle", { check: checks })}>
							{finding ? `${sentenceCase(finding, locale)}. ` : ""}
							{t("currentEnds", { when: when(waiver.expiry) })}
							{newerPassesAt ? ` ${t("newerPasses", { when: day(newerPassesAt) })}` : ""}
						</Callout>
					)}

					{/* Why it is still acceptable. */}
					<div className="space-y-1.5">
						<label htmlFor={reasonId} className={FIELD_LABEL}>
							{t("whyLabel")}
						</label>
						<Textarea
							id={reasonId}
							rows={3}
							maxLength={EXCEPTION_REASON_MAX}
							placeholder={t("whyPlaceholder")}
							aria-invalid={errors.reason ? true : undefined}
							aria-describedby={reasonHelpId}
							{...form.register("reason")}
						/>
						<p id={reasonHelpId} className={cn("text-ui-xs", errors.reason ? "text-destructive" : "text-text-tertiary")}>
							{errors.reason?.message ?? t("whyHelp", { count: reason.trim().length, max: EXCEPTION_REASON_MAX })}
						</p>
					</div>

					{/* Ends after: counted from the current end, within the maximum from now. */}
					<div className="space-y-1.5" role="group" aria-labelledby={lengthLabelId}>
						<p id={lengthLabelId} className={FIELD_LABEL}>
							{t("howLongLabel")}
						</p>
						<Controller
							control={form.control}
							name="length"
							render={({ field }) => (
								<SegmentedControl
									className="self-start"
									label={t("howLongLabel")}
									value={field.value}
									onChange={field.onChange}
									options={
										presets.length > 0
											? presets.map((h) => ({ value: String(h), label: presetLabel(h) }))
											: [{ value: "custom", label: tn("presetCustom") }]
									}
								/>
							)}
						/>
						{length === "custom" ? (
							<div className="space-y-1">
								<label htmlFor={endId} className="text-ui-sm text-text-secondary">
									{tn("endsAtLabel")}
								</label>
								<Input
									id={endId}
									type="datetime-local"
									className="max-w-60"
									min={localInputValue(currentEnd.getTime() + 3_600_000)}
									max={localInputValue(now + capHours * 3_600_000)}
									aria-invalid={errors.customEnd || (preview && !preview.ok) ? true : undefined}
									{...form.register("customEnd")}
								/>
							</div>
						) : null}
						<p className={cn("text-ui-xs", preview && !preview.ok ? "text-destructive" : "text-text-tertiary")}>
							{preview && !preview.ok
								? preview.reason === "over-cap"
									? t("lengthRefused.over-cap", { cap: capLabel })
									: preview.reason === "too-short"
										? t("lengthRefused.too-short")
										: t("lengthRefused.invalid")
								: endLabel
									? t("endsHelp", { when: endLabel })
									: presets.length === 0
										? t("noPresets", { cap: capLabel })
										: (errors.customEnd?.message ?? t("capLine", { cap: capLabel }))}
						</p>
					</div>

					<OwnerField />

					{renewal ? (
						<p className="text-ui-sm leading-relaxed text-text-secondary">{t("replaces", { when: when(renewal.expiry) })}</p>
					) : null}
					{refusal ? (
						<p role="alert" className="text-ui-md text-destructive">
							{refusal}
						</p>
					) : null}
				</EvidenceDialogBody>
				<EvidenceDialogFooter>
					<Button type="button" variant="ghost" onClick={onBack}>
						{tw("back")}
					</Button>
					<Button type="submit" pending={renew.isPending} disabled={preview !== null && !preview.ok}>
						{preview?.ok ? t("submitEnds", { when: day(preview.endsAt.toISOString()) }) : t("submit")}
					</Button>
				</EvidenceDialogFooter>
			</form>
		</EvidenceDialog>
	);
}
