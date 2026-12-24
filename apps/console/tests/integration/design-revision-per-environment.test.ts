// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Integration: a design revision is counted PER ENVIRONMENT (lib/projects/design-revision.ts), against
// real Postgres, because the predicate is a JSONB read a stub cannot run.
//
// The bug it pins (agent-path QA, 2026-12-24): the revision was the project's latest design-write
// audit row, so a save to environment A moved environment B's revision. An agent that read B, then
// patched it after someone saved A, was answered `conflict` for a design nobody had changed, and the
// board called B's plan stale.

import { randomUUID } from "node:crypto";
import { desc, eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { getServiceDb } from "@/lib/db";
import { auditLog, projectEnvironments, projects } from "@/lib/db/schema";
import { designWritesOfEnvironment } from "@/lib/projects/design-revision";
import { defaultIfFirst, describeIfDb } from "./db";

const USER = randomUUID();
const ORG = randomUUID();
const db = getServiceDb();

describeIfDb("design revision per environment — real Postgres", () => {
	let projectId = "";
	let envA = "";
	let envB = "";

	/** An environment of the project named `name`. */
	async function seedEnv(name: string): Promise<string> {
		const [e] = await db
			.insert(projectEnvironments)
			.values({ project_id: projectId, user_id: USER, org_id: ORG, name, stage: "development", is_default: defaultIfFirst(projectId) })
			.returning({ id: projectEnvironments.id });
		return e.id;
	}

	/** Records one design-write audit row naming `environmentId` (none when null); answers its id. */
	async function save(action: "CREATED" | "UPDATED", environmentId: string | null): Promise<number> {
		const [row] = await db
			.insert(auditLog)
			.values({
				project_id: projectId,
				user_id: USER,
				action,
				changes: environmentId === null ? { project_name: "rev" } : { project_name: "rev", environment_id: environmentId },
			})
			.returning({ id: auditLog.id });
		return row.id;
	}

	/** The environment's revision, read with the predicate every reader uses. */
	async function revision(environmentId: string): Promise<number> {
		const [row] = await db
			.select({ id: auditLog.id })
			.from(auditLog)
			.where(designWritesOfEnvironment(projectId, environmentId))
			.orderBy(desc(auditLog.id))
			.limit(1);
		return row?.id ?? 0;
	}

	beforeAll(async () => {
		const [p] = await db
			.insert(projects)
			.values({ user_id: USER, org_id: ORG, project_name: `rev-${ORG.slice(0, 8)}`, region: "us-east-1", iac_version: "1.9.5" })
			.returning({ id: projects.id });
		projectId = p.id;
		envA = await seedEnv("a");
		envB = await seedEnv("b");
	});

	afterAll(async () => {
		await db.delete(projects).where(eq(projects.id, projectId)); // cascades the environments and audit rows
	});

	it("an environment never saved has revision 0", async () => {
		expect(await revision(envA)).toBe(0);
		expect(await revision(envB)).toBe(0);
	});

	it("a row that names no environment (written before it was recorded) counts for every environment", async () => {
		const legacy = await save("CREATED", null);
		expect(await revision(envA)).toBe(legacy);
		expect(await revision(envB)).toBe(legacy);
	});

	it("a save to A moves A's revision and leaves B's where it was", async () => {
		const before = await revision(envB);
		const savedA = await save("UPDATED", envA);
		expect(await revision(envA)).toBe(savedA);
		expect(await revision(envB)).toBe(before);
	});

	it("a save to B moves B's revision past A's, and A keeps its own", async () => {
		const aBefore = await revision(envA);
		const savedB = await save("UPDATED", envB);
		expect(await revision(envB)).toBe(savedB);
		expect(await revision(envA)).toBe(aBefore);
	});

	it("an audit row that is not a design write moves no revision", async () => {
		const a = await revision(envA);
		await db.insert(auditLog).values({ project_id: projectId, user_id: USER, action: "PROVISIONED", changes: { environment_id: envA } });
		expect(await revision(envA)).toBe(a);
	});
});
