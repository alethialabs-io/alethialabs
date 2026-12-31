// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Integration (real Postgres): entitlement experiments (lib/entitlements/experiments.ts and
// lib/db/schema/entitlement-experiment.ts).
//
//   1. Add only: the database refuses an experiment whose treatment is a switch-off, and refuses an
//      experiment grant that switches anything off.
//   2. No price experiment on an EU consumer: the database refuses a price experiment that does not
//      exclude EU consumers, and the assignment refuses an EU consumer and an undeclared buyer,
//      writing nothing.
//   3. Sticky: an organization's arm is stored once; asking again answers it, and the row cannot be
//      changed. The treated arm's grant is a ledger grant the resolver reads.
//   4. Stopping revokes every grant the treatment wrote; the definition never changes, and its state
//      only moves forward.

import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { getServiceDb } from "@/lib/db";
import {
	entitlementExperiment,
	entitlementExperimentAssignment,
	type EntitlementExperimentInsert,
	entitlementGrant,
	organization,
	organizationBilling,
} from "@/lib/db/schema";
import { assignToExperiment, defineExperiment, startExperiment, stopExperiment } from "@/lib/entitlements/experiments";
import { readLiveGrants } from "@/lib/entitlements/ledger";
import { describeIfDb, refusalText } from "./db";

const NOW = new Date("2027-01-15T12:00:00.000Z");
const LATER = new Date("2027-02-15T12:00:00.000Z");
const STAFF = "operator@alethialabs.io";
const ORGS = Array.from({ length: 12 }, () => randomUUID());
const EU_CONSUMER = randomUUID();
const UNDECLARED = randomUUID();
const ALL = [...ORGS, EU_CONSUMER, UNDECLARED];

/** A unique experiment key for this run. */
function key(stem: string): string {
	return `${stem}-${randomUUID().slice(0, 8)}`;
}

/** A price experiment row (raising included runner minutes), with `over` applied. */
function priceExperiment(over: Partial<EntitlementExperimentInsert> = {}): EntitlementExperimentInsert {
	return {
		key: key("minutes-raise"),
		featureKey: "runner.includedMinutes",
		effect: "raise_limit",
		amount: 1_000,
		arms: [
			{ name: "control", weight: 1, treated: false },
			{ name: "more", weight: 1, treated: true },
		],
		salt: "salt-price-0001",
		eligibility: { plans: ["pro"] },
		touchesPrice: true,
		excludesEuConsumers: true,
		state: "running",
		reason: "Do more included minutes reduce churn?",
		createdBy: STAFF,
		...over,
	};
}

describeIfDb("entitlement experiments", () => {
	beforeAll(async () => {
		const db = getServiceDb();
		await db.insert(organization).values(ALL.map((id) => ({ id, name: `Experiment org ${id.slice(0, 6)}`, slug: `exp-${id.slice(0, 13)}` })));
		await db.insert(organizationBilling).values([
			{ organizationId: EU_CONSUMER, plan: "pro", status: "active", payerCapacity: "consumer", billingCountry: "BG" },
			{ organizationId: UNDECLARED, plan: "pro", status: "active" },
		]);
	});
	afterAll(async () => {
		const db = getServiceDb();
		for (const id of ALL) await db.delete(organizationBilling).where(eq(organizationBilling.organizationId, id));
		for (const id of ALL) await db.delete(organization).where(eq(organization.id, id));
	});

	it("refuses an experiment that switches anything off, and an experiment grant that does", async () => {
		const db = getServiceDb();
		expect(
			await refusalText(() =>
				db.execute(sql`
					INSERT INTO public.entitlement_experiment (key, feature_key, effect, arms, salt, eligibility, touches_price, reason, created_by)
					VALUES (${key("off")}, 'alerting', 'disable', '[{"name":"a","weight":1,"treated":false},{"name":"b","weight":1,"treated":true}]',
					        'salt-0000-off', '{"plans":["pro"]}', false, 'switch alerting off for half', ${STAFF})`),
			),
		).toMatch(/entitlement_experiment_effect_adds/);
		expect(
			await refusalText(() =>
				db.insert(entitlementGrant).values({
					organizationId: ORGS[0],
					featureKey: "alerting",
					effect: "disable",
					source: "experiment",
					incident: "abuse",
					catalogLine: "pro",
					catalogVersion: "1",
					reason: "an experiment that takes away",
					createdBy: STAFF,
				}),
			),
		).toMatch(/entitlement_grant_experiment_adds|entitlement_grant_disable_is_staff_incident/);
	});

	it("refuses a price experiment that does not exclude EU consumers", async () => {
		expect(await refusalText(() => getServiceDb().insert(entitlementExperiment).values(priceExperiment({ excludesEuConsumers: false })))).toMatch(
			/entitlement_experiment_price_excludes_eu_consumers/,
		);
	});

	it("decides what touches price itself: a price feature claimed not to, or another feature claimed to, is refused", async () => {
		// A direct insert cannot launder a price experiment past the EU-consumer rule by leaving the flag off.
		expect(
			await refusalText(() =>
				getServiceDb().insert(entitlementExperiment).values(priceExperiment({ touchesPrice: false, excludesEuConsumers: false })),
			),
		).toMatch(/entitlement_experiment_touches_price_derived/);
		expect(await refusalText(() => getServiceDb().insert(entitlementExperiment).values(priceExperiment({ touchesPrice: false })))).toMatch(
			/entitlement_experiment_touches_price_derived/,
		);
		expect(
			await refusalText(() =>
				getServiceDb()
					.insert(entitlementExperiment)
					.values(priceExperiment({ featureKey: "alerting", effect: "enable", amount: null, touchesPrice: true })),
			),
		).toMatch(/entitlement_experiment_touches_price_derived/);
	});

	it("never assigns an EU consumer or an undeclared buyer to a price experiment, and writes nothing for them", async () => {
		const [experiment] = await getServiceDb().insert(entitlementExperiment).values(priceExperiment()).returning();
		expect(await assignToExperiment(experiment.id, EU_CONSUMER, NOW)).toEqual({ assigned: false, reason: "eu_consumer" });
		expect(await assignToExperiment(experiment.id, UNDECLARED, NOW)).toEqual({ assigned: false, reason: "buyer_undeclared" });
		const rows = await getServiceDb()
			.select()
			.from(entitlementExperimentAssignment)
			.where(eq(entitlementExperimentAssignment.experimentId, experiment.id));
		expect(rows).toEqual([]);
		expect(await readLiveGrants(EU_CONSUMER, NOW)).toEqual([]);
	});

	it("assigns once, writes the treated arm's grant, answers the stored arm again, and stops cleanly", async () => {
		const experiment = await defineExperiment(
			{
				key: key("alerting-on-hobby"),
				featureKey: "alerting",
				arms: [
					{ name: "control", weight: 1, treated: false },
					{ name: "on", weight: 1, treated: true },
				],
				plans: ["community"],
				reason: "Does alerting on Hobby lead to more Pro upgrades?",
			},
			STAFF,
		);
		expect(experiment).toMatchObject({ state: "draft", touchesPrice: false, excludesEuConsumers: true, effect: "enable" });
		expect(await assignToExperiment(experiment.id, ORGS[0], NOW)).toEqual({ assigned: false, reason: "not_running" });
		expect(await startExperiment(experiment.id, NOW)).toBe(true);
		expect(await startExperiment(experiment.id, NOW)).toBe(false);

		const treated: string[] = [];
		for (const org of ORGS) {
			const first = await assignToExperiment(experiment.id, org, NOW);
			if (!first.assigned) throw new Error(`not assigned: ${first.reason}`);
			expect(first.existing).toBe(false);
			const again = await assignToExperiment(experiment.id, org, LATER);
			expect(again).toEqual({ ...first, existing: true });
			const live = await readLiveGrants(org, NOW);
			if (first.arm === "on") {
				treated.push(org);
				expect(live).toHaveLength(1);
				expect(live[0]).toMatchObject({ id: first.grantId, featureKey: "alerting", effect: "enable", source: "experiment" });
			} else {
				expect(first.grantId).toBeNull();
				expect(live).toEqual([]);
			}
		}
		// Twelve organizations, two even arms: both arms are all but certain to be used.
		expect(treated.length).toBeGreaterThan(0);
		expect(treated.length).toBeLessThan(ORGS.length);

		const db = getServiceDb();
		expect(
			await refusalText(() =>
				db.update(entitlementExperimentAssignment).set({ arm: "on" }).where(eq(entitlementExperimentAssignment.organizationId, ORGS[0])),
			),
		).toMatch(/entitlement_experiment_assignment is append-only/);
		expect(
			await refusalText(() =>
				db.update(entitlementExperiment).set({ arms: [{ name: "on", weight: 1, treated: true }, { name: "control", weight: 9, treated: false }] }).where(eq(entitlementExperiment.id, experiment.id)),
			),
		).toMatch(/entitlement_experiment is fixed once recorded/);
		expect(await refusalText(() => db.delete(entitlementExperiment).where(eq(entitlementExperiment.id, experiment.id)))).toMatch(
			/entitlement_experiment is fixed once recorded/,
		);

		expect(await stopExperiment(experiment.id, STAFF, LATER)).toBe(treated.length);
		expect(await stopExperiment(experiment.id, STAFF, LATER)).toBeNull();
		for (const org of treated) expect(await readLiveGrants(org, LATER)).toEqual([]);
		expect(await refusalText(() => db.update(entitlementExperiment).set({ state: "running" }).where(eq(entitlementExperiment.id, experiment.id)))).toMatch(
			/entitlement_experiment is fixed once recorded/,
		);
		expect(await assignToExperiment(experiment.id, randomUUID(), LATER)).toEqual({ assigned: false, reason: "not_running" });
	});
});
