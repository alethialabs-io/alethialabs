"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// "Renew this exception" (S4, MODALS.md): the Exception window's `renew` step. Three questions — why
// it is still acceptable, how much longer, and what happens — and one primary action that names the
// new end.
//
// What happens is said as it is: an exception is read at a deploy's gate, so the one already sealed
// into this deploy's receipt keeps its end. Renewing sets the exception the environment's NEXT deploy
// carries (lib/evidence/pending-exception.ts). The length is counted from the current end and bounded
// by the organization's maximum measured from now; the form previews that rule and the server decides
// it again.

import { zodResolver } from "@hookform/resolvers/zod";
import { formatRecentDate } from "@repo/format";
import { Button } from "@repo/ui/button";
import { Input } from "@repo/ui/input";
import { SegmentedControl } from "@repo/ui/segmented-control";
import { Textarea } from "@repo/ui/textarea";
import { cn } from "@repo/ui/utils";
import { RefreshCcw } from "lucide-react";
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
	Fact,
	FactGroup,
	GROUP_LABEL,
	VerdictBand,
	useCheckName,
} from "./evidence-dialog";
import { localInputValue } from "./exception-new";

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
	 * What the environment's latest check said about these checks: true when it still fails one, false
	 * when it passes them all, null when there is no check to say (nothing is claimed then).
	 */
	stillFails: boolean | null;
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
	const capLabel = capHours % 24 === 0 ? tn("capDays", { count: capHours / 24 }) : tn("capHours", { count: capHours });
	const errors = form.formState.errors;

	return (
		<EvidenceDialog onClose={onClose}>
			<EvidenceDialogHeader provider={provider} title={t("title")} scope={scope} back={{ label: tw("back"), onBack }} />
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
					<VerdictBand
						seal="holds"
						icon={<RefreshCcw />}
						title={t("lead")}
						detail={t("detail", { when: when(waiver.expiry) })}
					/>
					{stillFails !== null ? (
						<p className="rounded-md border border-border px-4 py-2.5 text-ui-md text-text-secondary">
							{stillFails ? t("stillFails") : t("nowPasses")}
						</p>
					) : null}
					<FactGroup>
						<Fact term={tn("whatLabel")}>
							{waiver.controls.map((id) => (
								<span key={id} className="block">
									{checkName(id)} <span className="font-mono text-ui-sm text-text-tertiary">{id}</span>
								</span>
							))}
						</Fact>
					</FactGroup>

					{/* 1 — Why it is still acceptable. */}
					<div className="space-y-1.5">
						<div className="flex items-baseline justify-between gap-3">
							<label htmlFor={reasonId} className={GROUP_LABEL}>
								{t("whyLabel")}
							</label>
							<span className="text-ui-sm tabular-nums text-text-tertiary" aria-hidden>
								{reason.trim().length}/{EXCEPTION_REASON_MAX}
							</span>
						</div>
						<Textarea
							id={reasonId}
							rows={3}
							maxLength={EXCEPTION_REASON_MAX}
							placeholder={t("whyPlaceholder")}
							aria-invalid={errors.reason ? true : undefined}
							aria-describedby={reasonHelpId}
							{...form.register("reason")}
						/>
						<p id={reasonHelpId} className={cn("text-ui-sm", errors.reason ? "text-destructive" : "text-text-secondary")}>
							{errors.reason?.message ?? t("whyHelp")}
						</p>
					</div>

					{/* 2 — How much longer: counted from the current end, within the maximum from now. */}
					<div className="space-y-2" role="group" aria-labelledby={lengthLabelId}>
						<p id={lengthLabelId} className={GROUP_LABEL}>
							{t("howLongLabel")}
						</p>
						<Controller
							control={form.control}
							name="length"
							render={({ field }) => (
								<SegmentedControl
									label={t("howLongLabel")}
									value={field.value}
									onChange={(v) => {
										field.onChange(v);
										if (v === "custom" && !form.getValues("customEnd")) {
											form.setValue(
												"customEnd",
												localInputValue(Math.min(currentEnd.getTime() + 24 * 3_600_000, now + capHours * 3_600_000)),
											);
										}
									}}
									options={[
										...presets.map((h) => ({ value: String(h), label: presetLabel(h) })),
										{ value: "custom", label: tn("presetCustom") },
									]}
								/>
							)}
						/>
						<p className="text-ui-sm text-text-secondary">{t("fromLine", { when: when(waiver.expiry) })}</p>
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
						<p className={cn("text-ui-sm", preview && !preview.ok ? "text-destructive" : "text-text-secondary")}>
							{preview && !preview.ok
								? preview.reason === "over-cap"
									? t("lengthRefused.over-cap", { cap: capLabel })
									: preview.reason === "too-short"
										? t("lengthRefused.too-short")
										: t("lengthRefused.invalid")
								: endLabel
									? t("endsLine", { when: endLabel, cap: capLabel })
									: presets.length === 0
										? t("noPresets", { cap: capLabel })
										: (errors.customEnd?.message ?? t("capLine", { cap: capLabel }))}
						</p>
					</div>

					{renewal ? (
						<p className="rounded-md border border-border px-4 py-2.5 text-ui-md text-text-secondary">
							{t("replaces", { when: when(renewal.expiry) })}
						</p>
					) : null}
					{refusal ? (
						<p role="alert" className="text-ui-md text-destructive">
							{refusal}
						</p>
					) : null}
				</EvidenceDialogBody>
				<EvidenceDialogFooter aside={t("recordedAsYou")}>
					<Button type="button" variant="outline" onClick={onBack}>
						{tw("back")}
					</Button>
					<Button type="submit" pending={renew.isPending} disabled={preview !== null && !preview.ok}>
						{endLabel ? t("submitEnds", { when: endLabel }) : t("submit")}
					</Button>
				</EvidenceDialogFooter>
			</form>
		</EvidenceDialog>
	);
}
