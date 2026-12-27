// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Integration: the reads behind the Evidence export bundle (lib/queries/evidence-export.ts, S10)
// against real Postgres. Pinned: the scope picks the environments (one, production only, all) and
// never reaches past the reader's visible projects of the addressed org; a receipt is read as the
// stored text, only from a SUCCESSFUL deploy, and only of the addressed org; drift checks come
// oldest first, from successful drift jobs only; exceptions carry their recorded fields. Seeds with
// unique ids through the service connection and cleans up by those ids.

import { randomUUID } from "node:crypto";
import { inArray } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { getServiceDb } from "@/lib/db";
import { cloudIdentities, jobs, projectEnvironments, projects } from "@/lib/db/schema";
import {
	queryExportDriftChecks,
	queryExportEnvironments,
	queryExportExceptions,
	queryExportReceipts,
} from "@/lib/queries/evidence-export";
import type { SignedReceipt, VerifyOverrideInput, VerifyReport } from "@/types/jsonb.types";
import { describeIfDb } from "./db";

const ORG_ID = randomUUID();
const OTHER_ORG_ID = randomUUID();
const USER_ID = randomUUID();
const IDENTITY_ID = randomUUID();
const PROJECT_ID = randomUUID();
const PROD_ENV = randomUUID();
const DEV_ENV = randomUUID();
const APPLIED_ID = randomUUID();
const FAILED_ID = randomUUID();
const DRIFT_OLD_ID = randomUUID();
const DRIFT_NEW_ID = randomUUID();
const DRIFT_FAILED_ID = randomUUID();
const WAIVER_ID = randomUUID();
const JOB_IDS = [APPLIED_ID, FAILED_ID, DRIFT_OLD_ID, DRIFT_NEW_ID, DRIFT_FAILED_ID, WAIVER_ID];

const REPORT: VerifyReport = {
	verdict: "pass",
	catalog_version: "elench-controls-0.1.0",
	provider: "aws",
	controls: [],
	summary: { pass: 0, fail: 0, warn: 0, not_evaluable: 0 },
};

const RECEIPT: SignedReceipt = {
	algorithm: "ed25519",
	key_id: "test-key-1",
	signature: "deadbeef",
	receipt: {
		version: "1",
		plan_sha256: "a".repeat(64),
		catalog_version: "elench-controls-0.1.0",
		provider: "aws",
		verdict: "pass",
		report: REPORT,
	},
};

const OVERRIDE: VerifyOverrideInput = {
	controls: ["KEYLESS-001"],
	reason: "migration window",
	by: "admin@alethia.test",
	expiry: "2027-01-10T00:00:00.000Z",
};

describeIfDb("evidence export reads", () => {
	beforeAll(async () => {
		const db = getServiceDb();
		await db.insert(cloudIdentities).values({
			id: IDENTITY_ID,
			user_id: USER_ID,
			org_id: ORG_ID,
			provider: "aws",
			name: `it-export-${IDENTITY_ID.slice(0, 6)}`,
		});
		await db.insert(projects).values({
			id: PROJECT_ID,
			user_id: USER_ID,
			org_id: ORG_ID,
			cloud_identity_id: IDENTITY_ID,
			project_name: `it-export-${PROJECT_ID.slice(0, 6)}`,
			region: "us-east-1",
			iac_version: "1.11.4",
		});
		await db.insert(projectEnvironments).values([
			{ id: PROD_ENV, project_id: PROJECT_ID, user_id: USER_ID, name: "prod", stage: "production", region: "eu-west-1", is_default: true },
			{ id: DEV_ENV, project_id: PROJECT_ID, user_id: USER_ID, name: "dev", stage: "development" },
		]);
		const base = { user_id: USER_ID, org_id: ORG_ID, project_id: PROJECT_ID, environment_id: PROD_ENV, config_snapshot: {} };
		const drift = (inSync: boolean, at: string) => ({
			drift_posture: { in_sync: inSync, drifted: inSync ? 0 : 2, unmanaged: 0, unmanaged_known: true, scanned_at: at },
		});
		await db.insert(jobs).values([
			{
				...base,
				id: APPLIED_ID,
				job_type: "DEPLOY",
				status: "SUCCESS",
				execution_metadata: { verify_result: REPORT, verify_receipt: RECEIPT },
				created_at: new Date("2026-12-01T10:00:00.000Z"),
				completed_at: new Date("2026-12-01T10:07:00.000Z"),
			},
			{
				...base,
				id: FAILED_ID,
				job_type: "DEPLOY",
				status: "FAILED",
				execution_metadata: { verify_result: REPORT, verify_receipt: RECEIPT },
				created_at: new Date("2026-12-02T10:00:00.000Z"),
			},
			{
				...base,
				id: DRIFT_OLD_ID,
				job_type: "DETECT_DRIFT",
				status: "SUCCESS",
				execution_metadata: drift(true, "2026-12-03T06:00:00.000Z"),
				created_at: new Date("2026-12-03T06:00:00.000Z"),
			},
			{
				...base,
				id: DRIFT_NEW_ID,
				job_type: "DETECT_DRIFT",
				status: "SUCCESS",
				execution_metadata: drift(false, "2026-12-04T06:00:00.000Z"),
				created_at: new Date("2026-12-04T06:00:00.000Z"),
			},
			{
				...base,
				id: DRIFT_FAILED_ID,
				job_type: "DETECT_DRIFT",
				status: "FAILED",
				execution_metadata: drift(true, "2026-12-05T06:00:00.000Z"),
				created_at: new Date("2026-12-05T06:00:00.000Z"),
			},
			{ ...base, id: WAIVER_ID, job_type: "DEPLOY", verify_override: OVERRIDE, created_at: new Date("2026-12-06T10:00:00.000Z") },
		]);
	});

	afterAll(async () => {
		const db = getServiceDb();
		// jobs FK the project with onDelete:set-null, so remove them explicitly; deleting the project
		// cascades its environments.
		await db.delete(jobs).where(inArray(jobs.id, JOB_IDS));
		await db.delete(projects).where(inArray(projects.id, [PROJECT_ID]));
		await db.delete(cloudIdentities).where(inArray(cloudIdentities.id, [IDENTITY_ID]));
	});

	it("the scope picks the environments, each with its cloud and effective region", async () => {
		const all = await queryExportEnvironments(ORG_ID, [PROJECT_ID], "all", null);
		expect(all.map((e) => e.environmentName)).toEqual(["dev", "prod"]);
		expect(all.find((e) => e.environmentId === DEV_ENV)).toMatchObject({ cloud: "aws", region: "us-east-1", stage: "development" });
		expect(all.find((e) => e.environmentId === PROD_ENV)).toMatchObject({ region: "eu-west-1" });

		const prod = await queryExportEnvironments(ORG_ID, [PROJECT_ID], "prod", null);
		expect(prod.map((e) => e.environmentId)).toEqual([PROD_ENV]);

		const one = await queryExportEnvironments(ORG_ID, [PROJECT_ID], "env", DEV_ENV);
		expect(one.map((e) => e.environmentId)).toEqual([DEV_ENV]);
		expect(await queryExportEnvironments(ORG_ID, [PROJECT_ID], "env", null)).toEqual([]);
	});

	it("never reaches past the visible projects of the addressed org", async () => {
		expect(await queryExportEnvironments(OTHER_ORG_ID, [PROJECT_ID], "all", null)).toEqual([]);
		expect(await queryExportEnvironments(ORG_ID, [], "all", null)).toEqual([]);
		expect(await queryExportEnvironments(ORG_ID, [randomUUID()], "all", null)).toEqual([]);
	});

	it("reads receipts as stored text, from successful deploys of the addressed org only", async () => {
		const receipts = await queryExportReceipts(ORG_ID, [PROD_ENV, DEV_ENV]);
		expect(receipts.map((r) => r.jobId)).toEqual([APPLIED_ID]);
		expect(JSON.parse(receipts[0]?.raw ?? "null")).toEqual(RECEIPT);
		expect(receipts[0]?.completedAt?.toISOString()).toBe("2026-12-01T10:07:00.000Z");
		expect(await queryExportReceipts(OTHER_ORG_ID, [PROD_ENV])).toEqual([]);
		expect(await queryExportReceipts(ORG_ID, [])).toEqual([]);
	});

	it("reads successful drift checks oldest first, and says when none were capped", async () => {
		const { checks, capped } = await queryExportDriftChecks(ORG_ID, PROD_ENV);
		expect(capped).toBe(false);
		expect(checks).toEqual([
			{ jobId: DRIFT_OLD_ID, at: "2026-12-03T06:00:00.000Z", inSync: true, drifted: 0 },
			{ jobId: DRIFT_NEW_ID, at: "2026-12-04T06:00:00.000Z", inSync: false, drifted: 2 },
		]);
		expect((await queryExportDriftChecks(OTHER_ORG_ID, PROD_ENV)).checks).toEqual([]);
	});

	it("reads each recorded exception with who granted it, why and until when", async () => {
		const exceptions = await queryExportExceptions(ORG_ID, [PROD_ENV]);
		expect(exceptions).toEqual([
			{
				jobId: WAIVER_ID,
				environmentId: PROD_ENV,
				controls: ["KEYLESS-001"],
				reason: "migration window",
				by: "admin@alethia.test",
				expiry: "2027-01-10T00:00:00.000Z",
				endedAt: null,
				endedBy: null,
				endedNote: null,
				recordedAt: "2026-12-06T10:00:00.000Z",
			},
		]);
		expect(await queryExportExceptions(OTHER_ORG_ID, [PROD_ENV])).toEqual([]);
		expect(await queryExportExceptions(ORG_ID, [])).toEqual([]);
	});
});
