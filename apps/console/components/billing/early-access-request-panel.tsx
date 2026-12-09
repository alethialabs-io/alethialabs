"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The complimentary Early Access request (EA-3, #7325) — the page an EU business with a VAT number is
// sent to when the purchase gate cannot sell to it yet (EA-2's refusal links here).
//
// WHAT THIS PAGE MAY SAY (decisions-2026-11-23-early-access.md §2). The access is free; nothing is
// charged and nothing is owed; the free period is never charged later. It does NOT name a price, does
// not promise a future price, and does not say that a subscription will start: if the business later
// chooses to pay, that is a new choice, made then, billed only from then on. The optional note is the
// requester's own words and is stated to bind nobody.

import { zodResolver } from "@hookform/resolvers/zod";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { useId, useMemo, useState } from "react";
import { useForm } from "react-hook-form";
import { z } from "zod";
import { formatDate } from "@repo/format";
import { Alert, AlertDescription, AlertTitle } from "@repo/ui/alert";
import { Button } from "@repo/ui/button";
import { Card } from "@repo/ui/card";
import { Input } from "@repo/ui/input";
import { Label } from "@repo/ui/label";
import { Skeleton } from "@repo/ui/skeleton";
import { StatusBadge, type StatusTier } from "@repo/ui/status-badge";
import { Textarea } from "@repo/ui/textarea";
import {
	getEarlyAccessOverview,
	requestEarlyAccess,
} from "@/app/server/actions/early-access";
import { SettingsSection } from "@/components/settings/settings-ui";
import { dateLocaleFor } from "@/i18n/locales";
import type { EarlyAccessPlan, EarlyAccessRequestStatus } from "@/lib/db/schema/early-access";
import type { EarlyAccessRequestView } from "@/lib/early-access/request";
import { type VatNumberRefusal, parseVatNumber } from "@/lib/early-access/vat-number";

/** The query key of the overview; invalidated once a request is filed. */
const OVERVIEW_KEY = ["early-access", "overview"] as const;

/** The longest note, matching the server's `EARLY_ACCESS_NOTE_MAX`. */
const NOTE_MAX = 1000;

/** A field label's look, matching the purchase sheet's `Field`. */
const fieldLabelClass = "flex items-center gap-1.5 text-ui-md font-medium text-text-primary";

/**
 * The plans a grant can be asked for, as the form offers them. The label is the plan's name, which
 * is not translated; the description is `billing.earlyAccess.planDescription.<value>`.
 */
const PLAN_OPTIONS: readonly { value: EarlyAccessPlan; label: string }[] = [
	{ value: "pro", label: "Pro" },
	{ value: "ai_plus", label: "AI Plus" },
	{ value: "ai_max", label: "AI Max" },
];

/** The plan's label, for the request list. */
function planLabel(plan: EarlyAccessPlan): string {
	return PLAN_OPTIONS.find((o) => o.value === plan)?.label ?? plan;
}

/** Each request status's badge tier; its label is `billing.earlyAccess.status.<status>`. */
const STATUS_TIER: Readonly<Record<EarlyAccessRequestStatus, StatusTier>> = {
	open: "pending",
	granted: "active",
	declined: "disabled",
	converted: "active",
};

/** The form's validation messages, in the page's language. */
interface SchemaMessages {
	readonly planRequired: string;
	readonly noteTooLong: string;
	readonly vatRefusal: (reason: VatNumberRefusal) => string;
}

/** The request form's schema, with its messages supplied by the caller's translator. */
function requestSchema(messages: SchemaMessages) {
	return z.object({
		plan: z.enum(["pro", "ai_plus", "ai_max"], { error: messages.planRequired }),
		vatId: z
			.string()
			.trim()
			.superRefine((value, ctx) => {
				const parsed = parseVatNumber(value);
				if (!parsed.ok) ctx.addIssue({ code: "custom", message: messages.vatRefusal(parsed.reason) });
			}),
		note: z.string().trim().max(NOTE_MAX, messages.noteTooLong),
	});
}

type FormInput = z.input<ReturnType<typeof requestSchema>>;
type FormData = z.output<ReturnType<typeof requestSchema>>;

/** Fetches the overview. Wrapped so the query never passes a client value to the action. */
function fetchOverview() {
	return getEarlyAccessOverview();
}

/**
 * The Early Access page body: what the grant is, the organization's past requests, and the request
 * form (hidden while a request is open, because the server allows one open request at a time).
 */
export function EarlyAccessRequestPanel() {
	const t = useTranslations("billing.earlyAccess");
	const overview = useQuery({ queryKey: OVERVIEW_KEY, queryFn: fetchOverview, retry: false });

	return (
		<>
			<SettingsSection title={t("title")}>
				<Card className="space-y-2 p-6 text-ui-md text-text-secondary">
					<p>{t("introUnavailable")}</p>
					<p>{t("introFree")}</p>
				</Card>
			</SettingsSection>

			{overview.isPending ? (
				<Skeleton className="h-40 w-full" />
			) : overview.isError ? (
				<Alert>
					<AlertTitle>{t("loadFailed")}</AlertTitle>
					<AlertDescription>
						<Button variant="outline" size="sm" className="mt-2" onClick={() => void overview.refetch()}>
							{t("tryAgain")}
						</Button>
					</AlertDescription>
				</Alert>
			) : (
				<>
					<RequestList requests={overview.data.requests} />
					{!overview.data.grantsOpen ? (
						<Card className="p-6 text-ui-md text-text-secondary">
							{t("closed")}
						</Card>
					) : overview.data.requests.some((r) => r.status === "open") ? null : (
						<RequestForm />
					)}
				</>
			)}
		</>
	);
}

/** The organization's requests, newest first. Renders nothing before the first one. */
function RequestList({ requests }: { requests: readonly EarlyAccessRequestView[] }) {
	const t = useTranslations("billing.earlyAccess");
	const locale = useLocale();
	if (requests.length === 0) return null;
	return (
		<SettingsSection title={t("yourRequests")}>
			<Card className="divide-y divide-border">
				{requests.map((r) => (
					<div key={r.id} className="flex flex-wrap items-center justify-between gap-3 px-6 py-4">
						<div className="min-w-0 space-y-0.5">
							<p className="text-ui-md font-medium text-text-primary">{planLabel(r.plan)}</p>
							<p className="font-mono text-ui-xs text-text-tertiary">
								{t("requestMeta", {
									vatId: r.vatId,
									date: formatDate(r.createdAt, "date", undefined, dateLocaleFor(locale)),
								})}
								{r.vies === "invalid" ? ` · ${t("viesInvalid")}` : ""}
							</p>
						</div>
						<StatusBadge
							status={r.status}
							tier={STATUS_TIER[r.status]}
							label={t(`status.${r.status}`)}
						/>
					</div>
				))}
			</Card>
		</SettingsSection>
	);
}

/** The request form. */
function RequestForm() {
	const t = useTranslations("billing.earlyAccess");
	const queryClient = useQueryClient();
	const schema = useMemo(
		() =>
			requestSchema({
				planRequired: t("planRequired"),
				noteTooLong: t("noteTooLong", { max: String(NOTE_MAX) }),
				vatRefusal: (reason) => t(`vatRefusal.${reason}`),
			}),
		[t],
	);
	const [error, setError] = useState<string | null>(null);
	const [filed, setFiled] = useState(false);
	const form = useForm<FormInput, unknown, FormData>({
		resolver: zodResolver(schema),
		defaultValues: { vatId: "", note: "" },
	});
	const busy = form.formState.isSubmitting;
	const vatFieldId = useId();
	const noteFieldId = useId();

	/** Files the request and refreshes the list. */
	async function submit(values: FormData) {
		setError(null);
		const result = await requestEarlyAccess({
			plan: values.plan,
			vatId: values.vatId,
			note: values.note || undefined,
		});
		if (!result.ok) {
			setError(result.error);
			return;
		}
		setFiled(true);
		await queryClient.invalidateQueries({ queryKey: OVERVIEW_KEY });
	}

	if (filed) {
		return (
			<SettingsSection title={t("requestGrant")}>
				<Card className="p-6 text-ui-md text-text-secondary">
					{t("sent")}
				</Card>
			</SettingsSection>
		);
	}

	return (
		<SettingsSection title={t("requestGrant")}>
			<Card className="p-6">
				<form onSubmit={form.handleSubmit(submit)} className="flex flex-col gap-4">
					<fieldset className="space-y-1.5" disabled={busy}>
						<legend className="flex items-center gap-1.5 text-ui-md font-medium text-text-primary">
							{t("plan")}
							<span className="font-mono text-ui-2xs uppercase tracking-wide text-text-tertiary">
								{t("required")}
							</span>
						</legend>
						<div className="space-y-2 pt-1">
							{PLAN_OPTIONS.map((option) => (
								<label
									key={option.value}
									className="flex cursor-pointer items-start gap-3 rounded-lg border border-border px-3 py-3 transition-colors hover:border-border-strong has-[:checked]:border-border-strong has-[:checked]:bg-surface-sunken"
								>
									<input
										type="radio"
										value={option.value}
										className="mt-0.5 size-4 shrink-0 accent-[var(--text-primary)]"
										{...form.register("plan")}
									/>
									<span className="flex min-w-0 flex-col gap-0.5">
										<span className="text-ui-sm font-medium text-text-primary">{option.label}</span>
										<span className="text-ui-xs leading-snug text-text-tertiary">
											{t(`planDescription.${option.value}`)}
										</span>
									</span>
								</label>
							))}
						</div>
						{form.formState.errors.plan?.message && (
							<p className="text-ui-xs text-destructive">{form.formState.errors.plan.message}</p>
						)}
					</fieldset>

					<div className="space-y-1.5">
						<Label htmlFor={vatFieldId} className={fieldLabelClass}>
							{t("vatNumber")}
							<span className="font-mono text-ui-2xs uppercase tracking-wide text-text-tertiary">
								{t("required")}
							</span>
						</Label>
						<Input
							id={vatFieldId}
							placeholder="DE123456789"
							autoComplete="off"
							disabled={busy}
							aria-invalid={Boolean(form.formState.errors.vatId)}
							{...form.register("vatId")}
						/>
						<p className="text-ui-xs text-text-tertiary">
							{t("vatHelp")}
						</p>
						{form.formState.errors.vatId?.message && (
							<p role="alert" className="text-ui-xs text-destructive">
								{form.formState.errors.vatId.message}
							</p>
						)}
					</div>

					<div className="space-y-1.5">
						<Label htmlFor={noteFieldId} className={fieldLabelClass}>
							{t("noteLabel")}
						</Label>
						<Textarea id={noteFieldId} rows={3} disabled={busy} {...form.register("note")} />
						<p className="text-ui-xs text-text-tertiary">
							{t("noteHelp")}
						</p>
						{form.formState.errors.note?.message && (
							<p role="alert" className="text-ui-xs text-destructive">
								{form.formState.errors.note.message}
							</p>
						)}
					</div>

					{error && (
						<p role="alert" className="text-ui-sm text-destructive">
							{error}
						</p>
					)}

					<Button type="submit" disabled={busy} className="self-start">
						{busy ? t("sending") : t("submit")}
					</Button>
				</form>
			</Card>
		</SettingsSection>
	);
}
