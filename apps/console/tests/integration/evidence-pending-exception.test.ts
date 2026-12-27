// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Integration: the organization's exception limit and the renewal an environment's next deploy
// carries (lib/evidence/pending-exception.ts, #10095 S4) against real Postgres. Pinned: the limit
// reads the default until an owner sets one, and returns to it when cleared; a newer renewal replaces
// the open one (the partial unique index never sees two); a renewal past its end is shown but never
// carried; a deploy consumes the renewal it took, and a deploy that names its own exception cancels
// it; withdrawing says whether there was anything to withdraw. Seeds with unique ids through the
// service connection and cleans up by those ids.

import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getServiceDb } from "@/lib/db";
import { environmentPendingExceptions, jobs, orgExceptionPolicy, projectEnvironments, projects } from "@/lib/db/schema";
import { DEFAULT_EXCEPTION_CAP_HOURS } from "@/lib/evidence/exception-policy";
import {
	cancelPendingRenewal,
	readExceptionCapHours,
	readExceptionPolicy,
	readPendingRenewal,
	settlePendingRenewal,
	takePendingRenewal,
	writeExceptionPolicy,
	writePendingRenewal,
} from "@/lib/evidence/pending-exception";
import { describeIfDb } from "./db";

const ORG_ID = randomUUID();
const USER_ID = randomUUID();
const PROJECT_ID = randomUUID();
const ENV_ID = randomUUID();
const RENEWED_JOB = randomUUID();
const NEXT_DEPLOY = randomUUID();
const OWN_EXCEPTION_DEPLOY = randomUUID();
const DAY = 24 * 60 * 60 * 1000;

describeIfDb("pending exceptions and the exception limit", () => {
	beforeAll(async () => {
		const db = getServiceDb();
		await db.insert(projects).values({
			id: PROJECT_ID,
			user_id: USER_ID,
			org_id: ORG_ID,
			project_name: `it-renew-${PROJECT_ID.slice(0, 6)}`,
			region: "eu-west-1",
			iac_version: "1.11.4",
		});
		await db
			.insert(projectEnvironments)
			.values({
				id: ENV_ID,
				project_id: PROJECT_ID,
				user_id: USER_ID,
				org_id: ORG_ID,
				name: "prod",
				stage: "production",
				is_default: true,
			});
		const base = { user_id: USER_ID, org_id: ORG_ID, project_id: PROJECT_ID, environment_id: ENV_ID, config_snapshot: {} };
		await db.insert(jobs).values([
			{ ...base, id: RENEWED_JOB, job_type: "DEPLOY" },
			{ ...base, id: NEXT_DEPLOY, job_type: "DEPLOY" },
			{ ...base, id: OWN_EXCEPTION_DEPLOY, job_type: "DEPLOY" },
		]);
	});

	afterAll(async () => {
		const db = getServiceDb();
		await db.delete(orgExceptionPolicy).where(eq(orgExceptionPolicy.org_id, ORG_ID));
		await db.delete(jobs).where(inArray(jobs.id, [RENEWED_JOB, NEXT_DEPLOY, OWN_EXCEPTION_DEPLOY]));
		// Deleting the project cascades its environment and its renewals.
		await db.delete(projects).where(inArray(projects.id, [PROJECT_ID]));
	});

	describe("the limit", () => {
		it("reads the default until an owner sets one, and the default again once it is cleared", async () => {
			const db = getServiceDb();
			expect(await readExceptionCapHours(db, ORG_ID)).toBe(DEFAULT_EXCEPTION_CAP_HOURS);
			expect(await readExceptionPolicy(db, ORG_ID)).toEqual({
				maxHours: null,
				capHours: DEFAULT_EXCEPTION_CAP_HOURS,
				updatedAt: null,
			});

			await writeExceptionPolicy(db, ORG_ID, USER_ID, 720);
			expect(await readExceptionCapHours(db, ORG_ID)).toBe(720);
			const set = await readExceptionPolicy(db, ORG_ID);
			expect(set).toMatchObject({ maxHours: 720, capHours: 720 });
			expect(set.updatedAt).toEqual(expect.any(String));

			await writeExceptionPolicy(db, ORG_ID, USER_ID, null);
			expect(await readExceptionPolicy(db, ORG_ID)).toMatchObject({ maxHours: null, capHours: DEFAULT_EXCEPTION_CAP_HOURS });
		});
	});

	describe("a renewal", () => {
		const renewal = (expiry: Date, reason = "still migrating") => ({
			orgId: ORG_ID,
			projectId: PROJECT_ID,
			environmentId: ENV_ID,
			controls: ["KEYLESS-001"],
			reason,
			by: USER_ID,
			expiry,
			renewsJobId: RENEWED_JOB,
		});

		it("a newer renewal replaces the open one, and the next deploy consumes it", async () => {
			const db = getServiceDb();
			expect(await readPendingRenewal(db, ENV_ID)).toBeNull();
			const first = await writePendingRenewal(db, renewal(new Date(Date.now() + 3 * DAY), "first"));
			const second = await writePendingRenewal(db, renewal(new Date(Date.now() + 5 * DAY), "second"));
			const open = await readPendingRenewal(db, ENV_ID);
			expect(open).toMatchObject({ id: second.id, reason: "second", by: USER_ID, controls: ["KEYLESS-001"], renewsJobId: RENEWED_JOB });
			const [replaced] = await db.select().from(environmentPendingExceptions).where(eq(environmentPendingExceptions.id, first.id));
			expect(replaced?.cancelled_at).not.toBeNull();

			const taken = await takePendingRenewal(db, ENV_ID);
			expect(taken).toEqual({
				id: second.id,
				override: { controls: ["KEYLESS-001"], reason: "second", by: USER_ID, expiry: second.expiry },
			});
			await settlePendingRenewal(db, ENV_ID, NEXT_DEPLOY, { takenId: second.id });
			const [consumed] = await db.select().from(environmentPendingExceptions).where(eq(environmentPendingExceptions.id, second.id));
			expect(consumed?.consumed_job_id).toBe(NEXT_DEPLOY);
			expect(await readPendingRenewal(db, ENV_ID)).toBeNull();
			// Consumed is final: there is nothing left to withdraw.
			expect(await cancelPendingRenewal(db, ENV_ID, USER_ID, second.id)).toBe(false);
		});

		it("is shown once past its end, but never carried by a deploy", async () => {
			const db = getServiceDb();
			const ended = await writePendingRenewal(db, renewal(new Date(Date.now() - DAY), "ended"));
			expect((await readPendingRenewal(db, ENV_ID))?.id).toBe(ended.id);
			expect(await takePendingRenewal(db, ENV_ID)).toBeNull();
			expect(await cancelPendingRenewal(db, ENV_ID, USER_ID)).toBe(true);
		});

		it("a deploy that names its own exception cancels the waiting renewal", async () => {
			const db = getServiceDb();
			const waiting = await writePendingRenewal(db, renewal(new Date(Date.now() + DAY), "waiting"));
			await settlePendingRenewal(db, ENV_ID, OWN_EXCEPTION_DEPLOY, { supersededBy: USER_ID });
			const [row] = await db.select().from(environmentPendingExceptions).where(eq(environmentPendingExceptions.id, waiting.id));
			expect(row?.cancelled_at).not.toBeNull();
			expect(row?.consumed_job_id).toBeNull();
			expect(await readPendingRenewal(db, ENV_ID)).toBeNull();
		});

		it("withdrawing by id touches only that renewal, and says when there was nothing to withdraw", async () => {
			const db = getServiceDb();
			const open = await writePendingRenewal(db, renewal(new Date(Date.now() + DAY), "open"));
			expect(await cancelPendingRenewal(db, ENV_ID, USER_ID, randomUUID())).toBe(false);
			expect((await readPendingRenewal(db, ENV_ID))?.id).toBe(open.id);
			expect(await cancelPendingRenewal(db, ENV_ID, USER_ID, open.id)).toBe(true);
			expect(await cancelPendingRenewal(db, ENV_ID, USER_ID)).toBe(false);
		});
	});
});
