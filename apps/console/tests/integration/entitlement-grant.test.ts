// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Integration (real Postgres): the entitlements ledger table holds what its schema and
// programmables.sql say, against the SERVICE role (the one every console write uses, which RLS cannot
// restrain, so the CHECKs and the trigger are what stand between it and a bad grant), and the read the
// resolver composes from returns exactly the grants in force.
//
//   1. A grant is fixed once recorded: it cannot be extended, re-pointed or deleted, and its one-time
//      revocation can be set exactly once, whole.
//   2. Deleting the organization takes its grants with it (the one DELETE the guard admits).
//   3. The CHECKs refuse a protected feature, an experiment switch-off, a switch-off that is not
//      staff's in a named incident, a grant without a reason, and a window that ends before it starts.
//   4. readLiveGrants returns the grants in force at an instant and nothing else, oldest first.
//   5. The app role can neither read nor write the table.

import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import postgres from "postgres";
import { afterAll, beforeAll, expect, it } from "vitest";
import { getServiceDb } from "@/lib/db";
import { entitlementGrant, type EntitlementGrantInsert, organization } from "@/lib/db/schema";
import { readLiveGrants } from "@/lib/entitlements/ledger";
import { APP_ROLE_DISTINCT, describeIfDb, refusalText } from "./db";

const ORG = randomUUID();
const OTHER_ORG = randomUUID();
const NOW = new Date("2027-01-15T12:00:00.000Z");
const BEFORE = new Date("2027-01-01T00:00:00.000Z");
const AFTER = new Date("2027-02-01T00:00:00.000Z");

/** A valid staff grant for `ORG`, switching `teams` on, with `over` applied. */
function base(over: Partial<EntitlementGrantInsert> = {}): EntitlementGrantInsert {
	return {
		organizationId: ORG,
		featureKey: "teams",
		effect: "enable",
		source: "staff",
		catalogLine: "pro",
		catalogVersion: "1",
		validFrom: BEFORE,
		reason: "Goodwill while the customer migrates their teams",
		createdBy: "operator@alethialabs.io",
		createdAt: BEFORE,
		...over,
	};
}

/** Records a grant and answers its id. */
async function seed(over: Partial<EntitlementGrantInsert> = {}): Promise<string> {
	const [row] = await getServiceDb().insert(entitlementGrant).values(base(over)).returning({ id: entitlementGrant.id });
	return row.id;
}

describeIfDb("entitlement_grant: the entitlements ledger", () => {
	beforeAll(async () => {
		await getServiceDb()
			.insert(organization)
			.values([
				{ id: ORG, name: "Ledger org", slug: `ledger-${ORG.slice(0, 8)}` },
				{ id: OTHER_ORG, name: "Other ledger org", slug: `ledger-${OTHER_ORG.slice(0, 8)}` },
			]);
	});

	afterAll(async () => {
		// The organization's delete is the one that takes its grants (case 2 proves it).
		await getServiceDb().delete(organization).where(eq(organization.id, ORG));
		await getServiceDb().delete(organization).where(eq(organization.id, OTHER_ORG));
	});

	it("keeps a grant fixed: no extension, no re-pointing, no widening, no delete, no truncate", async () => {
		const id = await seed();
		const db = getServiceDb();
		const fixed = /entitlement_grant is fixed once recorded/;
		expect(await refusalText(() => db.update(entitlementGrant).set({ validUntil: AFTER }).where(eq(entitlementGrant.id, id)))).toMatch(fixed);
		expect(await refusalText(() => db.update(entitlementGrant).set({ organizationId: OTHER_ORG }).where(eq(entitlementGrant.id, id)))).toMatch(fixed);
		expect(await refusalText(() => db.update(entitlementGrant).set({ featureKey: "alerting" }).where(eq(entitlementGrant.id, id)))).toMatch(fixed);
		expect(await refusalText(() => db.delete(entitlementGrant).where(eq(entitlementGrant.id, id)))).toMatch(/DELETE is not permitted/);
		expect(await refusalText(() => db.execute(sql`TRUNCATE public.entitlement_grant`))).toMatch(/TRUNCATE is not permitted/);
	});

	it("admits the one-time revocation, whole, and no second one", async () => {
		const id = await seed();
		const db = getServiceDb();
		// Half a revocation is refused by the CHECK.
		expect(await refusalText(() => db.update(entitlementGrant).set({ revokedAt: NOW, revokedBy: "operator@alethialabs.io" }).where(eq(entitlementGrant.id, id)))).toMatch(
			/entitlement_grant_revocation_whole|fixed once recorded/,
		);
		await db
			.update(entitlementGrant)
			.set({ revokedAt: NOW, revokedBy: "operator@alethialabs.io", revokedReason: "Migration finished" })
			.where(eq(entitlementGrant.id, id));
		const [revoked] = await db.select().from(entitlementGrant).where(eq(entitlementGrant.id, id));
		expect(revoked.revokedReason).toBe("Migration finished");
		expect(
			await refusalText(() =>
				db.update(entitlementGrant).set({ revokedAt: AFTER, revokedBy: "other@alethialabs.io", revokedReason: "again" }).where(eq(entitlementGrant.id, id)),
			),
		).toMatch(/entitlement_grant is fixed once recorded/);
	});

	it("refuses a protected feature, whatever the effect or source", async () => {
		for (const featureKey of ["sso", "scim", "requireSecondFactor", "auditStream", "customRoles"] as const) {
			expect(await refusalText(() => seed({ featureKey }))).toMatch(/entitlement_grant_not_protected/);
		}
		expect(await refusalText(() => seed({ featureKey: "agentPolicy", effect: "disable", incident: "security" }))).toMatch(
			/entitlement_grant_not_protected/,
		);
	});

	it("refuses an experiment that takes anything away", async () => {
		expect(await refusalText(() => seed({ source: "experiment", effect: "disable", incident: "abuse" }))).toMatch(
			/entitlement_grant_experiment_adds|entitlement_grant_disable_is_staff_incident/,
		);
		// An experiment that adds is a grant like any other.
		await seed({ source: "experiment", sourceRef: "exp-alerting-on-hobby:on", featureKey: "alerting" });
	});

	it("admits a switch-off only from staff, in a named incident; an incident only on a switch-off", async () => {
		expect(await refusalText(() => seed({ effect: "disable" }))).toMatch(/entitlement_grant_disable_is_staff_incident/);
		expect(await refusalText(() => seed({ effect: "disable", source: "contract", incident: "abuse" }))).toMatch(
			/entitlement_grant_disable_is_staff_incident/,
		);
		expect(await refusalText(() => seed({ incident: "security" }))).toMatch(/entitlement_grant_disable_is_staff_incident/);
		expect(
			await refusalText(() => getServiceDb().execute(sql`
				INSERT INTO public.entitlement_grant
				  (organization_id, feature_key, effect, source, incident, catalog_line, catalog_version, reason, created_by)
				VALUES (${ORG}, 'alerting', 'disable', 'staff', 'boredom', 'pro', '1', 'x', 'operator@alethialabs.io')`)),
		).toMatch(/entitlement_grant_disable_is_staff_incident/);
		await seed({ featureKey: "alerting", effect: "disable", incident: "abuse", reason: "Alert channels used to send spam" });
	});

	it("refuses a missing reason or actor, an amount on a switch, a negative amount, and a backwards window", async () => {
		expect(await refusalText(() => seed({ reason: "  " }))).toMatch(/entitlement_grant_reason_given/);
		expect(await refusalText(() => seed({ createdBy: "" }))).toMatch(/entitlement_grant_actor_named/);
		expect(await refusalText(() => seed({ amount: 5 }))).toMatch(/entitlement_grant_amount_only_on_raise/);
		expect(
			await refusalText(() => seed({ featureKey: "runner.includedMinutes", effect: "raise_limit", amount: -1 })),
		).toMatch(/entitlement_grant_amount_only_on_raise/);
		expect(await refusalText(() => seed({ validUntil: BEFORE }))).toMatch(/entitlement_grant_window_forward/);
		expect(
			await refusalText(() => getServiceDb().execute(sql`
				INSERT INTO public.entitlement_grant
				  (organization_id, feature_key, effect, source, catalog_line, catalog_version, reason, created_by)
				VALUES (${ORG}, 'teams', 'grant_everything', 'staff', 'pro', '1', 'x', 'operator@alethialabs.io')`)),
		).toMatch(/entitlement_grant_effect_known/);
	});

	it("reads exactly the grants in force at an instant, oldest first, for that organization only", async () => {
		const org = randomUUID();
		const db = getServiceDb();
		await db.insert(organization).values({ id: org, name: "Read org", slug: `ledger-read-${org.slice(0, 8)}` });
		try {
			const older = await seed({ organizationId: org, featureKey: "alerting", validFrom: new Date("2026-12-01T00:00:00Z") });
			const newer = await seed({ organizationId: org, validFrom: BEFORE, validUntil: AFTER });
			await seed({ organizationId: org, validFrom: AFTER }); // not started
			await seed({ organizationId: org, validFrom: new Date("2026-11-01T00:00:00Z"), validUntil: BEFORE }); // ended
			await seed({ organizationId: org, validFrom: BEFORE, validUntil: NOW }); // ends exactly now: not in force
			const revoked = await seed({ organizationId: org, featureKey: "byoRunners" });
			await db
				.update(entitlementGrant)
				.set({ revokedAt: BEFORE, revokedBy: "operator@alethialabs.io", revokedReason: "Granted by mistake" })
				.where(eq(entitlementGrant.id, revoked));
			await seed({ organizationId: OTHER_ORG, featureKey: "managedPools" }); // another organization's

			const live = await readLiveGrants(org, NOW);
			expect(live.map((g) => g.id)).toEqual([older, newer]);
			expect(live[0]).toMatchObject({ featureKey: "alerting", effect: "enable", source: "staff", amount: null, incident: null });
		} finally {
			await db.delete(organization).where(eq(organization.id, org));
		}
		// The organization's delete took every one of its grants, revoked ones included.
		expect(await db.select({ id: entitlementGrant.id }).from(entitlementGrant).where(eq(entitlementGrant.organizationId, org))).toEqual([]);
	});

	it.skipIf(!APP_ROLE_DISTINCT)("is closed to the app role: no read, no write", async () => {
		const app = postgres(process.env.ALETHIA_APP_DATABASE_URL ?? "", { max: 1 });
		try {
			expect(await refusalText(() => app`SELECT id FROM public.entitlement_grant LIMIT 1`)).toMatch(/permission denied/);
			expect(
				await refusalText(
					() =>
						app`INSERT INTO public.entitlement_grant (organization_id, feature_key, effect, source, catalog_line, catalog_version, reason, created_by)
						VALUES (${ORG}, 'teams', 'enable', 'staff', 'pro', '1', 'x', 'y')`,
				),
			).toMatch(/permission denied/);
		} finally {
			await app.end({ timeout: 1 });
		}
	});
});
