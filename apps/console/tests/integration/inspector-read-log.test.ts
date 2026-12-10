// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Integration (real Postgres): the inspector tables (#9136) hold what programmables.sql says, against
// the SERVICE role — the role every console write uses and the one RLS cannot restrain, so only the
// triggers stand between it and a rewritten record.
//
//   1. The read log is append-only: INSERT works; UPDATE, DELETE and TRUNCATE are refused.
//   2. A grant is fixed once recorded: its expiry, person and authority cannot be changed, it cannot
//      be deleted, and its one-time revocation can be set exactly once.
//   3. The CHECK constraints refuse a grant with no person, authority or reference, or an expiry not
//      after its creation.

import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { expect, it } from "vitest";
import { getServiceDb } from "@/lib/db";
import { inspectorGrant, inspectorReadLog } from "@/lib/db/schema";
import { describeIfDb, refusalText } from "./db";

const NOW = new Date("2027-01-10T09:00:00.000Z");
const LATER = new Date("2027-02-10T09:00:00.000Z");

/** Records a grant for a fresh email and answers its id. */
async function seedGrant(): Promise<string> {
	const [row] = await getServiceDb()
		.insert(inspectorGrant)
		.values({
			email: `inspector-${randomUUID()}@nra.example`,
			personName: "Мария Иванова",
			authority: "НАП, ТД София",
			authorityReference: `ref-${randomUUID()}`,
			expiresAt: LATER,
			grantedBy: "admin@alethialabs.io",
			createdAt: NOW,
		})
		.returning({ id: inspectorGrant.id });
	return row.id;
}

describeIfDb("inspector_read_log and inspector_grant (#9136)", () => {
	it("appends a read, and refuses UPDATE, DELETE and TRUNCATE on the read log", async () => {
		const grantId = await seedGrant();
		const db = getServiceDb();
		const [read] = await db
			.insert(inspectorReadLog)
			.values({ grantId, inspectorEmail: "inspector@nra.example", view: "orders", periodFrom: "2027-01-01", periodTo: "2027-01-31", rowCount: 3 })
			.returning();
		expect(read.rowCount).toBe(3);

		expect(await refusalText(() => db.update(inspectorReadLog).set({ rowCount: 0 }).where(eq(inspectorReadLog.id, read.id)))).toMatch(
			/inspector_read_log is append-only: UPDATE is not permitted/,
		);
		expect(await refusalText(() => db.delete(inspectorReadLog).where(eq(inspectorReadLog.id, read.id)))).toMatch(
			/inspector_read_log is append-only: DELETE is not permitted/,
		);
		expect(await refusalText(() => db.execute(sql`TRUNCATE public.inspector_read_log`))).toMatch(
			/inspector_read_log is append-only: TRUNCATE is not permitted/,
		);

		const [still] = await db.select().from(inspectorReadLog).where(eq(inspectorReadLog.id, read.id));
		expect(still.rowCount).toBe(3);
	});

	it("refuses an unknown view in the read log", async () => {
		const grantId = await seedGrant();
		expect(
			await refusalText(() =>
				getServiceDb().execute(
					sql`INSERT INTO public.inspector_read_log (grant_id, inspector_email, view, row_count) VALUES (${grantId}, 'x@nra.example', 'leads', 0)`,
				),
			),
		).toMatch(/inspector_read_log_view_known/);
	});

	it("keeps a grant fixed: no extension, no re-pointing, no delete", async () => {
		const id = await seedGrant();
		const db = getServiceDb();
		expect(await refusalText(() => db.update(inspectorGrant).set({ expiresAt: new Date("2027-12-31T00:00:00Z") }).where(eq(inspectorGrant.id, id)))).toMatch(
			/inspector_grant is fixed once recorded/,
		);
		expect(await refusalText(() => db.update(inspectorGrant).set({ email: "someone-else@nra.example" }).where(eq(inspectorGrant.id, id)))).toMatch(
			/inspector_grant is fixed once recorded/,
		);
		expect(await refusalText(() => db.delete(inspectorGrant).where(eq(inspectorGrant.id, id)))).toMatch(/DELETE is not permitted/);
	});

	it("admits the one-time revocation, and no second one", async () => {
		const id = await seedGrant();
		const db = getServiceDb();
		await db.update(inspectorGrant).set({ revokedAt: LATER, revokedBy: "admin@alethialabs.io" }).where(eq(inspectorGrant.id, id));
		const [revoked] = await db.select().from(inspectorGrant).where(eq(inspectorGrant.id, id));
		expect(revoked.revokedBy).toBe("admin@alethialabs.io");
		expect(
			await refusalText(() => db.update(inspectorGrant).set({ revokedAt: NOW, revokedBy: "other@alethialabs.io" }).where(eq(inspectorGrant.id, id))),
		).toMatch(/inspector_grant is fixed once recorded/);
	});

	it("refuses a grant without a person, an authority reference, or an expiry after its creation", async () => {
		const db = getServiceDb();
		const base = {
			email: "inspector@nra.example",
			personName: "Мария Иванова",
			authority: "НАП",
			authorityReference: "ref-1",
			expiresAt: LATER,
			grantedBy: "admin@alethialabs.io",
			createdAt: NOW,
		};
		expect(await refusalText(() => db.insert(inspectorGrant).values({ ...base, personName: "  " }))).toMatch(/inspector_grant_person_named/);
		expect(await refusalText(() => db.insert(inspectorGrant).values({ ...base, authorityReference: "" }))).toMatch(
			/inspector_grant_reference_named/,
		);
		expect(await refusalText(() => db.insert(inspectorGrant).values({ ...base, expiresAt: NOW }))).toMatch(
			/inspector_grant_expires_after_creation/,
		);
		expect(await refusalText(() => db.insert(inspectorGrant).values({ ...base, email: "Inspector@NRA.example" }))).toMatch(
			/inspector_grant_email_lower/,
		);
	});
});
