// SPDX-FileCopyrightText: 2027 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Integration (#10685): a service's exposure on project_services, against real Postgres.
//   (1) migration 0242's backfill marks public exactly the services whose (project, environment) has
//       a domain, leaves the rest private, and changes nothing when run a second time;
//   (2) a design save after the migration — the real delete (clearServicesKeepingExposure) and the
//       real writer (writeComponents), with a design that does not carry `public` — keeps a
//       backfilled service public and makes a new service private;
//   (3) the two CHECKs refuse a hostname that is not one DNS label and a hostname on a private service.

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { CreateProjectInput } from "@/app/server/actions/projects";
import { getServiceDb } from "@/lib/db";
import {
	projectCluster,
	projectDns,
	projectEnvironments,
	projectNetwork,
	projectRepositories,
	projectServices,
	projects,
} from "@/lib/db/schema";
import { clearServicesKeepingExposure } from "@/lib/projects/service-exposure";
import { writeComponents } from "@/lib/projects/write-components";
import { describeIfDb, refusalText } from "./db";

const ORG = randomUUID();
const USER = randomUUID();
const PROJ = randomUUID();
const WITH_DOMAIN = randomUUID();
const EMPTY_DOMAIN = randomUUID();
const NO_DNS = randomUUID();
const OTHER_PROJ = randomUUID();
const OTHER_ENV = randomUUID();

const image = { kind: "image" as const, image: "nginx:1.27" };

/** The backfill statement of migration 0242: its last statement, exactly as the migrator runs it. */
function backfillStatement(): string {
	const file = readFileSync(join(__dirname, "../../lib/db/migrations/0242_lonely_smasher.sql"), "utf8");
	const statements = file.split("--> statement-breakpoint");
	const last = statements[statements.length - 1] ?? "";
	if (!last.includes("UPDATE")) throw new Error("migration 0242 no longer ends in its backfill UPDATE");
	return last;
}

/** `public` of one service, by environment and name. */
async function isPublic(environmentId: string, name: string): Promise<boolean | undefined> {
	const [row] = await getServiceDb()
		.select({ public: projectServices.public })
		.from(projectServices)
		.where(and(eq(projectServices.environment_id, environmentId), eq(projectServices.name, name)));
	return row?.public;
}

describeIfDb("project_services — a service's exposure (public, hostname)", () => {
	beforeAll(async () => {
		const db = getServiceDb();
		for (const id of [PROJ, OTHER_PROJ]) {
			await db.insert(projects).values({ id, org_id: ORG, user_id: USER, project_name: `p-${id}`, region: "eu-central-1", iac_version: "1.0" });
		}
		await db.insert(projectEnvironments).values([
			{ id: WITH_DOMAIN, project_id: PROJ, user_id: USER, name: "production", is_default: true },
			{ id: EMPTY_DOMAIN, project_id: PROJ, user_id: USER, name: "staging" },
			{ id: NO_DNS, project_id: PROJ, user_id: USER, name: "dev" },
			{ id: OTHER_ENV, project_id: OTHER_PROJ, user_id: USER, name: "production", is_default: true },
		]);
		await db.insert(projectDns).values([
			{ project_id: PROJ, environment_id: WITH_DOMAIN, domain_name: "example.com" },
			{ project_id: PROJ, environment_id: EMPTY_DOMAIN, domain_name: "" },
		]);
		await db.insert(projectServices).values([
			{ project_id: PROJ, environment_id: WITH_DOMAIN, name: "web", source: image },
			{ project_id: PROJ, environment_id: EMPTY_DOMAIN, name: "web", source: image },
			{ project_id: PROJ, environment_id: NO_DNS, name: "web", source: image },
			// Another project with no domain: the join is per project, not per environment name.
			{ project_id: OTHER_PROJ, environment_id: OTHER_ENV, name: "web", source: image },
		]);
	});

	afterAll(async () => {
		const db = getServiceDb();
		await db.delete(projects).where(eq(projects.id, PROJ));
		await db.delete(projects).where(eq(projects.id, OTHER_PROJ));
	});

	it("a new row is private with no hostname", async () => {
		const [row] = await getServiceDb()
			.select({ public: projectServices.public, hostname: projectServices.hostname })
			.from(projectServices)
			.where(eq(projectServices.environment_id, NO_DNS));
		expect(row).toEqual({ public: false, hostname: null });
	});

	it("the backfill marks public only the services whose environment has a domain, and is idempotent", async () => {
		const statement = backfillStatement();
		await getServiceDb().execute(sql.raw(statement));
		const after = [await isPublic(WITH_DOMAIN, "web"), await isPublic(EMPTY_DOMAIN, "web"), await isPublic(NO_DNS, "web"), await isPublic(OTHER_ENV, "web")];
		expect(after).toEqual([true, false, false, false]);

		await getServiceDb().execute(sql.raw(statement));
		expect([await isPublic(WITH_DOMAIN, "web"), await isPublic(EMPTY_DOMAIN, "web"), await isPublic(NO_DNS, "web"), await isPublic(OTHER_ENV, "web")]).toEqual(after);
	});

	it("a design save after the migration keeps a backfilled service public and makes a new one private", async () => {
		await getServiceDb().execute(sql.raw(backfillStatement()));
		expect(await isPublic(WITH_DOMAIN, "web")).toBe(true);

		// The design as a save carries it: no `public`, no `hostname` (the design read leaves them out).
		const design: CreateProjectInput = {
			project: { project_name: `p-${PROJ}`, environment_stage: "production", region: "eu-central-1", iac_version: "1.0" },
			network: { provision_network: true, cidr_block: "10.0.0.0/16" },
			cluster: { cluster_version: "1.32", instance_types: ["t3.medium"], node_min_size: 2, node_max_size: 5, node_desired_size: 2 },
			dns: { enabled: true, domain_name: "example.com" },
			repositories: {},
			services: [
				{ name: "web", source: image },
				{ name: "api", source: image },
			],
		};
		await getServiceDb().transaction(async (tx) => {
			// The rest of the save's delete half, for the singleton rows this environment holds.
			for (const table of [projectNetwork, projectCluster, projectDns, projectRepositories]) {
				await tx.delete(table).where(and(eq(table.project_id, PROJ), eq(table.environment_id, WITH_DOMAIN)));
			}
			const prior = await clearServicesKeepingExposure(tx, PROJ, WITH_DOMAIN);
			await writeComponents(tx, PROJ, WITH_DOMAIN, design, prior);
		});

		expect(await isPublic(WITH_DOMAIN, "web")).toBe(true);
		expect(await isPublic(WITH_DOMAIN, "api")).toBe(false);
	});

	/** Runs one UPDATE that must be refused, and returns Postgres's text for the constraint match. */
	const refused = (environmentId: string, set: ReturnType<typeof sql>) =>
		refusalText(() =>
			getServiceDb().execute(sql`UPDATE project_services SET ${set} WHERE environment_id = ${environmentId} AND name = 'web'`),
		);

	it.each([
		["a hostname with a dot", sql`public = true, hostname = 'a.b'`, "project_services_hostname_label"],
		["a hostname in capitals", sql`public = true, hostname = 'Shop'`, "project_services_hostname_label"],
		["a hostname starting with a hyphen", sql`public = true, hostname = '-shop'`, "project_services_hostname_label"],
		["a hostname of 64 characters", sql`public = true, hostname = ${"a".repeat(64)}`, "project_services_hostname_label"],
		["a hostname on a private service", sql`public = false, hostname = 'shop'`, "project_services_hostname_public_only"],
	])("refuses %s", async (_label, set, constraint) => {
		expect(await refused(NO_DNS, set)).toContain(constraint);
	});

	it("admits a hostname on a public service", async () => {
		await getServiceDb().execute(sql`UPDATE project_services SET public = true, hostname = 'shop' WHERE environment_id = ${NO_DNS} AND name = 'web'`);
		const [row] = await getServiceDb()
			.select({ public: projectServices.public, hostname: projectServices.hostname })
			.from(projectServices)
			.where(eq(projectServices.environment_id, NO_DNS));
		expect(row).toEqual({ public: true, hostname: "shop" });
	});
});
