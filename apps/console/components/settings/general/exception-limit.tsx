"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The organization's limit on verification exceptions (#10095, S4): the longest an exception that
// lets a deploy past failing checks may run. Its own section with its own read and its own save, so
// the profile form above is not held up by it. Changing it needs `org:manage_exceptions` (owners by
// default). Lowering it ends nothing already granted; it bounds the next grant or renewal, on the
// server.
//
// Settings General freeze (2026-12-31, Δ2 and Δ7): the same save pattern as the profile above — the
// foot is empty until something changes, "Saved" sits beside the button after a save, and the button
// reads "Save changes". The default is said once, in the hint. What lowering means for exceptions
// already granted is said only when the limit is lowered. Anyone without the permission sees the
// value as text (Δ8): the page's notice names who can change it, so there is no dead control here.

import { zodResolver } from "@hookform/resolvers/zod";
import { Button } from "@repo/ui/button";
import { InlineStatus, useInlineStatus } from "@repo/ui/inline-status";
import { ReadOnlyValue } from "@repo/ui/read-only-value";
import { RegionError } from "@repo/ui/region-error";
import { SegmentedControl } from "@repo/ui/segmented-control";
import { Skeleton } from "@repo/ui/skeleton";
import { cn } from "@repo/ui/utils";
import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { useEffect, useId } from "react";
import { Controller, useForm, useWatch } from "react-hook-form";
import { z } from "zod";
import { setExceptionPolicyAction } from "@/app/server/actions/exception-policy";
import {
	SettingsCardFoot,
	SettingsField,
	SettingsInput,
	SettingsPanel,
	SettingsSection,
	settingsControl,
	settingsControlSize,
} from "@/components/settings/settings-ui";
import { useActionMutation } from "@/lib/actions/use-action-mutation";
import { DEFAULT_EXCEPTION_CAP_HOURS, EXCEPTION_CAP_RANGE } from "@/lib/evidence/exception-policy";
import type { ExceptionPolicyRead } from "@/lib/rpc/procedures/evidence";
import { orpc } from "@/lib/rpc/client";

/** The limits offered as one click, in hours: 1, 3, 7 (the default), 30 and 90 days. */
const LIMIT_PRESETS = [24, 72, 168, 720, 2160] as const;

/** The form: a preset, or a custom number of hours. */
function limitSchema(hoursMessage: string) {
	return z
		.object({ choice: z.string(), customHours: z.string() })
		.refine(
			(v) => {
				if (v.choice !== "custom") return true;
				const n = Number(v.customHours);
				return Number.isInteger(n) && n >= EXCEPTION_CAP_RANGE.min && n <= EXCEPTION_CAP_RANGE.max;
			},
			{ path: ["customHours"], message: hoursMessage },
		);
}

type LimitValues = z.infer<ReturnType<typeof limitSchema>>;

/** The hours a form value stands for, or null while a custom value is not a whole number. */
function hoursOf(v: LimitValues): number | null {
	const n = v.choice === "custom" ? Number(v.customHours) : Number(v.choice);
	return v.choice === "custom" && (v.customHours.trim() === "" || !Number.isInteger(n)) ? null : n;
}

/** A limit in words: whole days as days, anything else as hours. */
function useLimitLabel(): (hours: number) => string {
	const t = useTranslations("settings.general.exceptionLimit");
	return (h: number) => (h % 24 === 0 ? t("days", { count: h / 24 }) : t("hours", { count: h }));
}

/** The form's starting values for a stored limit. */
function valuesOf(capHours: number): LimitValues {
	return LIMIT_PRESETS.some((h) => h === capHours)
		? { choice: String(capHours), customHours: "" }
		: { choice: "custom", customHours: String(capHours) };
}

/** The "Verification exceptions" section of the organization's General settings. */
export function ExceptionLimitSection() {
	const t = useTranslations("settings.general.exceptionLimit");
	const label = useLimitLabel();
	// Prefetched by the route with the profile (page.tsx), so the first paint is the loaded section;
	// the bars below stand only for a client that arrived without it.
	const query = useQuery(orpc.evidence.exceptionPolicy.queryOptions());
	return (
		<SettingsSection title={t("title")}>
			<SettingsPanel>
				{query.data ? (
					query.data.canManage ? (
						<ExceptionLimitForm policy={query.data} />
					) : (
						<div className="py-1">
							<SettingsField label={t("label")} hint={t("hintReadOnly")}>
								<ReadOnlyValue>{label(query.data.capHours)}</ReadOnlyValue>
							</SettingsField>
						</div>
					)
				) : query.isError ? (
					<div className="p-4">
						<RegionError title={t("loadFailed")} onRetry={() => void query.refetch()} />
					</div>
				) : (
					<div className="py-1" aria-busy="true">
						<SettingsField
							label={t("label")}
							hint={t("hint", { limit: label(DEFAULT_EXCEPTION_CAP_HOURS) })}
						>
							<Skeleton className="h-8 w-[420px] max-w-full rounded-md" />
						</SettingsField>
					</div>
				)}
			</SettingsPanel>
		</SettingsSection>
	);
}

/** The limit's form, over a loaded policy. */
function ExceptionLimitForm({ policy }: { policy: ExceptionPolicyRead }) {
	const t = useTranslations("settings.general.exceptionLimit");
	const label = useLimitLabel();
	const errorId = useId();
	const form = useForm<LimitValues>({
		resolver: zodResolver(limitSchema(t("hoursRange", { min: EXCEPTION_CAP_RANGE.min, max: EXCEPTION_CAP_RANGE.max }))),
		defaultValues: valuesOf(policy.capHours),
		// A custom value out of range is said as it is typed, and Save stays off until it is in range
		// (page look 2026-12-31: 9999 hours left Save enabled, with the range in plain text).
		mode: "onChange",
	});
	// An explicit-save card says "Saved" beside its button until the next edit (feedback SPEC row 1),
	// and a refusal in the same place (row 5); it raises no toast.
	const status = useInlineStatus();
	const save = useActionMutation(setExceptionPolicyAction, {
		invalidates: [orpc.evidence.exceptionPolicy.key(), orpc.evidence.exceptionContext.key()],
		// An explicit-save form: "Saving…", then "Saved" or the failure, beside the button.
		outcome: { on: "inline", status },
		onRefusal: (error) => status.failed(error.message),
		// What was saved is the new baseline: Save goes quiet until something changes again.
		onSuccess: () => form.reset(form.getValues()),
	});
	const clearStatus = status.reset;
	// Another owner's change (or this save's own refetch) arrives as a new read. A pristine form follows
	// it; one with an edit in it is left alone. Not a remount keyed on the value, which would also drop
	// the "Saved" that this save just put beside the button.
	useEffect(() => {
		if (!form.formState.isDirty) form.reset(valuesOf(policy.capHours));
	}, [policy.capHours, form]);
	useEffect(() => {
		// Only a person's edit clears "Saved": the reset to the saved baseline also notifies watchers,
		// and it runs right after the hook says "Saved".
		const sub = form.watch((_values, { type }) => {
			if (type === "change") clearStatus();
		});
		return () => sub.unsubscribe();
	}, [form, clearStatus]);
	const [choice, customHours] = useWatch({ control: form.control, name: ["choice", "customHours"] });
	// Read on every render, so the form state's proxy keeps it current; said only while Custom is the
	// choice (a preset is always valid, whatever the hidden field last held).
	const customHoursError = form.formState.errors.customHours?.message;
	const customError = choice === "custom" ? customHoursError : undefined;
	// Said only when it matters: a lower limit bounds the next grant or renewal, never one already made.
	const chosen = hoursOf({ choice, customHours });
	const note = chosen !== null && chosen < policy.capHours ? t("loweredNote") : null;

	const submit = form.handleSubmit((v) => {
		const hours = v.choice === "custom" ? Number(v.customHours) : Number(v.choice);
		save.mutate({ maxHours: hours === DEFAULT_EXCEPTION_CAP_HOURS ? null : hours });
	});

	return (
		<form noValidate onSubmit={submit} aria-label={t("title")}>
			<fieldset disabled={save.isPending} className="m-0 min-w-0 border-0 p-0">
				<div className="py-1">
					<SettingsField label={t("label")} hint={t("hint", { limit: label(DEFAULT_EXCEPTION_CAP_HOURS) })}>
						<Controller
							control={form.control}
							name="choice"
							render={({ field }) => (
								<SegmentedControl
									// As wide as its options, not the column: the column is a flex
									// column, which would otherwise stretch the track to its full width.
									className="self-start"
									label={t("label")}
									value={field.value}
									onChange={field.onChange}
									options={[
										...LIMIT_PRESETS.map((h) => ({ value: String(h), label: label(h) })),
										{ value: "custom", label: t("custom") },
									]}
								/>
							)}
						/>
						{choice === "custom" ? (
							<div className="mt-2 flex items-center gap-2">
								<SettingsInput
									type="number"
									inputMode="numeric"
									min={EXCEPTION_CAP_RANGE.min}
									max={EXCEPTION_CAP_RANGE.max}
									step={1}
									aria-label={t("customLabel")}
									className={cn(settingsControl, settingsControlSize, "max-w-28")}
									aria-invalid={customError ? true : undefined}
									aria-describedby={customError ? errorId : undefined}
									{...form.register("customHours")}
								/>
								<span className="text-ui-sm text-text-secondary">{t("hoursUnit")}</span>
							</div>
						) : null}
						{customError ? (
							// The error's ink and the error marker the inline status uses, so it reads as an
							// error and not as a hint.
							<p id={errorId} className="mt-1.5 flex items-center gap-1.5 text-ui-sm font-medium text-destructive">
								<span aria-hidden="true" className="size-2 shrink-0 bg-[var(--signal-critical)]" />
								{customError}
							</p>
						) : null}
					</SettingsField>
				</div>
			</fieldset>
			<SettingsCardFoot note={note}>
				{/* Pending follows the request itself, so an unexpected failure (said by the action's own
				    message) never leaves "Saving…" behind. */}
				<InlineStatus state={status.state} message={status.message} />
				<Button
					type="submit"
					size="sm"
					pending={save.isPending}
					disabled={!form.formState.isDirty || customError !== undefined}
				>
					{t("save")}
				</Button>
			</SettingsCardFoot>
		</form>
	);
}
