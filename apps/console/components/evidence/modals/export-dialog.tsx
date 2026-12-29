"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The Export window (`open=export`, S10, MODALS.md), as the approved mockup draws it: what to include
// (this environment, every production one, every one you can see — each with how many it holds), the
// date it is "as of", a preview of the summary sheet (checks by environment, read as they stood that
// day by `evidence.asOf`), and the bundle's files as one tree. One primary action. Preparing is
// synchronous and bounded on the server; when it is ready the body is replaced by one file card and
// Download. Never-verified environments are listed in the bundle with nothing to prove, so the sheet
// leaves them out.

import { zodResolver } from "@hookform/resolvers/zod";
import { formatBytes, formatRecentDate } from "@repo/format";
import { Button } from "@repo/ui/button";
import { Input } from "@repo/ui/input";
import { Skeleton } from "@repo/ui/skeleton";
import { cn } from "@repo/ui/utils";
import { useQuery } from "@tanstack/react-query";
import { FileArchive } from "lucide-react";
import { useTranslations } from "next-intl";
import { useId, useState } from "react";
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
import { orpc } from "@/lib/rpc/client";
import type { ExportScope } from "../evidence-url";
import { EvidenceDialog, EvidenceDialogBody, EvidenceDialogFooter, EvidenceDialogHeader } from "./evidence-dialog";
import { FIELD_LABEL } from "./exception-parts";
import { SummarySheetPreview } from "./summary-sheet-preview";
import { WindowError } from "./window-states";

/** The bundle's files, as one tree (lib/evidence/export-bundle.ts writes exactly these). */
const FILES = ["receipts", "keys", "exceptions", "drift", "environments", "summary", "readme", "sums"] as const;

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
	const groupId = useId();
	const dateId = useId();
	const dateHelpId = useId();
	const [refusal, setRefusal] = useState<string | null>(null);
	const today = dayIn(now, zone);
	const form = useForm<{ day: string }>({
		resolver: zodResolver(z.object({ day: z.string().refine(isDay, t("dayRequired")) })),
		defaultValues: { day: asOf ?? today },
		mode: "onChange",
	});
	const day = useWatch({ control: form.control, name: "day" });
	const end = isDay(day) ? endOfDayIn(day, zone) : null;
	// What was in force at the end of the day: every environment the reader can see (the radios' counts
	// and the sheet are both cut from this one read).
	const standing = useQuery({
		...orpc.evidence.asOf.queryOptions({ input: { at: (end ?? new Date(now)).toISOString() } }),
		enabled: end !== null,
		placeholderData: (prev) => prev,
	});
	const prepare = useActionMutation(prepareEvidenceExportAction, {
		// Preparing a bundle changes nothing any list shows; the result is this window's ready state.
		invalidates: [],
		outcome: { on: "screen" },
		onRefusal: (error) => setRefusal(error.message),
	});
	const ready = prepare.data ?? null;
	const env = `${row.projectName} / ${row.environmentName}`;

	if (ready) {
		return (
			<EvidenceDialog size="lg" onClose={onClose}>
				<EvidenceDialogHeader title={t("readyTitle")} scope={t("subtitle")} />
				<EvidenceDialogBody>
					<div className="flex items-start gap-4 rounded-md border border-border px-4 py-4">
						<FileArchive className="mt-0.5 size-5 shrink-0 text-text-secondary" aria-hidden />
						<div className="min-w-0">
							<p className="truncate font-mono text-ui-md text-text-primary">{ready.fileName}</p>
							<p className="mt-1 text-ui-sm text-text-secondary">
								{t("readyCounts", { environments: ready.environments, receipts: ready.receipts })} ·{" "}
								{formatBytes(ready.sizeBytes)}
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
	const options: { value: ExportScope; title: string; body: string; mono: boolean }[] = [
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
				<div
					role="radiogroup"
					aria-labelledby={groupId}
					onKeyDown={(e) => {
						// Arrow keys move the choice, as a radio group's do.
						const step = e.key === "ArrowDown" || e.key === "ArrowRight" ? 1 : e.key === "ArrowUp" || e.key === "ArrowLeft" ? -1 : 0;
						if (!step) return;
						e.preventDefault();
						const i = options.findIndex((o) => o.value === scope);
						const next = options[(i + step + options.length) % options.length];
						if (next) {
							onScope(next.value);
							e.currentTarget.querySelector<HTMLButtonElement>(`[data-scope="${next.value}"]`)?.focus();
						}
					}}
				>
					<p id={groupId} className={cn(FIELD_LABEL, "mb-1")}>
						{t("includeLabel")}
					</p>
					{options.map((o) => (
						<button
							key={o.value}
							type="button"
							role="radio"
							data-scope={o.value}
							aria-checked={scope === o.value}
							tabIndex={scope === o.value ? 0 : -1}
							onClick={() => {
								setRefusal(null);
								onScope(o.value);
							}}
							className="flex w-full items-start gap-2.5 py-1.5 text-left focus-visible:outline-2 focus-visible:outline-ring"
						>
							<span
								aria-hidden
								className="mt-0.5 flex size-3.5 shrink-0 items-center justify-center rounded-full border border-border-strong"
							>
								{scope === o.value ? <span className="block size-1.5 rounded-full bg-text-primary" /> : null}
							</span>
							<span className="min-w-0">
								<span className={cn("block text-ui-md text-text-primary", o.mono && "font-mono")}>{o.title}</span>
								<span className="mt-0.5 block text-ui-sm text-text-secondary">{o.body}</span>
							</span>
						</button>
					))}
				</div>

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
							scope === "env" ? { scope, environmentId: row.environmentId, asOf: asOfInput } : { scope, asOf: asOfInput },
						);
					}}
				>
					{prepare.isPending ? t("preparing") : t("prepare")}
				</Button>
			</EvidenceDialogFooter>
		</EvidenceDialog>
	);
}
