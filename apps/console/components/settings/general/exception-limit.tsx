"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The organization's limit on verification exceptions (#10095, S4): the longest an exception that
// lets a deploy past failing checks may run. Its own section with its own read and its own save, so
// the profile form above is not held up by it. Changing it needs `org:manage_exceptions` (owners by
// default); anyone else sees the value and why they cannot change it. Lowering it ends nothing already
// granted; it bounds the next grant or renewal, on the server.

import { zodResolver } from "@hookform/resolvers/zod";
import { formatDate } from "@repo/format";
import { Button } from "@repo/ui/button";
import { DisabledReason } from "@repo/ui/disabled-reason";
import { InlineStatus, useInlineStatus } from "@repo/ui/inline-status";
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
import { useFormatLocale } from "@/components/i18n/primitive-words";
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

/** The form's starting values for a stored limit. */
function valuesOf(capHours: number): LimitValues {
	return LIMIT_PRESETS.some((h) => h === capHours)
		? { choice: String(capHours), customHours: "" }
		: { choice: "custom", customHours: String(capHours) };
}

/** The "Verification exceptions" section of the organization's General settings. */
export function ExceptionLimitSection() {
	const t = useTranslations("settings.general.exceptionLimit");
	const query = useQuery(orpc.evidence.exceptionPolicy.queryOptions());
	return (
		<SettingsSection title={t("title")}>
			<SettingsPanel>
				{query.data ? (
					<ExceptionLimitForm key={query.data.capHours} policy={query.data} />
				) : query.isError ? (
					<div className="p-4">
						<RegionError title={t("loadFailed")} onRetry={() => void query.refetch()} />
					</div>
				) : (
					<div className="space-y-2 p-5" aria-busy="true">
						<Skeleton className="h-5 w-48 rounded-sm" />
						<Skeleton className="h-9 w-full rounded-sm" />
					</div>
				)}
			</SettingsPanel>
		</SettingsSection>
	);
}

/** The limit's form, over a loaded policy. */
function ExceptionLimitForm({ policy }: { policy: ExceptionPolicyRead }) {
	const t = useTranslations("settings.general.exceptionLimit");
	const locale = useFormatLocale();
	const errorId = useId();
	const form = useForm<LimitValues>({
		resolver: zodResolver(limitSchema(t("hoursRange", { min: EXCEPTION_CAP_RANGE.min, max: EXCEPTION_CAP_RANGE.max }))),
		defaultValues: valuesOf(policy.capHours),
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
	useEffect(() => {
		// Only a person's edit clears "Saved": the reset to the saved baseline also notifies watchers,
		// and it runs right after the hook says "Saved".
		const sub = form.watch((_values, { type }) => {
			if (type === "change") clearStatus();
		});
		return () => sub.unsubscribe();
	}, [form, clearStatus]);
	const [choice] = useWatch({ control: form.control, name: ["choice"] });
	const label = (h: number) => (h % 24 === 0 ? t("days", { count: h / 24 }) : t("hours", { count: h }));
	const customError = form.formState.errors.customHours?.message;
	const note = policy.maxHours === null ? t("defaultNote", { limit: label(DEFAULT_EXCEPTION_CAP_HOURS) }) : policy.updatedAt
		? t("changedNote", { when: formatDate(policy.updatedAt, "datetime", undefined, locale) })
		: null;

	const submit = form.handleSubmit((v) => {
		const hours = v.choice === "custom" ? Number(v.customHours) : Number(v.choice);
		save.mutate({ maxHours: hours === DEFAULT_EXCEPTION_CAP_HOURS ? null : hours });
	});

	return (
		<form noValidate onSubmit={submit} aria-label={t("title")}>
			<fieldset disabled={!policy.canManage} className="m-0 min-w-0 border-0 p-0">
				<div className="py-1">
					<SettingsField label={t("label")} hint={t("hint")}>
						<Controller
							control={form.control}
							name="choice"
							render={({ field }) => (
								<SegmentedControl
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
							<p id={errorId} className="mt-1.5 text-ui-sm text-destructive">
								{customError}
							</p>
						) : null}
					</SettingsField>
				</div>
			</fieldset>
			<SettingsCardFoot note={note}>
				{policy.canManage ? (
					<>
						{/* Pending follows the request itself, so an unexpected failure (said by the action's own
						    message) never leaves "Saving…" behind. */}
						<InlineStatus state={status.state} message={status.message} />
						<Button type="submit" size="sm" pending={save.isPending} disabled={!form.formState.isDirty}>
							{t("save")}
						</Button>
					</>
				) : (
					<DisabledReason reason={t("refused")}>
						<Button type="submit" size="sm" disabled>
							{t("save")}
						</Button>
					</DisabledReason>
				)}
			</SettingsCardFoot>
		</form>
	);
}
