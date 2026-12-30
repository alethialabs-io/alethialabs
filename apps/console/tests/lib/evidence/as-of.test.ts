// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// "As of a day" (lib/evidence/as-of.ts) and the export's summary sheet (lib/evidence/summary-sheet.ts):
// the day is the reader's and ends at their midnight, and the sheet's cells say what the apply in
// force, the drift check and the scan said — "excepted" for a failure applied on an exception, never
// "failed" or "passed".

import { describe, expect, it } from "vitest";
import { dayIn, endOfDayIn, exportCut, isDay } from "@/lib/evidence/as-of";
import { checksCsv, csvField, sheetColumn, summarySheet, summarySheetCsv, usedRows } from "@/lib/evidence/summary-sheet";
import type { EvidenceApplied, EvidenceEnvRow, EvidenceWaiver } from "@/lib/queries/evidence";
import type { SignedReceipt, VerifyReport, VerifyStatus } from "@/types/jsonb.types";

describe("as of a day", () => {
	it("knows a calendar day from anything else", () => {
		expect(isDay("2026-12-26")).toBe(true);
		expect(isDay("2026-02-30")).toBe(false);
		expect(isDay("26/12/2026")).toBe(false);
		expect(isDay(null)).toBe(false);
	});

	it("ends a day at the reader's own midnight", () => {
		expect(endOfDayIn("2026-12-26", "UTC")?.toISOString()).toBe("2026-12-26T23:59:59.999Z");
		// Sofia is UTC+2 in winter: its 26 December ends at 21:59:59.999Z.
		expect(endOfDayIn("2026-12-26", "Europe/Sofia")?.toISOString()).toBe("2026-12-26T21:59:59.999Z");
		// New York is UTC-5 in winter.
		expect(endOfDayIn("2026-12-26", "America/New_York")?.toISOString()).toBe("2026-12-27T04:59:59.999Z");
		expect(endOfDayIn("not a day", "UTC")).toBeNull();
	});

	it("ends a day on which the clocks change at that day's own midnight", () => {
		// Europe/Sofia moves to summer time on 29 March 2026; the day still ends at local midnight (UTC+3).
		expect(endOfDayIn("2026-03-29", "Europe/Sofia")?.toISOString()).toBe("2026-03-29T20:59:59.999Z");
	});

	it("labels an export with the day its cut ends, decided from the cut and not from the label alone", () => {
		const now = new Date("2026-12-29T12:00:00.000Z");
		// Sofia's 26 December ends at 21:59:59.999Z: the cut and its label belong together.
		expect(exportCut({ day: "2026-12-26", at: "2026-12-26T21:59:59.999Z" }, now)).toEqual({ at: new Date("2026-12-26T21:59:59.999Z"), day: "2026-12-26" });
		// A label that names a different day from the instant it ends is refused.
		expect(exportCut({ day: "2026-01-31", at: "2026-12-26T21:59:59.999Z" }, now)).toBeNull();
		expect(exportCut({ day: "9999-99-99", at: "2026-12-26T21:59:59.999Z" }, now)).toBeNull();
		// A day not yet over reads as of now, and says today.
		expect(exportCut({ day: "2026-12-29", at: "2026-12-29T22:59:59.999Z" }, now)).toEqual({ at: null, day: "2026-12-29" });
		expect(exportCut(undefined, now)).toEqual({ at: null, day: "2026-12-29" });
	});

	it("names the day an instant falls on in a zone", () => {
		expect(dayIn("2026-12-26T23:30:00.000Z", "UTC")).toBe("2026-12-26");
		expect(dayIn("2026-12-26T23:30:00.000Z", "Europe/Sofia")).toBe("2026-12-27");
	});
});

/** A report with one control per `[id, status]`. */
function report(controls: [string, VerifyStatus][]): VerifyReport {
	return {
		verdict: controls.some(([, s]) => s === "fail") ? "fail" : "pass",
		catalog_version: "elench-controls-0.6.0",
		provider: "aws",
		controls: controls.map(([id, status]) => ({ id, title: id, status, severity: "high", provider: "aws", findings: [] })),
		summary: { pass: 0, fail: 0, warn: 0, not_evaluable: 0 },
	};
}

/** The apply in force, sealing `r`, signed unless told otherwise, with an optional exception. */
function applied(r: VerifyReport, opts: { signed?: boolean; excepted?: string[] } = {}): EvidenceApplied {
	const receipt: SignedReceipt = {
		receipt: {
			version: "1",
			plan_sha256: "a".repeat(64),
			catalog_version: r.catalog_version,
			provider: "aws",
			verdict: r.verdict,
			report: r,
			evaluated_at: "2026-12-20T10:00:00.000Z",
			...(opts.excepted ? { exception: { controls: opts.excepted, reason: "replacing next week", by: "u1" } } : {}),
		},
		algorithm: opts.signed === false ? "none" : "ed25519",
		...(opts.signed === false ? {} : { signature: "sig", public_key: "key" }),
	};
	return {
		jobId: "job-d",
		jobType: "DEPLOY",
		verdict: r.verdict,
		evaluatedAt: "2026-12-20T10:00:00.000Z",
		hasReceipt: true,
		summary: r.summary,
		report: r,
		receipt,
		appliedAt: "2026-12-20T10:10:00.000Z",
		appliedBy: "Dana",
		approval: null,
	};
}

/** The console's record of an exception on the deploy `job-d`. */
function recorded(controls: string[], jobId = "job-d"): EvidenceWaiver {
	return {
		jobId,
		environmentId: "e1",
		projectName: "payments-api",
		environmentName: "production",
		controls,
		reason: "replacing next week",
		by: "u1",
		expiry: null,
		active: true,
		createdAt: "2026-12-20T10:00:00.000Z",
	};
}

/** An environment row. */
function env(over: Partial<EvidenceEnvRow>): EvidenceEnvRow {
	return {
		projectId: "p1",
		projectName: "payments-api",
		projectSlug: "payments-api",
		environmentId: "e1",
		environmentName: "production",
		stage: "production",
		provider: "aws",
		region: "eu-west-1",
		verify: null,
		drift: null,
		security: null,
		...over,
	};
}

describe("the summary sheet", () => {
	it("leaves out an environment with nothing applied", () => {
		expect(sheetColumn(env({ applied: null }))).toBeNull();
	});

	it("says excepted for a failure applied on an exception, and the rest as recorded", () => {
		const c = sheetColumn(
			env({
				applied: applied(report([["KEYLESS-001", "pass"], ["OIDC-001", "not_evaluable"], ["LEASTPRIV-001", "fail"]]), {
					excepted: ["LEASTPRIV-001"],
				}),
				drift: { inSync: false, drifted: 3, scannedAt: "2026-12-24T08:00:00.000Z", details: [] },
				security: { critical: 1, high: 2, medium: 0, low: 0, scanned: true, scannedAt: "2026-12-24T08:00:00.000Z", reportCount: 4 },
			}),
			[recorded(["LEASTPRIV-001"])],
		);
		expect(c?.cells.keyless).toEqual({ kind: "pass" });
		expect(c?.cells.fed).toEqual({ kind: "gap" });
		expect(c?.cells.lp).toEqual({ kind: "excepted" });
		// No Hetzner control on an AWS report: the check does not apply.
		expect(c?.cells.fw).toEqual({ kind: "na" });
		expect(c?.cells.signed).toEqual({ kind: "signed" });
		expect(c?.cells.drift).toEqual({ kind: "changed", count: 3 });
		expect(c?.cells.vulns).toEqual({ kind: "high", count: 3 });
	});

	it("does not say excepted when only the receipt names the exception and the console has no record of it", () => {
		const r = report([["LEASTPRIV-001", "fail"]]);
		const row = env({ applied: applied(r, { excepted: ["LEASTPRIV-001"] }) });
		expect(sheetColumn(row)?.cells.lp).toEqual({ kind: "fail" });
		expect(sheetColumn(row, [recorded(["LEASTPRIV-001"], "another-job")])?.cells.lp).toEqual({ kind: "fail" });
	});

	it("says unsigned, never checked and no scan when nothing was recorded", () => {
		const c = sheetColumn(env({ applied: applied(report([["KEYLESS-001", "pass"]]), { signed: false }) }));
		expect(c?.cells.signed).toEqual({ kind: "unsigned" });
		expect(c?.cells.drift).toEqual({ kind: "never" });
		expect(c?.cells.vulns).toEqual({ kind: "noscan" });
	});

	it("orders columns by project and environment, and drops rows no column has", () => {
		const sheet = summarySheet([
			env({ environmentId: "e2", projectName: "web", environmentName: "staging", applied: applied(report([["KEYLESS-001", "pass"]])) }),
			env({ environmentId: "e1", applied: applied(report([["KEYLESS-001", "pass"]])) }),
			env({ environmentId: "e3", projectName: "never", applied: null }),
		]);
		expect(sheet.map((c) => c.environmentId)).toEqual(["e1", "e2"]);
		expect(usedRows(sheet, ["keyless", "fw", "ssh"])).toEqual(["keyless"]);
	});

	it("writes a cell a spreadsheet would read as a formula as plain text, and quotes line breaks", () => {
		expect(csvField('=HYPERLINK("https://x.example","Open")')).toBe('"\'=HYPERLINK(""https://x.example"",""Open"")"');
		expect(csvField("+1")).toBe("'+1");
		expect(csvField("-2")).toBe("'-2");
		expect(csvField("@SUM(A1)")).toBe("'@SUM(A1)");
		expect(csvField("\tx")).toBe("'\tx");
		expect(csvField("a\rb")).toBe('"a\rb"');
		expect(csvField("payments-api / prod")).toBe("payments-api / prod");
		const csv = summarySheetCsv(
			summarySheet([env({ projectName: "=cmd|' /C calc'!A0", applied: applied(report([["KEYLESS-001", "pass"]])) })]),
			"2026-12-26",
		);
		expect(csv.split("\n")[0]).toBe("As of 2026-12-26,'=cmd|' /C calc'!A0 / production");
	});

	it("writes the same cells as CSV", () => {
		const csv = summarySheetCsv(summarySheet([env({ applied: applied(report([["KEYLESS-001", "pass"]]), { signed: false }) })]), "2026-12-26");
		expect(csv.split("\n")[0]).toBe("As of 2026-12-26,payments-api / production");
		expect(csv).toContain("Keyless credentials,pass\n");
		expect(csv).toContain("Signed receipt,unsigned\n");
		expect(csv).toContain("Matches what was deployed,never\n");
	});
});

describe("the CSV of every check", () => {
	it("writes one line per control of the apply in force, then its proof and its two checks after apply", () => {
		const { csv, rows } = checksCsv(
			[
				env({
					applied: applied(report([["KEYLESS-001", "pass"], ["LEASTPRIV-001", "fail"], ["CUSTOM-9", "not_evaluable"]]), {
						excepted: ["LEASTPRIV-001"],
					}),
					drift: { inSync: false, drifted: 2, scannedAt: "2026-12-24T08:00:00.000Z", details: [] },
				}),
				env({ environmentId: "e9", projectName: "never", applied: null }),
			],
			[recorded(["LEASTPRIV-001"])],
		);
		const lines = csv.trimEnd().split("\n");
		expect(lines[0]).toBe("Project,Environment,Stage,Apply job,Applied at,Plan SHA-256,Check,Control,Result");
		const lead = `payments-api,production,production,job-d,2026-12-20T10:10:00.000Z,${"a".repeat(64)}`;
		expect(lines.slice(1)).toEqual([
			`${lead},Keyless credentials,KEYLESS-001,pass`,
			// A failure applied on a recorded exception reads "excepted", as on the sheet.
			`${lead},Least privilege,LEASTPRIV-001,excepted`,
			// A control the map does not know keeps its own title; one that could not be judged is a gap.
			`${lead},CUSTOM-9,CUSTOM-9,gap`,
			`${lead},Signed receipt,,signed`,
			`${lead},Matches what was deployed,,2 changed`,
			`${lead},No critical or high vulnerabilities,,no scan`,
		]);
		// The environment with nothing applied has no lines.
		expect(rows).toBe(6);
	});

	it("says failed, not excepted, when only the receipt names the exception", () => {
		const { csv } = checksCsv([env({ applied: applied(report([["LEASTPRIV-001", "fail"]]), { excepted: ["LEASTPRIV-001"] }) })]);
		expect(csv).toContain(",Least privilege,LEASTPRIV-001,fail\n");
	});

	it("writes a name a spreadsheet would read as a formula as plain text", () => {
		const { csv } = checksCsv([env({ projectName: "=cmd|' /C calc'!A0", applied: applied(report([["KEYLESS-001", "pass"]])) })]);
		expect(csv.split("\n")[1]?.startsWith("'=cmd|' /C calc'!A0,")).toBe(true);
	});
});
