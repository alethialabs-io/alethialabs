// @vitest-environment node
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The Evidence export's PDF summary (lib/evidence/summary-pdf.tsx). It runs in the node environment
// for the reason tests/lib/billing/factura/render.test.ts gives: under jsdom @react-pdf resolves its
// browser build, and the console renders on the server.

import { describe, expect, it } from "vitest";
import { isValidElement, type ReactNode } from "react";
import { COLUMNS_PER_BLOCK, columnBlocks, READING_COPY, renderSummaryPdf, SummaryDocument, type SummaryPdfInput } from "@/lib/evidence/summary-pdf";
import type { SheetColumn } from "@/lib/evidence/summary-sheet";

/** A sheet column for environment `n`, every check passed. */
function column(n: number): SheetColumn {
	return {
		environmentId: `env-${n}`,
		projectName: "payments-api",
		environmentName: `prod-${n}`,
		cells: {
			keyless: { kind: "pass" },
			fed: { kind: "pass" },
			lp: { kind: "excepted" },
			fw: { kind: "na" },
			ssh: { kind: "na" },
			signed: { kind: "signed" },
			drift: { kind: "changed", count: 2 },
			vulns: { kind: "noscan" },
		},
	};
}

describe("the PDF summary", () => {
	it("splits a wide scope into blocks rather than squeezing every environment into one table", () => {
		const blocks = columnBlocks(Array.from({ length: COLUMNS_PER_BLOCK * 2 + 1 }, (_, i) => column(i)));
		expect(blocks.map((b) => b.length)).toEqual([COLUMNS_PER_BLOCK, COLUMNS_PER_BLOCK, 1]);
		expect(columnBlocks([])).toEqual([]);
	});

	it("renders a PDF, for a sheet and for an empty one", async () => {
		const generatedAt = new Date("2026-12-30T12:00:00.000Z");
		const pdf = await renderSummaryPdf({ columns: [column(1), column(2)], scope: "prod", asOfDay: "2026-12-30", generatedAt });
		expect(new TextDecoder().decode(pdf.subarray(0, 5))).toBe("%PDF-");
		expect(pdf.byteLength).toBeGreaterThan(1000);
		const empty = await renderSummaryPdf({ columns: [], scope: "env", asOfDay: "2026-12-30", generatedAt });
		expect(new TextDecoder().decode(empty.subarray(0, 5))).toBe("%PDF-");
	});

	it("says on every page that it is a reading copy and not signed", async () => {
		expect(READING_COPY).toMatch(/^Reading copy, not signed\./);
		const input: SummaryPdfInput = { columns: [column(1)], scope: "prod", asOfDay: "2026-12-30", generatedAt: new Date("2026-12-30T12:00:00.000Z") };
		// The header is the page's first element and is `fixed`, which react-pdf repeats on every page.
		const doc = SummaryDocument({ input });
		const page: unknown = doc.props.children;
		expect(isValidElement(page)).toBe(true);
		const first = isValidElement<{ children: ReactNode[] }>(page) ? page.props.children[0] : null;
		expect(isValidElement<{ fixed?: boolean; children?: ReactNode }>(first) && first.props.fixed).toBe(true);
		expect(isValidElement<{ children?: ReactNode }>(first) ? first.props.children : null).toBe(READING_COPY);
	});

	it("flows a wide sheet onto more than one page", async () => {
		const pdf = await renderSummaryPdf({
			columns: Array.from({ length: COLUMNS_PER_BLOCK * 8 }, (_, i) => column(i)),
			scope: "all",
			asOfDay: "2026-12-30",
			generatedAt: new Date("2026-12-30T12:00:00.000Z"),
		});
		const pages = Buffer.from(pdf).toString("latin1").match(/\/Type \/Page\b(?!s)/g) ?? [];
		expect(pages.length).toBeGreaterThan(1);
	});
});
