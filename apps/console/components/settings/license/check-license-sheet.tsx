"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Check a license (artboards B1–B3, design Q1): a sheet from the right, as Service tokens' create
// sheet is. The operator pastes a license; `POST /api/license/check` verifies it on this instance
// and answers what installing it would do. It stores nothing and writes no environment, so it has
// no confirm step and no destructive-actions entry.
//
// No answer here carries a technical reason. A license that cannot be used reads
// `LICENSE.unusable`, whatever the cause; the cause is in the instance log.

import { zodResolver } from "@hookform/resolvers/zod";
import { useMutation } from "@tanstack/react-query";
import { useId, useMemo } from "react";
import { useForm, useWatch } from "react-hook-form";
import { z } from "zod";
import { settingsControl } from "@/components/settings/settings-ui";
import type { LicenseCheckResult } from "@/lib/license/types";
import { Button } from "@repo/ui/button";
import { CopyButton } from "@repo/ui/copy-button";
import { DetailSheet } from "@repo/ui/detail-sheet";
import { StatusBadge } from "@repo/ui/status-badge";
import { cn } from "@repo/ui/utils";
import type { InstanceCapability } from "@/types/edition.types";
import { isCapability, LICENSE_ENV, type LicenseCopy, useLicenseCopy } from "./license-copy";
import { tierLabel } from "./license-status-card";

/** The form: the pasted license, trimmed and non-empty. */
function checkFormSchema(LICENSE: LicenseCopy) {
	return z.object({ license: z.string().trim().min(1, LICENSE.required) });
}

/** The form's values. */
type CheckForm = z.infer<ReturnType<typeof checkFormSchema>>;

const nullableIso = z.string().nullable();

/** The route's answer, validated before anything reads it. */
const checkResponseSchema = z.object({
	result: z.discriminatedUnion("kind", [
		z.object({ kind: z.literal("not-a-license") }),
		z.object({ kind: z.literal("unusable") }),
		z.object({ kind: z.literal("failed") }),
		z.object({ kind: z.literal("installed") }),
		z.object({ kind: z.literal("expired"), subject: z.string(), expiresAt: nullableIso, graceEndsAt: nullableIso }),
		z.object({
			kind: z.literal("valid"),
			subject: z.string(),
			tier: z.string(),
			expiresAt: nullableIso,
			graceEndsAt: nullableIso,
			capabilities: z.array(z.custom<InstanceCapability>((value) => typeof value === "string" && isCapability(value))),
			capabilityDelta: z.number().int(),
			replaces: z.object({ expiresAt: nullableIso }).nullable(),
		}),
	]),
});

/** Asks the instance to check `license`. A transport failure or an unreadable answer is `failed`. */
async function checkLicense(license: string): Promise<LicenseCheckResult> {
	try {
		const response = await fetch("/api/license/check", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ license }),
		});
		if (!response.ok) return { kind: "failed" };
		const parsed = checkResponseSchema.safeParse(await response.json());
		return parsed.success ? parsed.data.result : { kind: "failed" };
	} catch {
		return { kind: "failed" };
	}
}

/** "eyJkE3pX9vQmR2t…Lw7Hn0cTqYb4sZ": a long license shortened for display, never for copying. */
function shortened(license: string): string {
	return license.length <= 32 ? license : `${license.slice(0, 16)}…${license.slice(-14)}`;
}

/** One labelled row of a result. */
function ResultRow({ label, children }: { label: string; children: React.ReactNode }) {
	return (
		<div className="grid gap-1 py-2 sm:grid-cols-[8rem_1fr] sm:gap-3">
			<dt className="text-ui-sm text-text-tertiary">{label}</dt>
			<dd className="min-w-0 text-ui-md text-text-primary">{children}</dd>
		</div>
	);
}

/** B2: a license that can be installed, what it would do, and the line to install it with. */
function ValidResult({ result, license, now }: { result: Extract<LicenseCheckResult, { kind: "valid" }>; license: string; now: Date }) {
	const LICENSE = useLicenseCopy();
	const envLine = `${LICENSE_ENV}=${license}`;
	return (
		<div className="grid gap-5" data-slot="license-check-result" data-result="valid">
			<StatusBadge status="valid" tier="active" label={LICENSE.valid} />
			<dl className="divide-y divide-border">
				<ResultRow label={LICENSE.licensedTo}>{result.subject}</ResultRow>
				<ResultRow label={LICENSE.tier}>{tierLabel(result.tier)}</ResultRow>
				<ResultRow label={LICENSE.expires}>{result.expiresAt === null ? LICENSE.noEnd : LICENSE.dateWithDistance(result.expiresAt, now)}</ResultRow>
				<ResultRow label={LICENSE.unlocks}>
					{LICENSE.featureCount(result.capabilities.length)}, {LICENSE.featureDelta(result.capabilityDelta)}
				</ResultRow>
				{result.replaces ? (
					<ResultRow label={LICENSE.replaces}>
						{result.replaces.expiresAt === null
							? LICENSE.replacesLicenseNoEnd
							: LICENSE.replacesLicenseEnding(LICENSE.day(result.replaces.expiresAt))}
					</ResultRow>
				) : null}
			</dl>
			<div className="grid gap-2">
				<p className="text-ui-md font-medium text-text-primary">{LICENSE.installIt}</p>
				<p className="text-ui-sm text-text-secondary">{LICENSE.installItBody}</p>
				<div className="flex items-center gap-2 rounded-sm border border-border bg-surface-sunken px-3 py-2">
					<code className="min-w-0 flex-1 truncate font-mono text-ui-sm text-text-primary">
						{LICENSE_ENV}={shortened(license)}
					</code>
					<CopyButton text={envLine} />
				</div>
				<p className="text-ui-sm text-text-tertiary">{LICENSE.composeHint}</p>
			</div>
		</div>
	);
}

/** The sheet's inputs. */
export interface CheckLicenseSheetProps {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	/** The instant dates are measured from; the server's, so both renders agree. */
	now: Date;
}

/** The Check a license sheet. */
export function CheckLicenseSheet({ open, onOpenChange, now }: CheckLicenseSheetProps) {
	const LICENSE = useLicenseCopy();
	const ids = { field: useId(), hint: useId(), error: useId() };
	const schema = useMemo(() => checkFormSchema(LICENSE), [LICENSE]);
	const form = useForm<CheckForm>({ resolver: zodResolver(schema), defaultValues: { license: "" } });
	const check = useMutation({ mutationFn: checkLicense });
	const result = check.data ?? null;

	/** Clears the result and the field, for another check. */
	const reset = () => {
		check.reset();
		form.reset({ license: "" });
	};

	/** Closes the sheet; a closed sheet forgets what was pasted. */
	const handleOpenChange = (next: boolean) => {
		if (!next) reset();
		onOpenChange(next);
	};

	const submit = form.handleSubmit((values) => check.mutate(values.license));
	const pasted = useWatch({ control: form.control, name: "license" });
	const fieldError = form.formState.errors.license?.message;
	// The two answers that are a verdict about a license the instance could use: the form is done.
	const settled = result !== null && (result.kind === "valid" || result.kind === "expired" || result.kind === "installed");
	// The refusals keep the form open beside one sentence (B3).
	const inlineError =
		result?.kind === "not-a-license" ? LICENSE.notALicense : result?.kind === "unusable" ? LICENSE.unusable : null;

	const footer = settled ? (
		<div className="flex w-full justify-end gap-2">
			{result.kind === "installed" ? null : (
				<Button type="button" variant="ghost" size="sm" onClick={reset}>
					{LICENSE.checkAnother}
				</Button>
			)}
			<Button type="button" size="sm" onClick={() => handleOpenChange(false)}>
				{LICENSE.done}
			</Button>
		</div>
	) : (
		<div className="flex w-full justify-end gap-2">
			<Button type="button" variant="ghost" size="sm" disabled={check.isPending} onClick={() => handleOpenChange(false)}>
				{LICENSE.cancel}
			</Button>
			<Button type="submit" form="check-license" size="sm" pending={check.isPending} disabled={pasted.trim() === ""}>
				{check.isPending ? LICENSE.checking : LICENSE.submit}
			</Button>
		</div>
	);

	return (
		<DetailSheet
			open={open}
			onOpenChange={handleOpenChange}
			className="w-full sm:max-w-[560px]"
			title={LICENSE.sheetTitle}
			description={LICENSE.sheetDescription}
			footer={footer}
		>
			{result?.kind === "valid" ? (
				<ValidResult result={result} license={pasted.trim()} now={now} />
			) : result?.kind === "installed" ? (
				<div className="grid gap-2" data-slot="license-check-result" data-result="installed">
					<p className="text-ui-md font-medium text-text-primary">{LICENSE.alreadyInstalled}</p>
					<p className="text-ui-sm text-text-secondary">{LICENSE.alreadyInstalledBody}</p>
				</div>
			) : result?.kind === "expired" ? (
				<div className="grid gap-3" data-slot="license-check-result" data-result="expired">
					<StatusBadge status="expired" tier="failed" label={LICENSE.alreadyExpired} />
					<dl className="divide-y divide-border">
						<ResultRow label={LICENSE.licensedTo}>{result.subject}</ResultRow>
						<ResultRow label={LICENSE.ended}>
							{result.expiresAt === null ? "—" : LICENSE.day(result.expiresAt)}
							{result.graceEndsAt === null ? null : ` · ${LICENSE.graceEndedOn(LICENSE.day(result.graceEndsAt))}`}
						</ResultRow>
					</dl>
					<p className="text-ui-sm text-text-secondary">{LICENSE.alreadyExpiredBody}</p>
				</div>
			) : (
				<form id="check-license" noValidate onSubmit={(e) => void submit(e)} className="grid gap-1.5">
					<label htmlFor={ids.field} className="text-ui-sm font-medium text-text-primary">
						{LICENSE.field}
					</label>
					<textarea
						id={ids.field}
						rows={6}
						className={cn(settingsControl, "px-3 py-2 font-mono text-ui-sm break-all")}
						placeholder={LICENSE.placeholder}
						autoComplete="off"
						spellCheck={false}
						aria-invalid={fieldError || inlineError ? true : undefined}
						aria-describedby={fieldError || inlineError ? `${ids.hint} ${ids.error}` : ids.hint}
						disabled={check.isPending}
						{...form.register("license", { onChange: () => check.reset() })}
					/>
					<p id={ids.hint} className="text-ui-sm text-text-tertiary">
						{LICENSE.fieldHint}
					</p>
					{fieldError || inlineError ? (
						<p id={ids.error} role="alert" className="text-ui-sm text-destructive">
							{fieldError ?? inlineError}
						</p>
					) : null}
					{result?.kind === "failed" ? (
						<div role="alert" className="mt-2 flex items-center justify-between gap-3 rounded-sm border border-border px-3 py-2">
							<p className="text-ui-sm text-text-primary">{LICENSE.checkFailed}</p>
							<Button type="submit" variant="outline" size="sm">
								{LICENSE.tryAgain}
							</Button>
						</div>
					) : null}
				</form>
			)}
		</DetailSheet>
	);
}
