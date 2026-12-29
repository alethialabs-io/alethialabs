"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// "Deploy with an exception" (S2, MODALS.md): the Exception window's `new` step, from an attempt that
// stopped on failed checks, as the approved mockup draws it — one callout naming what failed and
// where, why it is acceptable, "Ends after", the Owner, and what happens as a numbered list; one
// primary action. Every check that failed is excepted: the deploy re-runs the same plan, and a check
// left out would stop it again.
//
// The length is a preset (24 hours, 3 days, 7 days; only the ones within the organization's maximum);
// an exact end is offered only when the maximum leaves no preset. The form previews the server's rule
// (`resolveExceptionEnd`) so the help can say when it ends; the server decides again, so a stale tab
// or a crafted request cannot outrun the cap. What happens is said as it is: a console deploy waits
// for no approval, so none is promised.

import { zodResolver } from "@hookform/resolvers/zod";
import { formatRecentDate } from "@repo/format";
import { Button } from "@repo/ui/button";
import { Input } from "@repo/ui/input";
import { SegmentedControl } from "@repo/ui/segmented-control";
import { Textarea } from "@repo/ui/textarea";
import { cn } from "@repo/ui/utils";
import { useParams } from "next/navigation";
import { useTranslations } from "next-intl";
import { type ReactNode, useId, useState } from "react";
import { Controller, useForm, useWatch } from "react-hook-form";
import { z } from "zod";
import { deployWithExceptionAction } from "@/app/server/actions/evidence-exceptions";
import { useFormatLocale } from "@/components/i18n/primitive-words";
import { useDisplayZone } from "@/components/time/relative-time";
import { useActionMutation } from "@/lib/actions/use-action-mutation";
import {
	EXCEPTION_REASON_MAX,
	presetsWithin,
	resolveExceptionEnd,
} from "@/lib/evidence/exception-policy";
import type { EvidenceListRow } from "@/lib/queries/evidence-posture";
import { jobDetailHref } from "@/lib/routing";
import { orpc } from "@/lib/rpc/client";
import {
	EvidenceDialog,
	EvidenceDialogBody,
	EvidenceDialogFooter,
	EvidenceDialogHeader,
	useCheckName,
} from "./evidence-dialog";
import { digestShort } from "../chain/env-chain";
import { Callout, FIELD_LABEL, OwnerField, sentenceCase } from "./exception-parts";
import { isStopVerdict } from "../evidence-derive";
import { WindowEmpty } from "./window-states";

/** A `datetime-local` value (local wall time, minutes) for `ms`. */
export function localInputValue(ms: number): string {
	const d = new Date(ms);
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** The form's values: the checks, the reason, and the length as a preset or an exact local end. */
function formSchema(reasonRequired: string, reasonTooLong: string, endRequired: string) {
	return z
		.object({
			controls: z.array(z.string()).min(1),
			reason: z.string().trim().min(1, reasonRequired).max(EXCEPTION_REASON_MAX, reasonTooLong),
			length: z.string(),
			customEnd: z.string(),
		})
		.refine((v) => v.length !== "custom" || v.customEnd !== "", { path: ["customEnd"], message: endRequired });
}

type FormValues = z.infer<ReturnType<typeof formSchema>>;

/** The `new` step of the Exception window. */
export function ExceptionNew({
	row,
	scope,
	capHours,
	now,
	onClose,
	onQueued,
}: {
	row: EvidenceListRow;
	scope: string;
	capHours: number;
	now: number;
	onClose: () => void;
	/** The deploy was queued: the page shows it on the chain. */
	onQueued: () => void;
}) {
	const t = useTranslations("evidence.exceptionWindow.new");
	const locale = useFormatLocale();
	const zone = useDisplayZone();
	const checkName = useCheckName();
	const reasonId = useId();
	const reasonHelpId = useId();
	const endId = useId();
	const lengthLabelId = useId();
	const [refusal, setRefusal] = useState<string | null>(null);

	const attempt = row.verify && isStopVerdict(row.verify) ? row.verify : null;
	const failing = attempt ? attempt.report.controls.filter((c) => c.status === "fail") : [];
	const presets = presetsWithin(capHours);
	const form = useForm<FormValues>({
		resolver: zodResolver(formSchema(t("reasonRequired"), t("reasonTooLong"), t("endRequired"))),
		defaultValues: {
			controls: failing.map((c) => c.id),
			reason: "",
			length: presets[0] !== undefined ? String(presets[0]) : "custom",
			customEnd: "",
		},
	});
	const { org } = useParams<{ org: string }>();
	const queue = useActionMutation(deployWithExceptionAction, {
		invalidates: [orpc.evidence.page.key()],
		// The deploy runs as a job elsewhere: say it was queued, and offer its page.
		outcome: {
			on: "elsewhere",
			say: () => t("queuedToast"),
			view: (data) => ({ href: jobDetailHref(org, data.jobId) }),
		},
		onRefusal: (error) => setRefusal(error.message),
		onSuccess: () => onQueued(),
	});
	const [length, customEnd, reason] = useWatch({ control: form.control, name: ["length", "customEnd", "reason"] });

	if (!attempt || failing.length === 0) {
		return (
			<EvidenceDialog onClose={onClose}>
				<EvidenceDialogHeader provider={row.provider} title={t("title")} scope={scope} />
				<EvidenceDialogBody>
					<WindowEmpty title={t("nothingTitle")} description={t("nothingDescription")} />
				</EvidenceDialogBody>
			</EvidenceDialog>
		);
	}

	// The preview of the server's decision, so the button can name the end.
	const nowDate = new Date(now);
	const preview =
		length === "custom"
			? customEnd
				? resolveExceptionEnd({ endsAt: new Date(customEnd).toISOString() }, { now: new Date(), capHours })
				: null
			: resolveExceptionEnd({ hours: Number(length) }, { now: new Date(), capHours });
	const endLabel = preview?.ok ? formatRecentDate(preview.endsAt.toISOString(), "datetime", undefined, zone, locale) : null;
	const presetLabel = (h: number) =>
		h === 24 ? t("preset.24") : h === 72 ? t("preset.72") : h === 168 ? t("preset.168") : t("capHours", { count: h });
	const capLabel = capHours % 24 === 0 ? t("capDays", { count: capHours / 24 }) : t("capHours", { count: capHours });
	const errors = form.formState.errors;

	const digest = attempt.planSha ?? null;
	const failedNames = [...new Set(failing.map((c) => checkName(c.id, c.title)))].join(", ");
	const stoppedAt = formatRecentDate(attempt.evaluatedAt, "datetime", undefined, zone, locale);
	const mono = (chunks: ReactNode) => <code className="font-mono text-ui-sm text-text-primary">{chunks}</code>;

	return (
		<EvidenceDialog onClose={onClose}>
			<EvidenceDialogHeader provider={row.provider} title={t("title")} scope={t("scopeStopped", { scope, when: stoppedAt })} />
			<form
				className="flex min-h-0 flex-1 flex-col"
				noValidate
				onSubmit={form.handleSubmit((v) => {
					setRefusal(null);
					queue.mutate({
						jobId: attempt.jobId,
						controls: v.controls,
						reason: v.reason,
						...(v.length === "custom" ? { endsAt: new Date(v.customEnd).toISOString() } : { hours: Number(v.length) }),
					});
				})}
			>
				<EvidenceDialogBody className="space-y-5">
					{/* What failed, and where: every failing check is excepted. */}
					<Callout tier="failed" title={t("failedTitle", { check: failedNames })}>
						{failing.map((c) => {
							const finding = c.findings?.[0];
							return (
								<span key={c.id} className="block">
									{finding
										? t.rich("failedFinding", { finding: sentenceCase(finding.message, locale), address: finding.address, mono })
										: null}{" "}
									{t.rich("failedControl", { id: c.id, mono })}
								</span>
							);
						})}
					</Callout>

					{/* Why it is acceptable. */}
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

					{/* Ends after: a preset within the organization's maximum. */}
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
											: [{ value: "custom", label: t("presetCustom") }]
									}
								/>
							)}
						/>
						{length === "custom" ? (
							<div className="space-y-1">
								<label htmlFor={endId} className="text-ui-sm text-text-secondary">
									{t("endsAtLabel")}
								</label>
								<Input
									id={endId}
									type="datetime-local"
									className="max-w-60"
									min={localInputValue(nowDate.getTime() + 3_600_000)}
									max={localInputValue(nowDate.getTime() + capHours * 3_600_000)}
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
									: (errors.customEnd?.message ?? t("capLine", { cap: capLabel }))}
						</p>
					</div>

					<OwnerField />

					{/* What happens, as it is: queued, checked with the exception, sealed. No approval is promised. */}
					<div className="space-y-1.5">
						<p className={FIELD_LABEL}>{t("happensLabel")}</p>
						<ol className="space-y-1.5 text-ui-sm leading-relaxed text-text-secondary">
							{(["queued", "checked", "sealed"] as const).map((stage, i) => (
								<li key={stage} className="flex gap-2.5">
									<span
										aria-hidden
										className="mt-px flex size-[18px] shrink-0 items-center justify-center rounded-full border border-border-strong text-ui-2xs tabular-nums"
									>
										{i + 1}
									</span>
									<span className="min-w-0">
										{stage === "queued"
											? digest
												? t.rich("happens.queuedDigest", { digest: digestShort(digest), mono })
												: t("happens.queued")
											: t(`happens.${stage}`)}
									</span>
								</li>
							))}
						</ol>
					</div>
					{refusal ? (
						<p role="alert" className="text-ui-md text-destructive">
							{refusal}
						</p>
					) : null}
				</EvidenceDialogBody>
				<EvidenceDialogFooter>
					<Button type="button" variant="ghost" onClick={onClose}>
						{t("cancel")}
					</Button>
					<Button type="submit" pending={queue.isPending} disabled={preview !== null && !preview.ok}>
						{t("submit")}
					</Button>
				</EvidenceDialogFooter>
			</form>
		</EvidenceDialog>
	);
}
