// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Integration (IAC-P2c, #9062): the per-environment OpenTofu engine columns, against real Postgres
// (docs/design/iac-engine-selection.md §3.1 and §3.3).
//
//   · `engine_pin` and `engine_last_applied` hold one exact version or NULL; anything else is refused
//     by their CHECK constraints;
//   · `engine_last_applied_job_id` is SET NULL when its job goes, and the version stays;
//   · the migration's back-fill, run again here over seeded rows, sets the ratchet from each
//     environment's LATEST terminal state-writing job that recorded an engine — the signed receipt's
//     `tofu_version` first, `execution_metadata.iac_engine.ran` second — and leaves `engine_pin` alone.
//     It is executed from the migration file itself, so this test reads the statement that shipped.

import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { eq, inArray, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { getServiceDb } from "@/lib/db";
import { jobs, projectEnvironments, projects } from "@/lib/db/schema";
import { defaultIfFirst, describeIfDb, refusalText } from "./db";

const USER = randomUUID();
const ORG = randomUUID();
const db = getServiceDb();

const MIGRATIONS = resolve(__dirname, "../../lib/db/migrations");

/**
 * The back-fill statement of the migration that added `engine_last_applied`: the one statement in
 * that file that UPDATEs project_environments.
 */
function backfillStatement(): string {
	const file = readdirSync(MIGRATIONS)
		.filter((f) => f.endsWith(".sql"))
		.find((f) => readFileSync(resolve(MIGRATIONS, f), "utf8").includes('ADD COLUMN "engine_last_applied" text'));
	if (!file) throw new Error("no migration adds project_environments.engine_last_applied");
	const statements = readFileSync(resolve(MIGRATIONS, file), "utf8")
		.split("--> statement-breakpoint")
		.map((s) => s.trim())
		.filter((s) => /^(?:--[^\n]*\n\s*)*UPDATE "project_environments"/.test(s));
	if (statements.length !== 1) throw new Error(`expected one back-fill UPDATE in ${file}, found ${statements.length}`);
	return statements[0];
}

/** Thrown to roll the back-fill transaction back after its assertions ran. */
class RollBack extends Error {}

describeIfDb("environment engine columns — real Postgres", () => {
	let projectId = "";

	beforeAll(async () => {
		const [p] = await db
			.insert(projects)
			.values({ user_id: USER, org_id: ORG, project_name: `engine-${USER.slice(0, 8)}`, region: "us-east-1", iac_version: "1.13.11" })
			.returning({ id: projects.id });
		projectId = p.id;
	});

	afterAll(async () => {
		if (!projectId) return;
		await db.delete(jobs).where(eq(jobs.project_id, projectId));
		await db.delete(projects).where(eq(projects.id, projectId));
	});

	/** An environment of the test project named `name`. */
	async function seedEnv(name: string): Promise<string> {
		const [e] = await db
			.insert(projectEnvironments)
			.values({ project_id: projectId, user_id: USER, org_id: ORG, name, stage: "development", is_default: defaultIfFirst(projectId) })
			.returning({ id: projectEnvironments.id });
		return e.id;
	}

	/** A job of `env` with `metadata` as its execution_metadata, created `minutesAgo` minutes ago. */
	async function seedJob(
		env: string,
		jobType: "PLAN" | "DEPLOY" | "DESTROY" | "STATE_SURGERY",
		status: "QUEUED" | "SUCCESS" | "FAILED" | "CANCELLED",
		metadata: object | null,
		minutesAgo: number,
	): Promise<string> {
		const [j] = await db
			.insert(jobs)
			.values({
				user_id: USER,
				org_id: ORG,
				project_id: projectId,
				environment_id: env,
				job_type: jobType,
				status,
				config_snapshot: {},
				created_at: new Date(Date.now() - minutesAgo * 60_000),
			})
			.returning({ id: jobs.id });
		if (metadata !== null) {
			await db.execute(sql`UPDATE jobs SET execution_metadata = ${JSON.stringify(metadata)}::jsonb WHERE id = ${j.id}`);
		}
		return j.id;
	}

	/** execution_metadata carrying a signed receipt that recorded `tofu`. */
	const receipt = (tofu: string) => ({ verify_receipt: { receipt: { tofu_version: tofu }, algorithm: "ed25519" } });
	/** execution_metadata carrying only the unsigned engine record (IAC-P0a). */
	const ran = (tofu: string) => ({ iac_engine: { requested: "1.13.11", ran: tofu, source: "path" } });

	it("refuses a version that is not one exact OpenTofu release, in either column", async () => {
		const env = await seedEnv("checks");
		for (const bad of ["1.13", "v1.13.11", "1.13.11 ", "latest", "", "1.13.x"]) {
			for (const column of ["engine_pin", "engine_last_applied"] as const) {
				const text = await refusalText(() =>
					db
						.update(projectEnvironments)
						.set(column === "engine_pin" ? { engine_pin: bad } : { engine_last_applied: bad })
						.where(eq(projectEnvironments.id, env)),
				);
				expect(text).toContain(`project_environments_${column}_version`);
			}
		}
		for (const good of ["1.13.11", "1.9.0", "1.14.0-beta1", "1.12.0-rc.2"]) {
			await db
				.update(projectEnvironments)
				.set({ engine_pin: good, engine_last_applied: good })
				.where(eq(projectEnvironments.id, env));
		}
		await db
			.update(projectEnvironments)
			.set({ engine_pin: null, engine_last_applied: null })
			.where(eq(projectEnvironments.id, env));
	});

	it("keeps the version and drops only the evidence when the job behind the ratchet is deleted", async () => {
		const env = await seedEnv("evidence");
		const job = await seedJob(env, "DEPLOY", "SUCCESS", receipt("1.13.11"), 5);
		await db
			.update(projectEnvironments)
			.set({ engine_last_applied: "1.13.11", engine_last_applied_job_id: job })
			.where(eq(projectEnvironments.id, env));
		await db.delete(jobs).where(eq(jobs.id, job));
		const [row] = await db
			.select({ v: projectEnvironments.engine_last_applied, j: projectEnvironments.engine_last_applied_job_id })
			.from(projectEnvironments)
			.where(eq(projectEnvironments.id, env));
		expect(row).toEqual({ v: "1.13.11", j: null });
	});

	it("back-fills the ratchet from the latest terminal state-writing job that recorded an engine", async () => {
		// Latest wins by time, even when it FAILED: a part-way apply already wrote state.
		const latest = await seedEnv("latest");
		await seedJob(latest, "DEPLOY", "SUCCESS", receipt("1.9.0"), 60);
		const latestJob = await seedJob(latest, "DEPLOY", "FAILED", ran("1.13.11"), 30);
		// A queued deploy is not terminal, and a plan does not write state: neither counts.
		await seedJob(latest, "DEPLOY", "QUEUED", ran("1.13.12"), 1);
		await seedJob(latest, "PLAN", "SUCCESS", receipt("1.13.12"), 2);

		// The receipt's engine wins over the unsigned record on the same job.
		const both = await seedEnv("receipt-first");
		const bothJob = await seedJob(both, "DESTROY", "CANCELLED", { ...receipt("1.9.0"), ...ran("1.13.11") }, 20);
		// A newer state-writing job that recorded no engine does not hide the older one that did.
		await seedJob(both, "DEPLOY", "SUCCESS", null, 10);

		// Break-glass state surgery writes state too.
		const surgery = await seedEnv("surgery");
		const surgeryJob = await seedJob(surgery, "STATE_SURGERY", "SUCCESS", ran("1.13.10"), 15);

		// A recorded value that is not a version is skipped, not copied (the CHECK would refuse it).
		const garbage = await seedEnv("garbage");
		const garbageGood = await seedJob(garbage, "DEPLOY", "SUCCESS", ran("1.13.10"), 40);
		await seedJob(garbage, "DEPLOY", "SUCCESS", ran("unknown"), 5);

		// Only plans, or nothing at all: never applied.
		const planned = await seedEnv("planned");
		await seedJob(planned, "PLAN", "SUCCESS", receipt("1.13.11"), 5);
		const fresh = await seedEnv("fresh");

		const ids = [latest, both, surgery, garbage, planned, fresh];
		const statement = backfillStatement();

		let seen: Array<{ id: string; v: string | null; j: string | null; pin: string | null }> = [];
		await db
			.transaction(async (tx) => {
				await tx.execute(sql.raw(statement));
				seen = await tx
					.select({
						id: projectEnvironments.id,
						v: projectEnvironments.engine_last_applied,
						j: projectEnvironments.engine_last_applied_job_id,
						pin: projectEnvironments.engine_pin,
					})
					.from(projectEnvironments)
					.where(inArray(projectEnvironments.id, ids));
				// Rolled back: the statement reads every environment, and this suite must not move
				// another test file's rows.
				throw new RollBack();
			})
			.catch((err: unknown) => {
				if (!(err instanceof RollBack)) throw err;
			});

		const byId = new Map(seen.map((r) => [r.id, r]));
		expect(byId.get(latest)).toMatchObject({ v: "1.13.11", j: latestJob });
		expect(byId.get(both)).toMatchObject({ v: "1.9.0", j: bothJob });
		expect(byId.get(surgery)).toMatchObject({ v: "1.13.10", j: surgeryJob });
		expect(byId.get(garbage)).toMatchObject({ v: "1.13.10", j: garbageGood });
		expect(byId.get(planned)).toMatchObject({ v: null, j: null });
		expect(byId.get(fresh)).toMatchObject({ v: null, j: null });
		// The pin is never back-filled: projects.iac_version is not a pin.
		for (const id of ids) expect(byId.get(id)?.pin).toBeNull();
	});
});
