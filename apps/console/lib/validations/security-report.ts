// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The cluster's Trivy posture as a runner reports it (`argocd.SecurityPosture`), read at the two
// places it lands: the DEPLOY finalizer and the day-2 drift status route. The counts are required;
// the findings list is new (#10095, S11), so a runner that predates it sends none, and a list that
// fails to parse is dropped on its own rather than taking the counts down with it.

import { z } from "zod";
import type { SecurityFinding, SecurityReport } from "@/types/jsonb.types";

/** The most findings the runner sends, and so the most the console keeps. */
export const MAX_SECURITY_FINDINGS = 20;

/** A scanner string: clipped by the runner already; bounded again here, because this is input. */
const scannerText = (max: number) => z.string().trim().min(1).max(max);

/** One critical or high vulnerability in one running image. */
export const securityFindingSchema = z.object({
	id: scannerText(200),
	severity: z.enum(["CRITICAL", "HIGH"]),
	package: z.string().trim().max(200),
	installed: z.string().trim().max(200),
	fixed: scannerText(200).optional(),
	title: scannerText(300).optional(),
	image: z.string().trim().max(200),
	workload: z.string().trim().max(200),
}) satisfies z.ZodType<SecurityFinding>;

/** The posture: counts as before, plus the findings and their total when the runner sends them. */
export const securityReportSchema = z.object({
	critical: z.number().int().nonnegative(),
	high: z.number().int().nonnegative(),
	medium: z.number().int().nonnegative(),
	low: z.number().int().nonnegative(),
	report_count: z.number().int().nonnegative(),
	scanned: z.boolean(),
	findings: z.array(securityFindingSchema).max(MAX_SECURITY_FINDINGS).optional().catch(undefined),
	findings_total: z.number().int().nonnegative().optional().catch(undefined),
}) satisfies z.ZodType<SecurityReport>;

/**
 * The findings to store for a report and the total they were cut from. The total is never below
 * the list's length, whatever the runner said, so "20 of 3" cannot be shown.
 */
export function findingsOf(report: SecurityReport): { findings: SecurityFinding[]; total: number } {
	const parsed = z.array(securityFindingSchema).max(MAX_SECURITY_FINDINGS).safeParse(report.findings ?? []);
	const findings = parsed.success ? parsed.data : [];
	return { findings, total: Math.max(findings.length, report.findings_total ?? 0) };
}
