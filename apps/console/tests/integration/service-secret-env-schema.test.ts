// SPDX-FileCopyrightText: 2027 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Integration: the secret environment variable table (GP-D1-07, #10684) and its row security, against
// real Postgres.
//
// Nothing writes these rows yet; the write-only action and the design read come in the feature PR. So
// this file is what holds the schema to what lib/db/schema/service-secret-env.ts and its
// programmables.sql block say:
//   1. the catalog: RLS on, and one policy, org-bounded for every command;
//   2. the reference: computed by the database under the row's own environment and service, whatever
//      a writer sends, so it can never point at another environment's or another org's secret;
//   3. tenancy: the org is the project's, the environment must be one of the project's, and the service
//      must exist in it;
//   4. history: identity immutable, times stamped by the database, a version never cleared, a writer
//      recorded only with a new version;
//   5. keyed by name: deleting and re-inserting the service row leaves the variable in place;
//   6. the app role: its own org reads and writes, and another org can neither see, insert, update nor
//      delete a row, nor point one at a foreign project or environment.

import { createHash, randomUUID } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import { getServiceDb, withScope } from "@/lib/db";
import { projectEnvironments, projectServices, projects, serviceSecretEnv } from "@/lib/db/schema";
import { APP_ROLE_DISTINCT, describeIfDb, errorText, refusalText } from "./db";

// Community tenancy: orgId === userId (personal org).
const ORG_A = randomUUID();
const ORG_B = randomUUID();
const image = { kind: "image" as const, image: "nginx:1.27" };

const rlsRows = z.array(z.object({ name: z.string(), rls: z.boolean() }));
const policyRows = z.array(z.object({ name: z.string(), cmd: z.string() }));

const projectIds: string[] = [];

interface Seeded {
	org: string;
	projectId: string;
	environmentId: string;
}

type SecretEnvInsert = typeof serviceSecretEnv.$inferInsert;

/** Seeds a project of `org` with one environment and a service named `web` in it. */
async function seedProject(org: string): Promise<Seeded> {
	const db = getServiceDb();
	const [p] = await db
		.insert(projects)
		.values({ user_id: org, org_id: org, project_name: `it-sse-${randomUUID().slice(0, 8)}`, region: "eu-central-1", iac_version: "1.9.5" })
		.returning({ id: projects.id });
	projectIds.push(p.id);
	const [e] = await db
		.insert(projectEnvironments)
		.values({ project_id: p.id, user_id: org, name: "production", stage: "production", status: "DRAFT", is_default: true })
		.returning({ id: projectEnvironments.id });
	await db.insert(projectServices).values({ project_id: p.id, environment_id: e.id, name: "web", source: image });
	return { org, projectId: p.id, environmentId: e.id };
}

/** A declared, not yet set, variable on `web`, declared by the org's person; `over` overrides. */
function variable(target: Seeded, envName: string, over: Partial<SecretEnvInsert> = {}): SecretEnvInsert {
	return {
		project_id: target.projectId,
		environment_id: target.environmentId,
		service_name: "web",
		env_name: envName,
		store: "aws_secrets_manager",
		actor_kind: "person",
		actor_id: target.org,
		via: "console",
		...over,
	};
}

/** The columns of a write of the value: the store's version id and who wrote it. */
function written(version: string, actor: string): Partial<SecretEnvInsert> {
	return { version, set_actor_kind: "person", set_actor_id: actor, set_via: "console" };
}

/** Seeds one variable through the service role. */
async function seed(row: SecretEnvInsert) {
	const [r] = await getServiceDb().insert(serviceSecretEnv).values(row).returning();
	return r;
}

/** Updates one variable through the service role and returns the row. */
async function update(id: string, set: Partial<SecretEnvInsert>) {
	const [r] = await getServiceDb().update(serviceSecretEnv).set(set).where(eq(serviceSecretEnv.id, id)).returning();
	return r;
}

/** md5 hex, the path token the database uses for a service and (on Key Vault) a variable name. */
function md5(s: string): string {
	return createHash("md5").update(s).digest("hex");
}

describeIfDb("secret environment variable table and row security (GP-D1-07)", () => {
	let a: Seeded;
	let b: Seeded;

	beforeAll(async () => {
		a = await seedProject(ORG_A);
		b = await seedProject(ORG_B);
	});

	afterAll(async () => {
		if (projectIds.length > 0) await getServiceDb().delete(projects).where(inArray(projects.id, projectIds));
	});

	// ── 1. The catalog ─────────────────────────────────────────────────────────────────────────

	it("enables RLS with one policy for every command, bounded by org in both directions", async () => {
		const db = getServiceDb();
		const rls = rlsRows.parse(
			await db.execute(
				sql`select relname as name, relrowsecurity as rls from pg_class where relnamespace = 'public'::regnamespace and relname = 'service_secret_env'`,
			),
		);
		expect(rls).toEqual([{ name: "service_secret_env", rls: true }]);
		const policies = policyRows.parse(
			await db.execute(sql`
				select p.polname as name, p.polcmd::text as cmd from pg_policy p
				  join pg_class c on c.oid = p.polrelid
				 where c.relnamespace = 'public'::regnamespace and c.relname = 'service_secret_env'
			`),
		);
		expect(policies.map((r) => `${r.name}:${r.cmd}`)).toEqual(["owner_all:*"]);
		const bounds = z
			.array(z.object({ using: z.string(), check: z.string() }))
			.parse(
				await db.execute(sql`
					select pg_get_expr(p.polqual, p.polrelid) as using, pg_get_expr(p.polwithcheck, p.polrelid) as check
					  from pg_policy p join pg_class c on c.oid = p.polrelid
					 where c.relnamespace = 'public'::regnamespace and c.relname = 'service_secret_env'
				`),
			);
		expect(bounds).toHaveLength(1);
		for (const expr of [bounds[0].using, bounds[0].check]) {
			expect(expr).toMatch(/org_id = \(current_setting\('app\.current_org'::text, true\)\)::uuid/);
			expect(expr).toMatch(/org_id = \(current_setting\('app\.current_owner'::text, true\)\)::uuid/);
		}
	});

	it("has no column that could hold a value or a hash of one", async () => {
		const cols = z
			.array(z.object({ name: z.string() }))
			.parse(
				await getServiceDb().execute(
					sql`select column_name as name from information_schema.columns where table_schema = 'public' and table_name = 'service_secret_env'`,
				),
			)
			.map((c) => c.name);
		expect(cols.filter((c) => /value|hash|digest|plain|cipher|secret$/.test(c))).toEqual([]);
	});

	// ── 2. The reference ───────────────────────────────────────────────────────────────────────

	it("computes the reference under the row's own environment and service, per store", async () => {
		const aws = await seed(variable(a, "STRIPE_KEY"));
		expect(aws.ref).toBe(`alethia/${a.environmentId}/${md5("web")}/STRIPE_KEY`);
		const vault = await seed(variable(a, "VAULT_KEY", { store: "vault" }));
		expect(vault.ref).toBe(`alethia/${a.environmentId}/${md5("web")}/VAULT_KEY`);
		const kv = await seed(variable(a, "KV_KEY", { store: "azure_key_vault" }));
		expect(kv.ref).toBe(`alethia-${a.environmentId.replaceAll("-", "")}-${md5("web")}-${md5("KV_KEY")}`);
		// Key Vault's rules: letters, digits and hyphens, at most 127 characters.
		expect(kv.ref).toMatch(/^[0-9A-Za-z-]{1,127}$/);
	});

	it("refuses a reference written by anyone, so a row cannot point at another environment's path", async () => {
		const foreign = `alethia/${b.environmentId}/${md5("web")}/STRIPE_KEY`;
		expect(await refusalText(() => getServiceDb().execute(sql`
			insert into service_secret_env (project_id, environment_id, service_name, env_name, store, ref, actor_kind, actor_id, via)
			values (${a.projectId}, ${a.environmentId}, 'web', 'REF_WRITE', 'aws_secrets_manager', ${foreign}, 'person', ${ORG_A}, 'console')
		`))).toMatch(/generated column|cannot insert/i);
		const row = await seed(variable(a, "REF_UPDATE"));
		expect(
			await refusalText(() => getServiceDb().execute(sql`update service_secret_env set ref = ${foreign} where id = ${row.id}`)),
		).toMatch(/generated column|can only be updated to DEFAULT/i);
	});

	it("refuses a variable name outside the environment-variable grammar", async () => {
		for (const envName of ["", "1KEY", "KEY-NAME", "KEY NAME", "sk_live_abc/def", "K".repeat(256)]) {
			expect(await refusalText(() => seed(variable(a, envName)))).toMatch(/service_secret_env_env_name/);
		}
	});

	it("refuses a version that is not an opaque store id, and a store outside the list", async () => {
		expect(await refusalText(() => seed(variable(a, "BAD_VERSION", written("not a version!", ORG_A))))).toMatch(/service_secret_env_version/);
		expect(await refusalText(() => getServiceDb().execute(sql`
			insert into service_secret_env (project_id, environment_id, service_name, env_name, store, actor_kind, actor_id, via)
			values (${a.projectId}, ${a.environmentId}, 'web', 'BAD_STORE', 'gcp_secret_manager', 'person', ${ORG_A}, 'console')
		`))).toMatch(/service_secret_env_store/);
	});

	// ── 3. Tenancy ─────────────────────────────────────────────────────────────────────────────

	it("derives the org from the project, over whatever the writer names", async () => {
		const row = await seed(variable(a, "ORG_DERIVED", { org_id: ORG_B }));
		expect(row.org_id).toBe(ORG_A);
	});

	it("binds the environment to the project and requires the service to exist there", async () => {
		expect(await refusalText(() => seed(variable(a, "OTHER_ENV", { environment_id: b.environmentId })))).toMatch(
			/is not an environment of project/,
		);
		expect(await refusalText(() => seed(variable(a, "NO_SERVICE", { service_name: "api" })))).toMatch(/has no service of that name/);
	});

	it("follows a project that changes org", async () => {
		const c = await seedProject(ORG_A);
		const row = await seed(variable(c, "MOVES"));
		await getServiceDb().update(projects).set({ org_id: ORG_B, user_id: ORG_B }).where(eq(projects.id, c.projectId));
		const [after] = await getServiceDb().select({ org_id: serviceSecretEnv.org_id }).from(serviceSecretEnv).where(eq(serviceSecretEnv.id, row.id));
		expect(after.org_id).toBe(ORG_B);
	});

	it("allows one row per variable per service per environment", async () => {
		await seed(variable(a, "ONCE"));
		expect(await refusalText(() => seed(variable(a, "ONCE")))).toMatch(/uq_service_secret_env_variable/);
	});

	// ── 4. History ─────────────────────────────────────────────────────────────────────────────

	it("stamps the times itself: first set, then rotated, never taken from the writer", async () => {
		const past = new Date("2020-01-01T00:00:00Z");
		const declared = await seed(variable(a, "ROTATES", { first_set_at: past, rotated_at: past }));
		expect(declared.first_set_at).toBeNull();
		expect(declared.rotated_at).toBeNull();

		const first = await update(declared.id, { ...written("v1", ORG_A), first_set_at: past });
		expect(first.version).toBe("v1");
		expect(first.first_set_at?.getTime()).toBeGreaterThan(past.getTime());
		expect(first.rotated_at).toBeNull();

		const second = await update(declared.id, { ...written("v2", ORG_A), rotated_at: past });
		expect(second.first_set_at?.getTime()).toBe(first.first_set_at?.getTime());
		expect(second.rotated_at?.getTime()).toBeGreaterThanOrEqual(first.first_set_at?.getTime() ?? 0);

		const same = await update(declared.id, { first_set_at: past, rotated_at: past });
		expect(same.first_set_at?.getTime()).toBe(second.first_set_at?.getTime());
		expect(same.rotated_at?.getTime()).toBe(second.rotated_at?.getTime());
	});

	it("stamps the first-set time when a variable is declared and set at once", async () => {
		const row = await seed(variable(a, "AT_ONCE", written("3", ORG_A)));
		expect(row.first_set_at).not.toBeNull();
		expect(row.rotated_at).toBeNull();
	});

	it("requires a writer with every version, and records a writer only with a new version", async () => {
		expect(await refusalText(() => seed(variable(a, "NO_WRITER", { version: "v1" })))).toMatch(/service_secret_env_set_together/);
		const row = await seed(variable(a, "WRITER", written("v1", ORG_A)));
		expect(await refusalText(() => update(row.id, { set_actor_id: ORG_B }))).toMatch(/records a writer only with a new version/);
	});

	it("keeps the identity immutable and never clears a version", async () => {
		const row = await seed(variable(a, "FIXED", written("v1", ORG_A)));
		expect(await refusalText(() => update(row.id, { env_name: "OTHER" }))).toMatch(/keeps its service, name and store/);
		expect(await refusalText(() => update(row.id, { service_name: "api" }))).toMatch(/keeps its service, name and store/);
		expect(await refusalText(() => update(row.id, { store: "vault" }))).toMatch(/keeps its service, name and store/);
		expect(await refusalText(() => update(row.id, { actor_id: ORG_B }))).toMatch(/keeps its service, name and store/);
		expect(await refusalText(() => update(row.id, { environment_id: b.environmentId }))).toMatch(/keeps its service, name and store/);
		expect(
			await refusalText(() => update(row.id, { version: null, set_actor_kind: null, set_actor_id: null, set_via: null })),
		).toMatch(/keeps its version once set/);
	});

	// ── 5. Keyed by name ───────────────────────────────────────────────────────────────────────

	it("survives the save's delete and re-insert of the service row", async () => {
		const c = await seedProject(ORG_A);
		const row = await seed(variable(c, "SURVIVES", written("v1", ORG_A)));
		const db = getServiceDb();
		await db.delete(projectServices).where(and(eq(projectServices.project_id, c.projectId), eq(projectServices.environment_id, c.environmentId)));
		await db.insert(projectServices).values({ project_id: c.projectId, environment_id: c.environmentId, name: "web", source: image });
		const [after] = await db.select().from(serviceSecretEnv).where(eq(serviceSecretEnv.id, row.id));
		expect(after.version).toBe("v1");
		expect(after.ref).toBe(row.ref);
	});

	it("goes with its environment", async () => {
		const c = await seedProject(ORG_A);
		const row = await seed(variable(c, "CASCADES"));
		await getServiceDb().delete(projectEnvironments).where(eq(projectEnvironments.id, c.environmentId));
		expect(await getServiceDb().select({ id: serviceSecretEnv.id }).from(serviceSecretEnv).where(eq(serviceSecretEnv.id, row.id))).toEqual([]);
	});

	// ── 6. The app role ────────────────────────────────────────────────────────────────────────

	it.skipIf(!APP_ROLE_DISTINCT)("lets the org's own scope declare, set and delete a variable", async () => {
		const scope = { ownerId: ORG_A, orgId: ORG_A };
		const [row] = await withScope(scope, (tx) => tx.insert(serviceSecretEnv).values(variable(a, "OWN_SCOPE")).returning());
		expect(row.org_id).toBe(ORG_A);
		const [set] = await withScope(scope, (tx) =>
			tx.update(serviceSecretEnv).set(written("v1", ORG_A)).where(eq(serviceSecretEnv.id, row.id)).returning(),
		);
		expect(set.version).toBe("v1");
		const gone = await withScope(scope, (tx) => tx.delete(serviceSecretEnv).where(eq(serviceSecretEnv.id, row.id)).returning());
		expect(gone).toHaveLength(1);
	});

	it.skipIf(!APP_ROLE_DISTINCT)("gives another org no read, insert, update or delete, and no foreign target", async () => {
		const target = await seed(variable(a, "OTHER_ORG", written("v1", ORG_A)));
		const scopeB = { ownerId: ORG_B, orgId: ORG_B };

		const read = await withScope(scopeB, (tx) => tx.select({ id: serviceSecretEnv.id }).from(serviceSecretEnv).where(eq(serviceSecretEnv.id, target.id)));
		expect(read).toEqual([]);

		// UPDATE and DELETE see no foreign row: nothing is touched.
		const updated = await withScope(scopeB, (tx) =>
			tx.update(serviceSecretEnv).set(written("v2", ORG_B)).where(eq(serviceSecretEnv.id, target.id)).returning(),
		);
		expect(updated).toEqual([]);
		const deleted = await withScope(scopeB, (tx) => tx.delete(serviceSecretEnv).where(eq(serviceSecretEnv.id, target.id)).returning());
		expect(deleted).toEqual([]);
		const [still] = await getServiceDb().select().from(serviceSecretEnv).where(eq(serviceSecretEnv.id, target.id));
		expect(still.version).toBe("v1");

		// INSERT naming org A's project and environment arrives carrying org A and is refused by the policy.
		let text = "";
		try {
			await withScope(scopeB, (tx) => tx.insert(serviceSecretEnv).values(variable(a, "INTRUDER", { org_id: ORG_B })));
		} catch (err) {
			text = errorText(err);
		}
		expect(text).toMatch(/row-level security/);

		// The same refusal whether or not the named service or environment exists there, so a foreign
		// insert learns nothing about another org's design.
		for (const over of [{ service_name: "no-such-service" }, { environment_id: b.environmentId }]) {
			text = "";
			try {
				await withScope(scopeB, (tx) => tx.insert(serviceSecretEnv).values(variable(a, "PROBE", over)));
			} catch (err) {
				text = errorText(err);
			}
			expect(text).toMatch(/row-level security/);
			expect(text).not.toMatch(/has no service|is not an environment/);
		}

		// Its own project pointed at org A's environment is refused by the bind trigger.
		text = "";
		try {
			await withScope(scopeB, (tx) => tx.insert(serviceSecretEnv).values(variable(b, "CROSS_ENV", { environment_id: a.environmentId })));
		} catch (err) {
			text = errorText(err);
		}
		expect(text).toMatch(/is not an environment of project/);
	});
});
