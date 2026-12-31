"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The Export window (`open=export`, S10, MODALS.md), as the approved mockups draw it: the format first
// (the proof bundle, the PDF summary, or the CSV of every check — beta addition ruled 2026-12-29), then
// what to include (this environment, every production one, every one you can see — each with how many
// it holds), the date it is "as of", a preview of the summary sheet (checks by environment, read as
// they stood that day by `evidence.asOf`), and, for the bundle, its files as one tree. One primary
// action. Preparing is synchronous and bounded on the server; when it is ready the body is replaced by
// one file card for the chosen format and Download. Never-verified environments are listed in the
// bundle with nothing to prove, so the sheet leaves them out.

import { zodResolver } from "@hookform/resolvers/zod";
import { formatBytes, formatRecentDate } from "@repo/format";
import { Button } from "@repo/ui/button";
import { Input } from "@repo/ui/input";
import { Skeleton } from "@repo/ui/skeleton";
import { cn } from "@repo/ui/utils";
import { useQuery } from "@tanstack/react-query";
import { FileArchive, FileSpreadsheet, FileText } from "lucide-react";
import { useTranslations } from "next-intl";
import { type KeyboardEvent, useId, useState } from "react";
import { useForm, useWatch } from "react-hook-form";
import { z } from "zod";
import { prepareEvidenceExportAction } from "@/app/server/actions/evidence-export";
import { useFormatLocale } from "@/components/i18n/primitive-words";
import { useDisplayZone } from "@/components/time/relative-time";
import { useActionMutation } from "@/lib/actions/use-action-mutation";
import { dayIn, endOfDayIn, isDay } from "@/lib/evidence/as-of";
import { summarySheet } from "@/lib/evidence/summary-sheet";
import type { EvidenceListRow } from "@/lib/queries/evidence-posture";
import { globalHref } from "@/lib/routing";
import { EXPORT_FORMATS, type ExportFormat } from "@/lib/storage/evidence-export";
import { orpc } from "@/lib/rpc/client";
import type { ExportScope } from "../evidence-url";
import { EvidenceDialog, EvidenceDialogBody, EvidenceDialogFooter, EvidenceDialogHeader } from "./evidence-dialog";
import { FIELD_LABEL } from "./exception-parts";
import { SummarySheetPreview } from "./summary-sheet-preview";
import { WindowError } from "./window-states";

/** The bundle's files, as one tree (lib/evidence/export-bundle.ts writes exactly these). */
const FILES = ["receipts", "keys", "exceptions", "drift", "environments", "summary", "summaryPdf", "checks", "readme", "sums"] as const;

/** The icon of each format's file card. */
const FORMAT_ICON = { bundle: FileArchive, pdf: FileText, csv: FileSpreadsheet } as const;

/** One choice of a radio group. */
interface Choice<V extends string> {
	value: V;
	title: string;
	body: string;
	mono?: boolean;
}

/**
 * A labelled group of radio choices, each a title over a line of detail. Arrow keys move the choice,
 * as a radio group's do; only the chosen one is in the tab order.
 */
function ChoiceGroup<V extends string>({
	label,
	name,
	choices,
	value,
	onChange,
}: {
	label: string;
	/** Tells this group's choices apart from another group's in the DOM (`data-choice`). */
	name: string;
	choices: readonly Choice<V>[];
	value: V;
	onChange: (value: V) => void;
}) {
	const labelId = useId();
	const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
		const step = e.key === "ArrowDown" || e.key === "ArrowRight" ? 1 : e.key === "ArrowUp" || e.key === "ArrowLeft" ? -1 : 0;
		if (!step) return;
		e.preventDefault();
		const i = choices.findIndex((c) => c.value === value);
		const next = choices[(i + step + choices.length) % choices.length];
		if (next) {
			onChange(next.value);
			e.currentTarget.querySelector<HTMLButtonElement>(`[data-choice="${name}:${next.value}"]`)?.focus();
		}
	};
	return (
		<div role="radiogroup" aria-labelledby={labelId} onKeyDown={onKeyDown}>
			<p id={labelId} className={cn(FIELD_LABEL, "mb-1")}>
				{label}
			</p>
			{choices.map((c) => (
				<button
					key={c.value}
					type="button"
					role="radio"
					data-choice={`${name}:${c.value}`}
					aria-checked={value === c.value}
					tabIndex={value === c.value ? 0 : -1}
					onClick={() => onChange(c.value)}
					className="flex w-full items-start gap-2.5 py-1.5 text-left focus-visible:outline-2 focus-visible:outline-ring"
				>
					<span aria-hidden className="mt-0.5 flex size-3.5 shrink-0 items-center justify-center rounded-full border border-border-strong">
						{value === c.value ? <span className="block size-1.5 rounded-full bg-text-primary" /> : null}
					</span>
					<span className="min-w-0">
						<span className={cn("block text-ui-md text-text-primary", c.mono && "font-mono")}>{c.title}</span>
						<span className="mt-0.5 block text-ui-sm text-text-secondary">{c.body}</span>
					</span>
				</button>
			))}
		</div>
	);
}

/** The Export window, over the selected environment. */
export function ExportDialog({
	row,
	org,
	scope,
	asOf,
	now,
	onScope,
	onClose,
}: {
	row: EvidenceListRow;
	org: string;
	scope: ExportScope;
	/** The day the page shows the chain as of (`at=`), the date's default; today otherwise. */
	asOf: string | null;
	/** The page's clock (the list read's instant), for "today". */
	now: number;
	onScope: (scope: ExportScope) => void;
	onClose: () => void;
}) {
	const t = useTranslations("evidence.exportWindow");
	const locale = useFormatLocale();
	const zone = useDisplayZone();
	const dateId = useId();
	const dateHelpId = useId();
	const [refusal, setRefusal] = useState<string | null>(null);
	const today = dayIn(now, zone);
	const form = useForm<{ day: string; format: ExportFormat }>({
		resolver: zodResolver(z.object({ day: z.string().refine(isDay, t("dayRequired")), format: z.enum(EXPORT_FORMATS) })),
		defaultValues: { day: asOf ?? today, format: "bundle" },
		mode: "onChange",
	});
	const day = useWatch({ control: form.control, name: "day" });
	const format = useWatch({ control: form.control, name: "format" });
	const end = isDay(day) ? endOfDayIn(day, zone) : null;
	// What was in force at the end of the day: every environment the reader can see (the radios' counts
	// and the sheet are both cut from this one read).
	const standing = useQuery({
		...orpc.evidence.asOf.queryOptions({ input: { at: (end ?? new Date(now)).toISOString() } }),
		enabled: end !== null,
		placeholderData: (prev) => prev,
	});
	const prepare = useActionMutation(prepareEvidenceExportAction, {
		// Preparing an export changes nothing any list shows; the result is this window's ready state.
		invalidates: [],
		outcome: { on: "screen" },
		onRefusal: (error) => setRefusal(error.message),
	});
	const ready = prepare.data ?? null;
	const env = `${row.projectName} / ${row.environmentName}`;

	if (ready) {
		const Icon = FORMAT_ICON[ready.format];
		const asOfLabel = formatRecentDate(ready.asOfDay, "date", undefined, zone, locale);
		const counts =
			ready.format === "bundle"
				? t("readyCounts", { environments: ready.environments, receipts: ready.receipts })
				: ready.format === "csv"
					? t("readyRows", { environments: ready.environments, rows: ready.rows })
					: t("readyEnvironments", { environments: ready.environments });
		return (
			<EvidenceDialog size="lg" onClose={onClose}>
				<EvidenceDialogHeader title={t("readyTitle")} scope={t("subtitle")} />
				<EvidenceDialogBody>
					<div className="flex items-start gap-4 rounded-md border border-border px-4 py-4">
						<Icon className="mt-0.5 size-5 shrink-0 text-text-secondary" aria-hidden />
						<div className="min-w-0">
							<p className="truncate font-mono text-ui-md text-text-primary">{ready.fileName}</p>
							<p className="mt-1 text-ui-sm text-text-secondary">{t(`readyBody.${ready.format}`)}</p>
							<p className="mt-1 text-ui-sm text-text-secondary">
								{counts} · {formatBytes(ready.sizeBytes)} · {t("readyAsOf", { when: asOfLabel })}
							</p>
							<p className="mt-1 text-ui-sm text-text-secondary">
								{t("readyExpires", { when: formatRecentDate(ready.expiresAt, "datetime", undefined, zone, locale) })}
							</p>
						</div>
					</div>
				</EvidenceDialogBody>
				<EvidenceDialogFooter aside={t("recorded")}>
					<Button variant="ghost" onClick={onClose}>
						{t("close")}
					</Button>
					<Button
						nativeButton={false}
						render={<a href={`${globalHref(org, "evidence")}/export/${encodeURIComponent(ready.token)}`} download={ready.fileName} />}
					>
						{t("download")}
					</Button>
				</EvidenceDialogFooter>
			</EvidenceDialog>
		);
	}

	const all = standing.data?.rows ?? [];
	const proven = all.filter((r) => r.applied);
	const inScope =
		scope === "env" ? proven.filter((r) => r.environmentId === row.environmentId) : scope === "prod" ? proven.filter((r) => r.stage === "production") : proven;
	const columns = summarySheet(
		inScope,
		inScope.flatMap((r) => r.exceptions),
	);
	const whenLabel = formatRecentDate(end ?? day, "date", undefined, zone, locale);
	const formats: Choice<ExportFormat>[] = EXPORT_FORMATS.map((f) => ({ value: f, title: t(`format.${f}.title`), body: t(`format.${f}.body`) }));
	const options: Choice<ExportScope>[] = [
		{ value: "env", title: env, body: t("scope.env.body"), mono: true },
		{
			value: "prod",
			title: t("scope.prod.title"),
			body: standing.data ? t("scope.prod.body", { count: proven.filter((r) => r.stage === "production").length }) : t("scope.counting"),
			mono: false,
		},
		{
			value: "all",
			title: t("scope.all.title"),
			body: standing.data ? t("scope.all.body", { count: proven.length }) : t("scope.counting"),
			mono: false,
		},
	];

	return (
		<EvidenceDialog size="xl" onClose={onClose}>
			<EvidenceDialogHeader title={t("title")} scope={t("subtitle")} />
			<EvidenceDialogBody className="space-y-6">
				<ChoiceGroup
					label={t("formatLabel")}
					name="format"
					choices={formats}
					value={format}
					onChange={(f) => {
						setRefusal(null);
						form.setValue("format", f);
					}}
				/>

				<ChoiceGroup
					label={t("includeLabel")}
					name="scope"
					choices={options}
					value={scope}
					onChange={(next) => {
						setRefusal(null);
						onScope(next);
					}}
				/>

				<div className="space-y-1.5">
					<label htmlFor={dateId} className={FIELD_LABEL}>
						{t("asOfLabel")}
					</label>
					<Input
						id={dateId}
						type="date"
						className="block w-44"
						max={today}
						aria-describedby={dateHelpId}
						aria-invalid={end === null ? true : undefined}
						{...form.register("day")}
					/>
					<p id={dateHelpId} className="text-ui-xs text-text-tertiary">
						{t("asOfHelp")}
					</p>
				</div>

				<div className="space-y-1.5">
					<p className={FIELD_LABEL}>{t("sheetLabel")}</p>
					{standing.isPending && end ? (
						<Skeleton className="h-48 w-full rounded-md" />
					) : standing.isError && !standing.data ? (
						<WindowError title={t("sheetErrorTitle")} description={t("sheetErrorDescription")} onRetry={() => void standing.refetch()} />
					) : columns.length === 0 ? (
						<p className="text-ui-sm text-text-secondary">{t("sheetEmpty")}</p>
					) : (
						<SummarySheetPreview columns={columns} when={whenLabel} />
					)}
				</div>

				{format === "bundle" ? (
					<div className="space-y-1.5">
						<p className={FIELD_LABEL}>{t("filesLabel")}</p>
						<dl className="rounded-md border border-border bg-surface">
							{FILES.map((f, i) => (
								<div
									key={f}
									className={cn("grid gap-1 px-3 py-1.5 text-ui-sm sm:grid-cols-[200px_minmax(0,1fr)] sm:gap-3", i > 0 && "border-t border-border")}
								>
									<dt className="font-mono text-text-primary">{t(`file.${f}.name`)}</dt>
									<dd className="leading-relaxed text-text-secondary">{t(`file.${f}.body`)}</dd>
								</div>
							))}
						</dl>
					</div>
				) : null}

				{refusal ? (
					<p role="alert" className="text-ui-md text-destructive">
						{refusal}
					</p>
				) : null}
			</EvidenceDialogBody>
			<EvidenceDialogFooter aside={t("recorded")}>
				<Button variant="ghost" onClick={onClose}>
					{t("cancel")}
				</Button>
				<Button
					pending={prepare.isPending}
					disabled={end === null || (standing.data !== undefined && inScope.length === 0 && scope === "env")}
					onClick={() => {
						if (!end) return;
						setRefusal(null);
						const asOfInput = { day, at: end.toISOString() };
						prepare.mutate(
							scope === "env"
								? { format, scope, environmentId: row.environmentId, asOf: asOfInput }
								: { format, scope, asOf: asOfInput },
						);
					}}
				>
					{prepare.isPending ? t("preparing") : t("prepare")}
				</Button>
			</EvidenceDialogFooter>
		</EvidenceDialog>
	);
}
