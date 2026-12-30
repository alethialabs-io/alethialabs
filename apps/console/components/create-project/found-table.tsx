"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// What Create starts with, once every scan has finished (create-project SPEC, CP-20/CP-37): the merged
// proposal's components as a table — what each is, its shape, the line of code it was found in, and
// what it costs a month on the chosen account. With no account there is no cloud and no region, so the
// shapes are the cloud-neutral ones and there is no price column; both follow the account once one is
// chosen. While the chosen account is being priced the price cells hold their place.

import { formatMoney, formatMonthlyRate } from "@repo/format";
import { Skeleton } from "@repo/ui/skeleton";
import { Table, TableBody, TableCell, TableFooter, TableHead, TableHeader, TableRow } from "@repo/ui/table";
import type { LucideIcon } from "lucide-react";
import { useTranslations } from "next-intl";
import { NODE_REGISTRY } from "@/components/design-project/canvas/graph/node-registry";
import { changeName, kindOfChange, proposedSpec } from "@/components/design-project/canvas/proposal/proposal-model";
import type { CloudProviderSlug } from "@/lib/cloud-providers";
import type { ProposalChange, ProposalEvidence } from "@/lib/proposals/contract";

/** One row of the table: a component the proposal would add or change. */
export interface FoundRow {
	readonly key: string;
	readonly icon: LucideIcon;
	/** The kind, in the board's own word ("Database"). */
	readonly kind: string;
	readonly name: string;
	/** "16 · db.t4g.medium": the kind's own card facts, on the cloud it is shaped for. */
	readonly shape: string;
	/**
	 * Where in the code it was found, or null when nothing in the code asked for it. For a description
	 * (Describe it) it is the reason instead: the person's own words, or the assistant's rationale.
	 */
	readonly foundIn: string | null;
	/** Whether {@link foundIn} is words quoted from the person's description. */
	readonly quoted: boolean;
	/** Every reason, one per line, for the cell's title. */
	readonly reasons: string;
	/** Its monthly price, or null when nothing priced it. */
	readonly monthly: number | null;
}

/** Whether a piece of evidence is a description's reason rather than a file: it names no repository and no file. */
function isDescriptionEvidence(e: ProposalEvidence): boolean {
	return e.repo_url === "" && e.path === "";
}

/** One piece of evidence as a line: `src/db/client.ts:8 · DATABASE_URL`; a description's reason as its text. */
export function evidenceLine(e: ProposalEvidence): string {
	if (isDescriptionEvidence(e)) return e.signal;
	const where = e.line ? `${e.path}:${e.line}` : e.path;
	return e.signal ? `${where} · ${e.signal}` : where;
}

/**
 * The rows for a proposal's changes, shaped for `provider` (null: cloud-neutral). A change with no
 * board kind (the source repository itself) and a removal are left out: neither is something Create
 * starts with.
 */
export function foundRows(changes: readonly ProposalChange[], provider: CloudProviderSlug | null): FoundRow[] {
	const rows: FoundRow[] = [];
	for (const change of changes) {
		if (change.op === "DELETE") continue;
		const kind = kindOfChange(change);
		if (kind === null) continue;
		const entry = NODE_REGISTRY[kind];
		const first = change.why[0];
		rows.push({
			key: change.key,
			icon: entry.icon,
			kind: entry.label,
			name: changeName(change) || entry.label,
			shape: proposedSpec(kind, change, provider),
			foundIn: first ? evidenceLine(first) : null,
			quoted: first !== undefined && isDescriptionEvidence(first) && first.verified,
			reasons: change.why.map(evidenceLine).join("\n"),
			monthly: change.cost?.monthly ?? null,
		});
	}
	return rows;
}

/** Where the table's prices come from, or why there are none. */
export type FoundPricing =
	/** No account is chosen: cloud-neutral shapes, no price column. */
	| { state: "unpriced" }
	/** The chosen account is being priced: its cloud's shapes, prices still to come. */
	| { state: "pricing"; cloud: string }
	/** The account could not price it: its cloud's shapes, no price column. */
	| { state: "failed" }
	/** Priced on the account: every row's price and the total. */
	| { state: "priced"; cloud: string; region: string; basis: "live" | "fallback" | null; total: number | null };

interface FoundTableProps {
	readonly rows: readonly FoundRow[];
	readonly pricing: FoundPricing;
	/** The reason column: where a scan found it (the default), or why a description asked for it. */
	readonly reasons?: "foundIn" | "why";
}

/** The merged proposal's components as a table, with their shapes, evidence and prices. */
export function FoundTable({ rows, pricing, reasons = "foundIn" }: FoundTableProps) {
	const t = useTranslations("projects.create.repos.found");
	if (rows.length === 0) return null;
	const withPrice = pricing.state === "pricing" || pricing.state === "priced";

	/** One row's price cell: a placeholder while pricing, "in cluster" for a free one. */
	const priceCell = (monthly: number | null) => {
		if (pricing.state === "pricing") return <Skeleton className="ml-auto h-3 w-9" />;
		if (monthly === null) return t("unpricedRow");
		if (monthly === 0) return t("inCluster");
		// The column is headed "Per month", so a row's cell is the amount alone; "/mo" is said once, on
		// the total. The amount keeps its cents, as the total does: one column, one precision.
		return formatMoney(Math.round(monthly * 100), "USD");
	};

	/** One row's reason: its line of code, the quoted words of the description, or the default. */
	const reasonCell = (row: FoundRow) => {
		if (row.foundIn === null) return reasons === "why" ? t("describeDefault") : t("notInCode");
		return row.quoted ? t("quoted", { text: row.foundIn }) : row.foundIn;
	};

	/** One row's reason: its line of code, the quoted words of the description, or the default. */
	const reasonCell = (row: FoundRow) => {
		if (row.foundIn === null) return reasons === "why" ? t("describeDefault") : t("notInCode");
		return row.quoted ? t("quoted", { text: row.foundIn }) : row.foundIn;
	};

	return (
		<Table aria-label={t("label")} className="table-fixed">
			<TableHeader>
				<TableRow className="bg-muted/40">
					<TableHead className="w-9">
						<span className="sr-only">{t("kind")}</span>
					</TableHead>
					<TableHead>{t("component")}</TableHead>
					<TableHead>{t("shape")}</TableHead>
					<TableHead className="hidden md:table-cell">{reasons === "why" ? t("why") : t("foundIn")}</TableHead>
					{withPrice ? <TableHead className="w-24 text-right">{t("perMonth")}</TableHead> : null}
				</TableRow>
			</TableHeader>
			<TableBody>
				{rows.map((row) => {
					const Icon = row.icon;
					return (
						<TableRow key={row.key} data-list-item="">
							<TableCell>
								<Icon aria-label={row.kind} className="size-3.5 text-muted-foreground" />
							</TableCell>
							<TableCell className="truncate font-mono text-ui-md text-foreground" title={row.kind}>
								{row.name}
							</TableCell>
							<TableCell className="truncate text-ui-md text-muted-foreground">{row.shape}</TableCell>
							<TableCell
								className={`hidden truncate text-ui-sm text-muted-foreground md:table-cell ${reasons === "why" ? "" : "font-mono"}`}
								title={row.reasons || undefined}
							>
								{reasonCell(row)}
							</TableCell>
							{withPrice ? (
								<TableCell className="text-right font-mono text-ui-md tabular-nums text-foreground">
									{priceCell(row.monthly)}
								</TableCell>
							) : null}
						</TableRow>
					);
				})}
			</TableBody>
			<FoundTotal pricing={pricing} />
		</Table>
	);
}

/** The footer row: the total and where it was priced, a placeholder while pricing, or why there is none. */
function FoundTotal({ pricing }: { pricing: FoundPricing }) {
	const t = useTranslations("projects.create.repos.found");
	if (pricing.state === "unpriced" || pricing.state === "failed") {
		return (
			<TableFooter>
				<TableRow>
					<TableCell />
					<TableCell colSpan={3} className="whitespace-normal text-ui-sm font-normal text-muted-foreground">
						{pricing.state === "unpriced" ? t("unpricedNote") : t("failedNote")}
					</TableCell>
				</TableRow>
			</TableFooter>
		);
	}
	if (pricing.state === "pricing") {
		return (
			<TableFooter>
				<TableRow aria-live="polite">
					<TableCell />
					<TableCell>{t("total")}</TableCell>
					<TableCell />
					<TableCell className="hidden font-mono text-ui-sm text-muted-foreground md:table-cell">
						{t("repricing", { cloud: pricing.cloud })}
					</TableCell>
					<TableCell>
						<Skeleton className="ml-auto h-3 w-14" />
					</TableCell>
				</TableRow>
			</TableFooter>
		);
	}
	return (
		<TableFooter>
			<TableRow>
				<TableCell />
				<TableCell>{t("total")}</TableCell>
				<TableCell />
				<TableCell className="hidden font-mono text-ui-sm text-muted-foreground md:table-cell">
					{t(pricing.basis === "fallback" ? "builtInPrices" : "livePrices", {
						cloud: pricing.cloud,
						region: pricing.region,
					})}
				</TableCell>
				<TableCell className="text-right font-mono text-ui-md tabular-nums text-foreground">
					{pricing.total === null ? t("unpricedRow") : formatMonthlyRate(pricing.total)}
				</TableCell>
			</TableRow>
		</TableFooter>
	);
}
