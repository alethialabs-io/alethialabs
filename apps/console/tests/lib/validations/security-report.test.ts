// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The runner's Trivy posture as the console accepts it (#10095, S11): the counts stand on their own,
// a findings list that does not parse is dropped without taking them down, and the stored total is
// never below the list it was cut from.

import { describe, expect, it } from "vitest";
import { findingsOf, securityReportSchema } from "@/lib/validations/security-report";

const COUNTS = { critical: 1, high: 2, medium: 3, low: 4, report_count: 5, scanned: true };
const FINDING = {
	id: "CVE-2024-3094",
	severity: "CRITICAL",
	package: "xz-utils",
	installed: "5.6.0",
	fixed: "5.6.2",
	image: "ghcr.io/acme/api:1.4.2",
	workload: "shop/Deployment/api",
} as const;

describe("securityReportSchema", () => {
	it("accepts a report from a runner that predates the list", () => {
		expect(securityReportSchema.parse(COUNTS)).toEqual(COUNTS);
	});

	it("keeps the counts when the list does not parse", () => {
		const out = securityReportSchema.parse({ ...COUNTS, findings: [{ id: "" }], findings_total: -1 });
		expect(out.critical).toBe(1);
		expect(out.findings).toBeUndefined();
		expect(out.findings_total).toBeUndefined();
	});

	it("refuses a list longer than the runner may send", () => {
		const out = securityReportSchema.parse({ ...COUNTS, findings: Array.from({ length: 21 }, () => FINDING) });
		expect(out.findings).toBeUndefined();
	});
});

describe("findingsOf", () => {
	it("returns the list and a total never below its length", () => {
		expect(findingsOf({ ...COUNTS, findings: [FINDING], findings_total: 0 })).toEqual({ findings: [FINDING], total: 1 });
		expect(findingsOf({ ...COUNTS, findings: [FINDING], findings_total: 40 }).total).toBe(40);
	});

	it("stores none for a report without a list", () => {
		expect(findingsOf(COUNTS)).toEqual({ findings: [], total: 0 });
	});
});
