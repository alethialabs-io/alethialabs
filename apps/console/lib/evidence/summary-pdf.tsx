// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The Evidence export's PDF summary (Evidence, beta addition ruled 2026-12-29: "Export proof offers
// PDF and CSV"): the summary sheet the Export window previews, as a document an auditor reads. It
// prints the columns of `summarySheet` (lib/evidence/summary-sheet.ts) and their English words —
// the same derivation as `summary.csv`, so the PDF, the CSV and the preview cannot disagree.
//
// It is a READING copy, not a proof: nothing in it is signed. Every page says so in its header
// (`READING_COPY`, a `fixed` element, so react-pdf repeats it on each page), and the last line says
// what an auditor verifies instead: the bundle's receipts against its public keys.
//
// Wide scopes do not squeeze: the environments are split into blocks of COLUMNS_PER_BLOCK, each block
// a full table with the check names repeated. Printed with the фактура's renderer and its vendored
// Noto Sans (lib/billing/factura/document.tsx), which also sets project names written in Cyrillic.
// Server-only.

import { Document, Page, renderToBuffer, StyleSheet, Text, View } from "@react-pdf/renderer";
import { FACTURA_FONT_FAMILY, registerFonts } from "@/lib/billing/factura/document";
import { cellText, ROW_NAMES, SHEET_GROUPS, type SheetColumn, usedRows } from "./summary-sheet";

/** The header of every page: what this document is, and that it is not signed. */
export const READING_COPY = "Reading copy, not signed. Verify the signed receipts in the proof bundle.";

/** How many environments one table block holds before the next block starts. */
export const COLUMNS_PER_BLOCK = 6;

/** The English heading of each group of the sheet, as the Export window names them. */
const GROUP_NAMES: Record<(typeof SHEET_GROUPS)[number]["key"], string> = {
	pre: "Checked before every apply",
	proof: "Proof",
	after: "Checked after apply",
};

const styles = StyleSheet.create({
	page: { fontFamily: FACTURA_FONT_FAMILY, fontSize: 8.5, padding: 36, paddingTop: 52, lineHeight: 1.35 },
	pageHeader: { position: "absolute", top: 20, left: 36, right: 36, fontSize: 8, fontWeight: 700, color: "#444444" },
	title: { fontSize: 15, fontWeight: 700, marginBottom: 4 },
	meta: { marginBottom: 14, color: "#444444" },
	block: { marginBottom: 16 },
	header: { flexDirection: "row", borderBottomWidth: 1, fontWeight: 700, paddingBottom: 3 },
	group: { flexDirection: "row", paddingTop: 6, paddingBottom: 2, fontWeight: 700, color: "#444444" },
	row: { flexDirection: "row", borderBottomWidth: 0.5, borderColor: "#BBBBBB", paddingVertical: 3 },
	name: { width: "28%", paddingRight: 6 },
	cell: { flex: 1, paddingRight: 4 },
	legend: { marginTop: 4, color: "#444444" },
	note: { marginTop: 10, color: "#444444" },
});

/** The scope's words in the document's header. */
const SCOPE_WORDS = { env: "One environment", prod: "Every production environment", all: "Every environment the exporter can see" } as const;

/** Splits the columns into blocks of {@link COLUMNS_PER_BLOCK}. */
export function columnBlocks(columns: readonly SheetColumn[]): SheetColumn[][] {
	const blocks: SheetColumn[][] = [];
	for (let i = 0; i < columns.length; i += COLUMNS_PER_BLOCK) blocks.push(columns.slice(i, i + COLUMNS_PER_BLOCK));
	return blocks;
}

/** One block of the sheet: a header of environments, then each group and its rows. */
function SheetBlock({ columns }: { columns: readonly SheetColumn[] }) {
	return (
		<View style={styles.block}>
			<View style={styles.header} fixed>
				<Text style={styles.name}>Check</Text>
				{columns.map((c) => (
					<Text key={c.environmentId} style={styles.cell}>{`${c.projectName} / ${c.environmentName}`}</Text>
				))}
			</View>
			{SHEET_GROUPS.map((group) => {
				const rows = usedRows(columns, group.rows);
				if (rows.length === 0) return null;
				return (
					<View key={group.key} wrap={false}>
						<View style={styles.group}>
							<Text>{GROUP_NAMES[group.key]}</Text>
						</View>
						{rows.map((k) => (
							<View key={k} style={styles.row}>
								<Text style={styles.name}>{ROW_NAMES[k]}</Text>
								{columns.map((c) => (
									<Text key={c.environmentId} style={styles.cell}>
										{cellText(c.cells[k])}
									</Text>
								))}
							</View>
						))}
					</View>
				);
			})}
		</View>
	);
}

/** What the PDF summary is made from. */
export interface SummaryPdfInput {
	columns: readonly SheetColumn[];
	scope: keyof typeof SCOPE_WORDS;
	/** The day the export is as of (`YYYY-MM-DD`). */
	asOfDay: string;
	/** When it was prepared: printed, and the document's dates. */
	generatedAt: Date;
}

/**
 * The PDF summary's document: one landscape page that flows onto as many as the sheet needs, each with
 * the reading-copy header ({@link READING_COPY}, `fixed`, so it repeats on every page).
 */
export function SummaryDocument({ input }: { input: SummaryPdfInput }) {
	const blocks = columnBlocks(input.columns);
	return (
		<Document
			title={`Evidence summary as of ${input.asOfDay}`}
			author="Alethia"
			creator="Alethia"
			producer="Alethia"
			creationDate={input.generatedAt}
			modificationDate={input.generatedAt}
			language="en"
		>
			<Page size="A4" orientation="landscape" style={styles.page}>
				<Text style={styles.pageHeader} fixed>
					{READING_COPY}
				</Text>
				<Text style={styles.title}>Evidence summary</Text>
				<Text style={styles.meta}>
					{`As of ${input.asOfDay} · ${SCOPE_WORDS[input.scope]} · ${input.columns.length} ${input.columns.length === 1 ? "environment" : "environments"} · prepared ${input.generatedAt.toISOString()}`}
				</Text>
				{blocks.length === 0 ? (
					<Text>Nothing here had been applied with a receipt by that day, so there is nothing to summarize.</Text>
				) : (
					blocks.map((b) => <SheetBlock key={b[0]?.environmentId ?? "empty"} columns={b} />)
				)}
				<Text style={styles.legend}>
					excepted: a check that failed and was applied on a recorded exception. gap: a check that could not be judged.
					n/a: a check that does not apply to that cloud.
				</Text>
				<Text style={styles.note}>
					{
						"This summary is for reading. To verify it, check the signed receipts in the proof bundle against its public keys, as the bundle's README.txt describes."
					}
				</Text>
			</Page>
		</Document>
	);
}

/** Renders the summary sheet to PDF bytes. */
export async function renderSummaryPdf(input: SummaryPdfInput): Promise<Uint8Array> {
	registerFonts();
	const buf = await renderToBuffer(<SummaryDocument input={input} />);
	return new Uint8Array(buf);
}
