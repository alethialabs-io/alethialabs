"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The Export window's "Summary sheet preview" (the approved mockup's checks-by-environment grid): one
// column per environment with something to prove, one row per check, grouped as checked before every
// apply, the proof, and checked after apply. The cells come from lib/evidence/summary-sheet.ts — the
// same derivation the bundle's summary.csv is written from — so the preview is the file.

import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@repo/ui/table";
import { cn } from "@repo/ui/utils";
import { Check } from "lucide-react";
import { useTranslations } from "next-intl";
import type { ReactNode } from "react";
import { SHEET_GROUPS, type SheetCell, type SheetColumn, type SheetRowKey, usedRows } from "@/lib/evidence/summary-sheet";

/** How many environments the preview shows; the bundle's sheet has them all. */
const PREVIEW_COLUMNS = 6;

/** A dashed ring: nothing recorded (never, no scan, a gap, unsigned). */
const HOLLOW = <span aria-hidden className="block size-[9px] rounded-full border-[1.5px] border-dashed border-text-tertiary" />;
/** A ring with a dot: excepted. */
const RING = (
	<span aria-hidden className="flex size-[9px] items-center justify-center rounded-full border-[1.5px] border-text-primary">
		<span className="block size-[3px] rounded-full bg-text-primary" />
	</span>
);
/** A filled square: something to look at (changes, high findings, a failure). */
const SQUARE = <span aria-hidden className="block size-2.5 rounded-[1px] bg-destructive" />;
/** A check mark: passed. */
const CHECK = <Check aria-hidden className="size-[13px]" />;

/** The sheet preview for `columns`, as of `when`. */
export function SummarySheetPreview({ columns, when }: { columns: readonly SheetColumn[]; when: string }) {
	const t = useTranslations("evidence.exportWindow.sheet");
	const tc = useTranslations("evidence.checks");
	const shown = columns.slice(0, PREVIEW_COLUMNS);
	const rowName = (k: SheetRowKey): string =>
		k === "signed" ? t("row.signed") : k === "drift" ? tc("matches.name") : tc(`${k}.name`);

	return (
		<div>
			<div className="overflow-auto rounded-md border border-border bg-surface">
				<Table aria-label={t("label")} className="text-ui-sm">
					<TableHeader>
						<TableRow>
							<TableHead className="sticky left-0 w-[250px] min-w-[250px] border-r border-border bg-surface align-bottom text-ui-xs font-normal text-text-secondary">
								{t("asOf", { when })}
							</TableHead>
							{shown.map((c) => (
								<TableHead key={c.environmentId} className="min-w-[76px] border-l border-border px-1.5 py-1.5 text-center align-bottom font-normal">
									<span className="block text-ui-sm text-text-primary">{c.projectName}</span>
									<span className="mt-0.5 block font-mono text-ui-2xs text-text-tertiary">{c.environmentName}</span>
								</TableHead>
							))}
						</TableRow>
					</TableHeader>
					<TableBody>
						{SHEET_GROUPS.flatMap((group) => {
							const rows = usedRows(shown, group.rows);
							if (rows.length === 0) return [];
							return [
								<TableRow key={group.key} className="bg-background hover:bg-background">
									<TableCell
										colSpan={shown.length + 1}
										className="h-[30px] px-3.5 py-0 font-mono text-ui-2xs uppercase tracking-widest text-text-tertiary"
									>
										{t(`group.${group.key}`)}
									</TableCell>
								</TableRow>,
								...rows.map((k) => (
									<TableRow key={k}>
										<TableHead scope="row" className="sticky left-0 border-r border-border bg-surface px-3 py-[7px] text-ui-sm font-normal text-text-primary">
											{rowName(k)}
										</TableHead>
										{shown.map((c) => (
											<TableCell key={c.environmentId} className="h-10 border-l border-border p-0 text-center">
												<CellView cell={c.cells[k]} />
											</TableCell>
										))}
									</TableRow>
								)),
							];
						})}
					</TableBody>
				</Table>
			</div>
			{columns.length > shown.length ? (
				<p className="mt-1.5 text-ui-xs text-text-tertiary">{t("more", { total: columns.length, shown: shown.length })}</p>
			) : null}
		</div>
	);
}

/** One cell: a glyph, and a word when the glyph alone does not say it. */
function CellView({ cell }: { cell: SheetCell }) {
	const t = useTranslations("evidence.exportWindow.sheet.cell");
	const view = (glyph: ReactNode, word: string | null, tone: "pass" | "plain" | "strong" | "na", label: string) => (
		<span
			className={cn(
				"flex h-10 w-full flex-col items-center justify-center gap-[3px] font-mono text-ui-2xs uppercase tracking-wide",
				tone === "pass" && "text-text-tertiary",
				tone === "plain" && "text-text-secondary",
				tone === "strong" && "font-medium text-text-primary",
				tone === "na" && "text-text-disabled",
			)}
		>
			<span className="flex h-3.5 items-center justify-center">{glyph}</span>
			{word ? <span aria-hidden>{word}</span> : null}
			<span className="sr-only">{label}</span>
		</span>
	);
	switch (cell.kind) {
		case "pass":
			return view(CHECK, null, "pass", t("pass"));
		case "signed":
			return view(CHECK, t("signed"), "pass", t("signed"));
		case "warn":
			return view(CHECK, t("warn"), "plain", t("warn"));
		case "excepted":
			return view(RING, t("excepted"), "plain", t("excepted"));
		case "gap":
			return view(HOLLOW, t("gap"), "plain", t("gap"));
		case "unsigned":
			return view(HOLLOW, t("unsigned"), "plain", t("unsigned"));
		case "never":
			return view(HOLLOW, t("never"), "plain", t("never"));
		case "noscan":
			return view(HOLLOW, t("noscan"), "plain", t("noscan"));
		case "fail":
			return view(SQUARE, t("fail"), "strong", t("fail"));
		case "changed":
			return view(SQUARE, t("changed", { count: cell.count }), "strong", t("changed", { count: cell.count }));
		case "high":
			return view(SQUARE, t("high", { count: cell.count }), "strong", t("high", { count: cell.count }));
		case "na":
			return view("·", null, "na", t("na"));
	}
}
