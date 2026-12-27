// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Integration: one environment's image-scan findings (#10095, S11) against real Postgres. The
// runner's posture goes in through `recordSecurityPosture` — the path both the DEPLOY finalizer and
// the day-2 drift route take — and comes out through `queryEnvironmentFindings`, the read behind the
// Checks window. Pinned: the findings and their total survive the round trip and a rescan replaces
// them whole; a list that does not parse is stored as none while the counts land; an environment of
// another org, or of a project the reader may not view, answers null; and a visible environment
// with no scan answers `scanned: false`. Seeds with unique ids through the service connection and
// cleans up by those ids.

import { randomUUID } from "node:crypto";
import { inArray } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { recordSecurityPosture } from "@/lib/addons/inspection-persistence";
import { getServiceDb } from "@/lib/db";
import { projectEnvironments, projects } from "@/lib/db/schema";
import { queryEnvironmentFindings } from "@/lib/queries/evidence-findings";
import type { SecurityFinding, SecurityReport } from "@/types/jsonb.types";
import { describeIfDb } from "./db";

const ORG_ID = randomUUID();
const OTHER_ORG_ID = randomUUID();
const USER_ID = randomUUID();
const PROJECT_ID = randomUUID();
const SCANNED_ENV = randomUUID();
const UNSCANNED_ENV = randomUUID();

const FINDING: SecurityFinding = {
	id: "CVE-2024-3094",
	severity: "CRITICAL",
	package: "xz-utils",
	installed: "5.6.0",
	fixed: "5.6.2",
	title: "malicious code in the distributed source",
	image: "ghcr.io/acme/api:1.4.2",
	workload: "shop/Deployment/api (app)",
};

const COUNTS: SecurityReport = { critical: 1, high: 4, medium: 2, low: 0, report_count: 3, scanned: true };

describeIfDb("queryEnvironmentFindings (one environment's image-scan findings)", () => {
	beforeAll(async () => {
		const db = getServiceDb();
		await db.insert(projects).values({
			id: PROJECT_ID,
			user_id: USER_ID,
			org_id: ORG_ID,
			project_name: `it-findings-${PROJECT_ID.slice(0, 6)}`,
			region: "eu-west-1",
			iac_version: "1.11.4",
		});
		await db.insert(projectEnvironments).values([
			{ id: SCANNED_ENV, project_id: PROJECT_ID, user_id: USER_ID, name: "prod", stage: "production", is_default: true },
			{ id: UNSCANNED_ENV, project_id: PROJECT_ID, user_id: USER_ID, name: "dev", stage: "development" },
		]);
	});

	afterAll(async () => {
		// Deleting the project cascades its environments and their security rows.
		await getServiceDb().delete(projects).where(inArray(projects.id, [PROJECT_ID]));
	});

	it("keeps the findings and their total from the scan, and a rescan replaces them whole", async () => {
		await recordSecurityPosture(PROJECT_ID, SCANNED_ENV, { ...COUNTS, findings: [FINDING], findings_total: 5 });
		const first = await queryEnvironmentFindings(ORG_ID, [PROJECT_ID], SCANNED_ENV);
		expect(first).toMatchObject({ environmentId: SCANNED_ENV, scanned: true, total: 5 });
		expect(first?.findings).toEqual([FINDING]);
		expect(first?.scannedAt).toEqual(expect.any(String));

		const second = { ...FINDING, id: "CVE-2025-0001", severity: "HIGH" as const, fixed: undefined };
		await recordSecurityPosture(PROJECT_ID, SCANNED_ENV, { ...COUNTS, findings: [second], findings_total: 1 });
		const again = await queryEnvironmentFindings(ORG_ID, [PROJECT_ID], SCANNED_ENV);
		expect(again?.findings.map((f) => f.id)).toEqual(["CVE-2025-0001"]);
		expect(again?.total).toBe(1);
	});

	it("stores no list when the runner's list does not parse, and the counts still land", async () => {
		const malformed: SecurityReport = { ...COUNTS, findings: [{ ...FINDING, id: "" }], findings_total: 9 };
		await recordSecurityPosture(PROJECT_ID, SCANNED_ENV, malformed);
		const out = await queryEnvironmentFindings(ORG_ID, [PROJECT_ID], SCANNED_ENV);
		expect(out?.scanned).toBe(true);
		expect(out?.findings).toEqual([]);
		// The total the runner sent is kept: the counts above say there ARE findings, just no list.
		expect(out?.total).toBe(9);
	});

	it("answers scanned: false for a visible environment with no scan on record", async () => {
		expect(await queryEnvironmentFindings(ORG_ID, [PROJECT_ID], UNSCANNED_ENV)).toEqual({
			environmentId: UNSCANNED_ENV,
			scanned: false,
			scannedAt: null,
			findings: [],
			total: 0,
		});
	});

	it("answers null outside the reader's visibility: another org, a project not viewable, no such environment", async () => {
		expect(await queryEnvironmentFindings(OTHER_ORG_ID, [PROJECT_ID], SCANNED_ENV)).toBeNull();
		expect(await queryEnvironmentFindings(ORG_ID, [], SCANNED_ENV)).toBeNull();
		expect(await queryEnvironmentFindings(ORG_ID, [randomUUID()], SCANNED_ENV)).toBeNull();
		expect(await queryEnvironmentFindings(ORG_ID, [PROJECT_ID], randomUUID())).toBeNull();
	});
});
