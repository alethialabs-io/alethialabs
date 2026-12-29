// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The export's summary sheet (S10, the approved mockup's "Summary sheet preview"): checks by
// environment, as they stood on the export's date. One column per environment that has an apply in
// force; one row per plain-language check before apply, the proof (a signed receipt), and the two
// checks after apply (drift, image scan). The Export window previews it and the bundle carries it as
// `summary.csv`, both from this one derivation, so the preview and the file cannot disagree.
//
// Pure and client-safe: it reads the rows of an "as of" read (`evidence.asOf`).

import type { EvidenceEnvRow, EvidenceWaiver } from "@/lib/queries/evidence";
import type { VerifyStatus } from "@/types/jsonb.types";
import { CHECK_KEYS, type CheckKey, checkKey } from "./check-names";

/** The sheet's rows, in order, by group. */
export const SHEET_GROUPS = [
	{ key: "pre", rows: CHECK_KEYS },
	{ key: "proof", rows: ["signed"] },
	{ key: "after", rows: ["drift", "vulns"] },
] as const;

/** One row of the sheet. */
export type SheetRowKey = CheckKey | "signed" | "drift" | "vulns";

/**
 * One cell: what the check said. `na` is a check that does not apply to the cloud; `excepted` a failing
 * check the apply went through on an exception; `gap` one that could not be evaluated; `never` a drift
 * check that never ran; `noscan` no image scan on record; `changed` and `high` carry a count.
 */
export type SheetCell =
	| { kind: "pass" | "warn" | "fail" | "excepted" | "gap" | "na" | "signed" | "unsigned" | "never" | "noscan" }
	| { kind: "changed" | "high"; count: number };

/** One environment's column. */
export interface SheetColumn {
	environmentId: string;
	projectName: string;
	environmentName: string;
	cells: Record<SheetRowKey, SheetCell>;
}

/** The worst of a check's control statuses, failing first. */
const STATUS_RANK: Record<VerifyStatus, number> = { fail: 3, not_evaluable: 2, warn: 1, pass: 0 };

/**
 * A check's cell from the apply's report. A failing control reads as excepted only when the
 * exception is both sealed into the receipt and recorded by the console for that same deploy
 * (`recorded`, from `jobs.verify_override`): the receipt alone is what the runner wrote, and the
 * console's own record is what decided the deploy could go through.
 */
function checkCell(row: EvidenceEnvRow, key: CheckKey, recorded: readonly EvidenceWaiver[]): SheetCell {
	const applied = row.applied;
	if (!applied) return { kind: "na" };
	const body = applied.receipt.receipt;
	const onRecord = new Set(recorded.filter((w) => w.jobId === applied.jobId).flatMap((w) => w.controls.map((c) => c.toUpperCase())));
	const excepted = new Set((body.exception?.controls ?? []).map((c) => c.toUpperCase()).filter((c) => onRecord.has(c)));
	const controls = body.report.controls.filter((c) => checkKey(c.id) === key);
	if (controls.length === 0) return { kind: "na" };
	if (controls.some((c) => c.status === "fail" && excepted.has(c.id.toUpperCase()))) return { kind: "excepted" };
	const worst = controls.reduce<VerifyStatus>((w, c) => (STATUS_RANK[c.status] > STATUS_RANK[w] ? c.status : w), "pass");
	if (worst === "not_evaluable") return { kind: "gap" };
	return { kind: worst };
}

/**
 * An environment's column, or null when it had no apply in force (nothing to prove). `recorded` is the
 * console's record of the exceptions (any environment's; only the apply's own are read).
 */
export function sheetColumn(row: EvidenceEnvRow, recorded: readonly EvidenceWaiver[] = []): SheetColumn | null {
	const applied = row.applied;
	if (!applied) return null;
	const sec = row.security;
	const high = sec?.scanned ? sec.critical + sec.high : 0;
	return {
		environmentId: row.environmentId,
		projectName: row.projectName,
		environmentName: row.environmentName,
		cells: {
			keyless: checkCell(row, "keyless", recorded),
			fed: checkCell(row, "fed", recorded),
			lp: checkCell(row, "lp", recorded),
			fw: checkCell(row, "fw", recorded),
			ssh: checkCell(row, "ssh", recorded),
			signed: applied.receipt.signature ? { kind: "signed" } : { kind: "unsigned" },
			drift: !row.drift ? { kind: "never" } : row.drift.inSync ? { kind: "pass" } : { kind: "changed", count: row.drift.drifted },
			vulns: !sec?.scanned ? { kind: "noscan" } : high > 0 ? { kind: "high", count: high } : { kind: "pass" },
		},
	};
}

/**
 * The sheet's columns for `rows`, ordered by project and environment; environments with nothing to
 * prove are left out. `recorded` is the console's record of the exceptions (see `checkCell`).
 */
export function summarySheet(rows: readonly EvidenceEnvRow[], recorded: readonly EvidenceWaiver[] = []): SheetColumn[] {
	return rows
		.flatMap((r) => {
			const c = sheetColumn(r, recorded);
			return c ? [c] : [];
		})
		.sort((a, b) => a.projectName.localeCompare(b.projectName) || a.environmentName.localeCompare(b.environmentName));
}

/** A check row's rows that apply to at least one column (a Hetzner-only check is left out of an AWS-only sheet). */
export function usedRows(columns: readonly SheetColumn[], rows: readonly SheetRowKey[]): SheetRowKey[] {
	return rows.filter((k) => columns.some((c) => c.cells[k].kind !== "na"));
}

/** The English words of a cell, for the bundle's CSV. */
function cellText(cell: SheetCell): string {
	switch (cell.kind) {
		case "changed":
			return `${cell.count} changed`;
		case "high":
			return `${cell.count} high`;
		case "na":
			return "n/a";
		case "noscan":
			return "no scan";
		default:
			return cell.kind;
	}
}

/** English row names, for the bundle's CSV. */
const ROW_NAMES: Record<SheetRowKey, string> = {
	keyless: "Keyless credentials",
	fed: "Federation bound to a subject",
	lp: "Least privilege",
	fw: "Servers behind a firewall",
	ssh: "No world-open SSH",
	signed: "Signed receipt",
	drift: "Matches what was deployed",
	vulns: "No critical or high vulnerabilities",
};

/**
 * One CSV field (RFC 4180), safe to open in a spreadsheet. A value that starts with a character a
 * spreadsheet reads as the start of a formula (`=`, `+`, `-`, `@`, a tab or a carriage return) is
 * prefixed with `'`, which makes the cell plain text, and a field holding a quote, a comma or a line
 * break is quoted.
 */
export function csvField(value: string): string {
	const text = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
	return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

/** The sheet as CSV: a header of environments, then one line per check. */
export function summarySheetCsv(columns: readonly SheetColumn[], asOf: string): string {
	const head = [`As of ${asOf}`, ...columns.map((c) => `${c.projectName} / ${c.environmentName}`)];
	const lines = [head];
	for (const group of SHEET_GROUPS) {
		for (const k of usedRows(columns, group.rows)) lines.push([ROW_NAMES[k], ...columns.map((c) => cellText(c.cells[k]))]);
	}
	return `${lines.map((l) => l.map(csvField).join(",")).join("\n")}\n`;
}
