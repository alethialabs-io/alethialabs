// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Integration: the operator read role (`alethia_readonly`) and its `ops_readonly` views
// (lib/db/programmables.sql). Real Postgres, asked rather than read from the schema file:
//   1. the role is not privileged and cannot sign in unless the migrate runner gave it a password;
//   2. it reads the `ops_readonly` views — across organizations, which is what an audit needs;
//   3. it reads nothing in `public` and writes nowhere;
//   4. the trust view exposes the public identifiers of a connection and never its credentials blob.
// Role switches happen inside a service-role transaction that is always rolled back.

import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { expect, it } from "vitest";
import { z } from "zod";
import { getServiceDb, type Tx } from "@/lib/db";
import { cloudIdentities } from "@/lib/db/schema";
import { describeIfDb, refusalText } from "./db";

const ORG_A = randomUUID();
const ORG_B = randomUUID();
const ROLE_ARN = `arn:aws:iam::123456789012:role/it-readonly-${randomUUID().slice(0, 8)}`;

/** Thrown to roll a test transaction back. */
class Rollback extends Error {}

/** Runs `fn` in a service-role transaction that is always rolled back. */
async function inRolledBackTx(fn: (tx: Tx) => Promise<void>): Promise<void> {
	try {
		await getServiceDb().transaction(async (tx) => {
			await fn(tx);
			throw new Rollback("rollback");
		});
	} catch (err) {
		if (!(err instanceof Rollback)) throw err;
	}
}

const roleRow = z.object({
	rolsuper: z.boolean(),
	rolbypassrls: z.boolean(),
	rolcreaterole: z.boolean(),
	rolcreatedb: z.boolean(),
	rolconnlimit: z.number(),
});

describeIfDb("operator read role (alethia_readonly)", () => {
	it("is unprivileged, limited, and read-only by default", async () => {
		const rows = await getServiceDb().execute(
			sql`select rolsuper, rolbypassrls, rolcreaterole, rolcreatedb, rolconnlimit from pg_roles where rolname = 'alethia_readonly'`,
		);
		const role = roleRow.parse(rows[0]);
		expect(role).toEqual({
			rolsuper: false,
			rolbypassrls: false,
			rolcreaterole: false,
			rolcreatedb: false,
			rolconnlimit: 2,
		});
		const settings = await getServiceDb().execute(
			sql`select unnest(setconfig) as setting from pg_db_role_setting s join pg_roles r on r.oid = s.setrole where r.rolname = 'alethia_readonly'`,
		);
		const set = z.array(z.object({ setting: z.string() })).parse(settings).map((r) => r.setting);
		expect(set).toContain("default_transaction_read_only=on");
		expect(set).toContain("statement_timeout=30s");
	});

	it("reads the trust identifiers of every organization's connections, and nothing secret", async () => {
		await inRolledBackTx(async (tx) => {
			for (const org of [ORG_A, ORG_B]) {
				await tx.insert(cloudIdentities).values({
					user_id: org,
					org_id: org,
					scope: "org",
					provider: "aws",
					name: `it-readonly-${org.slice(0, 8)}`,
					credentials: { role_arn: ROLE_ARN, account_id: "123456789012" },
				});
			}
			await tx.execute(sql`SET LOCAL ROLE alethia_readonly`);
			const rows = await tx.execute(
				sql`select org_id, role_arn, account_id from ops_readonly.cloud_identity_trust where role_arn = ${ROLE_ARN} order by org_id`,
			);
			const parsed = z.array(z.object({ org_id: z.string(), role_arn: z.string(), account_id: z.string() })).parse(rows);
			expect(parsed.map((r) => r.org_id).sort()).toEqual([ORG_A, ORG_B].sort());
			const columns = await tx.execute(
				sql`select column_name from information_schema.columns where table_schema = 'ops_readonly' and table_name = 'cloud_identity_trust'`,
			);
			const names = z.array(z.object({ column_name: z.string() })).parse(columns).map((c) => c.column_name);
			expect(names).not.toContain("credentials");
			expect(names).not.toContain("token");
		});
	});

	it("reads nothing in public", async () => {
		await inRolledBackTx(async (tx) => {
			await tx.execute(sql`SET LOCAL ROLE alethia_readonly`);
			for (const table of ["cloud_identities", "organization", "user", "account"]) {
				const text = await refusalText(() =>
					tx.transaction((sp) => sp.execute(sql.raw(`select 1 from public."${table}" limit 1`))),
				);
				expect(text).toMatch(/permission denied/);
			}
		});
	});

	// SET ROLE does not apply the role's read-only default, so this transaction is read-write: what
	// refuses here is the role's privileges, which is the guarantee the default only backs up.
	it("writes nowhere, on privileges alone", async () => {
		await inRolledBackTx(async (tx) => {
			await tx.execute(sql`SET LOCAL ROLE alethia_readonly`);
			const insert = await refusalText(() =>
				tx.transaction((sp) =>
					sp.execute(sql`insert into public.cloud_identities (user_id, provider) values (${ORG_A}, 'aws')`),
				),
			);
			expect(insert).toMatch(/permission denied/);
			const create = await refusalText(() =>
				tx.transaction((sp) => sp.execute(sql`create table ops_readonly.x (id int)`)),
			);
			expect(create).toMatch(/permission denied/);
		});
	});
});
