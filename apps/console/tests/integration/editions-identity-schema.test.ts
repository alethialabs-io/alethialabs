// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Integration: the editions wave's one migration (EDN-S3, #6891; spec editions-identity-schema.md
// §3, §8, §10) and its row security, against real Postgres.
//
// Nothing reads or writes these tables yet (E5–E9 do), so this file is what holds the seam to what it
// says:
//   1. the catalog — RLS ENABLEd and NO policy on every new table;
//   2. the app role — it can read none of them (spec §10). Needs a distinct `alethia_app` connection
//      (ALETHIA_APP_DATABASE_URL): the migration role is BYPASSRLS, so an isolation assertion run
//      through it passes by construction;
//   3. the constraints a later lane leans on — the policy's ranges, a mapping's one source and one
//      target, an audit destination's secret by kind, the cascade from `organization`;
//   4. authz_activity_log.xact_id — a new row is stamped with its transaction's id.

import { randomUUID } from "node:crypto";
import { eq, inArray, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import { getServiceDb, withScope } from "@/lib/db";
import {
	auditStreamDestination,
	authzActivityLog,
	idpGroupMapping,
	orgSignInPolicy,
	organization,
} from "@/lib/db/schema";
import { APP_ROLE_DISTINCT, describeIfDb, errorText, purgeAuthzActivityLog, refusalText } from "./db";

const ORG = randomUUID();

/** Every table the migration adds; all are service-role only (spec §9.1 Q2). */
const SERVICE_ONLY = [
	"org_sign_in_policy",
	"user_second_factor",
	"idp_claim_group",
	"idp_claim_group_member",
	"idp_claim_value_seen",
	"idp_group_mapping",
	"idp_managed_member_role",
	"audit_stream_destination",
	"passkey",
	"scim_managed_connection",
	"scim_managed_credential",
	"scim_managed_connection_event",
	"scim_connection_binding",
	"scim_identity_tombstone",
	"scim_subject",
	"scim_user",
	"scim_projection_grant",
	"scim_group",
	"scim_group_member",
	// EDN-E7-UI (#8652 Q1): a connection's name and auth mode.
	"scim_connection_profile",
];

const rlsRows = z.array(z.object({ name: z.string(), rls: z.boolean() }));
const policyRows = z.array(z.object({ tbl: z.string(), name: z.string() }));
const defaultRows = z.array(z.object({ expr: z.string().nullable() }));

/** A sealed-secret envelope of the right shape; never opened here. */
const ENVELOPE = { v: 1, kid: "k1", iv: "aXY=", tag: "dGFn", data: "ZGF0YQ==" };

describeIfDb("editions identity schema and row security (EDN-S3)", () => {
	beforeAll(async () => {
		await getServiceDb().insert(organization).values({ id: ORG, name: `it-edn-s3-${ORG.slice(0, 8)}` });
	});

	afterAll(async () => {
		await purgeAuthzActivityLog(eq(authzActivityLog.org_id, ORG));
		await getServiceDb().delete(organization).where(inArray(organization.id, [ORG]));
	});

	// ── 1. The catalog ─────────────────────────────────────────────────────────────────────────

	it("enables RLS on every new table and gives none of them a policy", async () => {
		const tables = sql.join(SERVICE_ONLY.map((t) => sql`${t}`), sql`, `);
		const db = getServiceDb();
		const rls = rlsRows.parse(
			await db.execute(sql`
				select relname as name, relrowsecurity as rls from pg_class
				 where relnamespace = 'public'::regnamespace and relkind = 'r' and relname in (${tables})
			`),
		);
		expect(rls.map((r) => r.name).sort()).toEqual([...SERVICE_ONLY].sort());
		expect(rls.filter((r) => !r.rls).map((r) => r.name)).toEqual([]);
		const policies = policyRows.parse(
			await db.execute(sql`
				select c.relname as tbl, p.polname as name from pg_policy p join pg_class c on c.oid = p.polrelid
				 where c.relnamespace = 'public'::regnamespace and c.relname in (${tables})
			`),
		);
		expect(policies).toEqual([]);
	});

	// ── 2. The app role ────────────────────────────────────────────────────────────────────────

	it.skipIf(!APP_ROLE_DISTINCT)("gives the app role no access to any of them", async () => {
		const notDenied: string[] = [];
		for (const table of SERVICE_ONLY) {
			try {
				await withScope({ ownerId: ORG, orgId: ORG }, (tx) => tx.execute(sql`select 1 from ${sql.identifier(table)} limit 1`));
				notDenied.push(`${table}: readable`);
			} catch (err) {
				const text = errorText(err);
				if (!/permission denied/.test(text)) notDenied.push(`${table}: ${text}`);
			}
		}
		expect(notDenied).toEqual([]);
	});

	// ── 3. The constraints ─────────────────────────────────────────────────────────────────────

	it("keeps the session lifetimes inside their bounds", async () => {
		const db = getServiceDb();
		expect(
			await refusalText(() => db.insert(orgSignInPolicy).values({ org_id: ORG, session_max_age_minutes: 59 })),
		).toMatch(/org_sign_in_policy_session_max_age_range/);
		expect(
			await refusalText(() => db.insert(orgSignInPolicy).values({ org_id: ORG, session_idle_minutes: 10081 })),
		).toMatch(/org_sign_in_policy_session_idle_range/);
		const [row] = await db.insert(orgSignInPolicy).values({ org_id: ORG }).returning();
		expect(row).toMatchObject({ sso_enforced: false, jit_provisioning: true, group_source: "none", group_claim: "groups" });
		expect(row.session_max_age_minutes).toBeNull();
	});

	it("maps exactly one group to exactly one target, never to owner", async () => {
		const db = getServiceDb();
		expect(
			await refusalText(() => db.insert(idpGroupMapping).values({ org_id: ORG, member_role: "admin" })),
		).toMatch(/idp_group_mapping_one_source/);
		expect(
			await refusalText(() => db.insert(idpGroupMapping).values({ org_id: ORG, scim_group_id: randomUUID() })),
		).toMatch(/idp_group_mapping_one_target/);
		expect(
			await refusalText(() =>
				db.execute(
					sql`insert into idp_group_mapping (org_id, scim_group_id, member_role) values (${ORG}, ${randomUUID()}, 'owner')`,
				),
			),
		).toMatch(/idp_group_mapping_member_role_known/);
		const group = randomUUID();
		await db.insert(idpGroupMapping).values({ org_id: ORG, scim_group_id: group, member_role: "member" });
		expect(
			await refusalText(() => db.insert(idpGroupMapping).values({ org_id: ORG, scim_group_id: group, member_role: "member" })),
		).toMatch(/idp_group_mapping_scim_role_uniq/);
	});

	it("stores a secret for every destination kind but keyless S3, and keeps the config's kind the row's", async () => {
		const db = getServiceDb();
		const webhook = { kind: "webhook", url: "https://siem.example.com/in", format: "ndjson" } as const;
		expect(
			await refusalText(() =>
				db.insert(auditStreamDestination).values({ org_id: ORG, name: "siem", kind: "webhook", config: webhook }),
			),
		).toMatch(/audit_stream_destination_secret_by_kind/);
		const s3 = { kind: "s3", bucket: "audit", region: "eu-central-1", role_arn: "arn:aws:iam::123456789012:role/audit" } as const;
		expect(
			await refusalText(() =>
				db.insert(auditStreamDestination).values({ org_id: ORG, name: "lake", kind: "s3", config: s3, secret: ENVELOPE }),
			),
		).toMatch(/audit_stream_destination_secret_by_kind/);
		expect(
			await refusalText(() =>
				db.insert(auditStreamDestination).values({ org_id: ORG, name: "lake", kind: "datadog", config: s3, secret: ENVELOPE }),
			),
		).toMatch(/audit_stream_destination_config_kind/);
		const [row] = await db
			.insert(auditStreamDestination)
			.values({ org_id: ORG, name: "siem", kind: "webhook", config: webhook, secret: ENVELOPE })
			.returning();
		expect(row).toMatchObject({ enabled: true, state: "active", consecutive_failures: 0, cursor_xact_id: null });
	});

	// ── 4. authz_activity_log.xact_id ──────────────────────────────────────────────────────────

	it("stamps a new activity row with its transaction's id, through a default set outside the migration", async () => {
		const db = getServiceDb();
		const expr = defaultRows.parse(
			await db.execute(sql`
				select pg_get_expr(d.adbin, d.adrelid) as expr from pg_attrdef d
				  join pg_attribute a on a.attrelid = d.adrelid and a.attnum = d.adnum
				 where d.adrelid = 'public.authz_activity_log'::regclass and a.attname = 'xact_id'
			`),
		);
		expect(expr.map((r) => r.expr ?? "").join("")).toMatch(/pg_current_xact_id/);
		const [row] = await db
			.insert(authzActivityLog)
			.values({ org_id: ORG, actor_id: ORG, action: "test", resource_type: "org", decision: true })
			.returning({ xact_id: authzActivityLog.xact_id });
		expect(row.xact_id).not.toBeNull();
		expect(row.xact_id).toBeGreaterThan(0);
	});

	// Last: removes the org, and with it every row above.
	it("removes an org's identity configuration with the org", async () => {
		const db = getServiceDb();
		await db.delete(organization).where(eq(organization.id, ORG));
		const left = await Promise.all([
			db.select({ id: orgSignInPolicy.org_id }).from(orgSignInPolicy).where(eq(orgSignInPolicy.org_id, ORG)),
			db.select({ id: idpGroupMapping.id }).from(idpGroupMapping).where(eq(idpGroupMapping.org_id, ORG)),
			db.select({ id: auditStreamDestination.id }).from(auditStreamDestination).where(eq(auditStreamDestination.org_id, ORG)),
		]);
		expect(left.flat()).toEqual([]);
	});
});
