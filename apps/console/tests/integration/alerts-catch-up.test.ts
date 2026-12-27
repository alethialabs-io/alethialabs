// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Integration: the catch-up of a rule just turned on (lib/alerts/catch-up.ts) against real Postgres.
// A condition that is already true when the rule is turned on opens that rule's alert, marked as
// caught up, and is told to its destinations; it opens nothing for another organization, for a rule
// whose scope excludes it, for a rule that is off, or for a rule that was already watching. A second
// catch-up is not an event, and a later real event counts onto the same alert. The senders and the
// plan gate are stubbed; the alert and delivery rows are what the assertions read.

import { randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

vi.mock("@/lib/alerts/dispatch", () => ({ dispatchDeliveries: vi.fn(async () => {}) }));
vi.mock("@/lib/alerts/plan-gate", () => ({ alertingAllowed: vi.fn(async () => true) }));

import { CAUGHT_UP_NOTE, catchUpRules } from "@/lib/alerts/catch-up";
import { CLOUD_CONNECTION_FAILING_KEY, connectionSubject } from "@/lib/alerts/connection-alerts";
import { DRIFT_KEY, infraDriftSubject } from "@/lib/alerts/drift-alerts";
import { emitAlertEvent } from "@/lib/alerts/emit";
import { invalidateOrgRules } from "@/lib/alerts/rule-cache";
import { getServiceDb } from "@/lib/db";
import {
	alertChannels,
	alertDeliveries,
	alertRuleChannels,
	alertRules,
	alerts,
	cloudIdentities,
	environmentDrift,
	projectEnvironments,
	projects,
} from "@/lib/db/schema";
import type { AlertRuleMatch } from "@/types/jsonb.types";
import { describeIfDb } from "./db";

const ORG = randomUUID();
const OTHER_ORG = randomUUID();
const ORGS = [ORG, OTHER_ORG];

const db = () => getServiceDb();

/** A production environment of `org` whose last scan found two resources drifted. */
async function driftedProduction(org: string): Promise<string> {
	const [p] = await db()
		.insert(projects)
		.values({ user_id: org, org_id: org, project_name: `cu-${org.slice(0, 8)}`, region: "eu-central-1", iac_version: "1.9.5" })
		.returning({ id: projects.id });
	const [env] = await db()
		.insert(projectEnvironments)
		.values({ project_id: p.id, user_id: org, org_id: org, name: "production", stage: "production", is_default: true })
		.returning({ id: projectEnvironments.id });
	await db().insert(environmentDrift).values({ project_id: p.id, environment_id: env.id, in_sync: false, drifted: 2 });
	return env.id;
}

/** A rule of ORG on `patterns`, bound to an email destination. */
async function rule(patterns: string[], match: AlertRuleMatch = {}, enabled = true) {
	const [r] = await db()
		.insert(alertRules)
		.values({ org_id: ORG, name: `cu-${randomUUID()}`, event_patterns: patterns, match, enabled, created_by: ORG })
		.returning();
	const [c] = await db()
		.insert(alertChannels)
		.values({ org_id: ORG, type: "email", name: `cu-${randomUUID()}`, config: { recipients: ["a@example.test"] }, created_by: ORG })
		.returning({ id: alertChannels.id });
	await db().insert(alertRuleChannels).values({ rule_id: r.id, channel_id: c.id });
	invalidateOrgRules(ORG);
	return r;
}

/** The alerts of one rule. */
function alertsOf(ruleId: string) {
	return db().select().from(alerts).where(eq(alerts.rule_id, ruleId));
}

let envId = "";
let otherEnvId = "";
let cutOff = "";

beforeAll(async () => {
	envId = await driftedProduction(ORG);
	otherEnvId = await driftedProduction(OTHER_ORG);
	const [identity] = await db()
		.insert(cloudIdentities)
		.values({ user_id: ORG, org_id: ORG, scope: "org", provider: "aws", name: "cu-aws", status: "disconnected", last_error: "AccessDenied" })
		.returning({ id: cloudIdentities.id });
	cutOff = identity.id;
});

afterAll(async () => {
	await db().delete(alertDeliveries).where(inArray(alertDeliveries.org_id, ORGS));
	await db().delete(alerts).where(inArray(alerts.org_id, ORGS));
	await db().delete(alertRules).where(inArray(alertRules.org_id, ORGS));
	await db().delete(alertChannels).where(inArray(alertChannels.org_id, ORGS));
	await db().delete(projects).where(inArray(projects.org_id, ORGS));
	await db().delete(cloudIdentities).where(inArray(cloudIdentities.org_id, ORGS));
});

describeIfDb("the catch-up of a rule just turned on", () => {
	it("opens the alert of a condition already true, marked as such, and tells the rule's destination", async () => {
		const r = await rule([DRIFT_KEY], { stages: ["production"] });
		const told = await catchUpRules(ORG, [r]);
		expect(told).toBe(1);

		const opened = await alertsOf(r.id);
		expect(opened).toHaveLength(1);
		expect(opened[0]).toMatchObject({
			org_id: ORG,
			signal: DRIFT_KEY,
			subject_key: infraDriftSubject(envId),
			environment_id: envId,
			status: "open",
			events: 1,
		});
		expect(opened[0].context).toMatchObject({ caught_up: true });
		expect(opened[0].context.summary).toContain(CAUGHT_UP_NOTE);
		expect(opened[0].last_notified_at).not.toBeNull();

		const sent = await db().select().from(alertDeliveries).where(eq(alertDeliveries.alert_id, opened[0].id));
		expect(sent).toHaveLength(1);
		expect(sent[0].context).toMatchObject({ caught_up: true, alert_id: opened[0].id });
	});

	it("never reads another organization's state", async () => {
		const r = await rule([DRIFT_KEY]);
		await catchUpRules(ORG, [r]);
		const opened = await alertsOf(r.id);
		expect(opened.map((a) => a.environment_id)).toEqual([envId]);
		expect(opened.map((a) => a.environment_id)).not.toContain(otherEnvId);
		const otherOrg = await db().select().from(alerts).where(eq(alerts.org_id, OTHER_ORG));
		expect(otherOrg).toHaveLength(0);
	});

	it("a second catch-up is not an event, and a later real event counts onto the same alert", async () => {
		const r = await rule([DRIFT_KEY]);
		await catchUpRules(ORG, [r]);
		expect(await catchUpRules(ORG, [r])).toBe(0);
		const [once] = await alertsOf(r.id);
		expect(once.events).toBe(1);

		await emitAlertEvent(ORG, DRIFT_KEY, {
			title: "Infrastructure drift detected",
			severity: "warning",
			environment_id: envId,
			subject_key: infraDriftSubject(envId),
		});
		const after = await alertsOf(r.id);
		expect(after).toHaveLength(1);
		expect(after[0]).toMatchObject({ id: once.id, events: 2 });
	});

	it("leaves every other rule alone, including one already watching the same signal", async () => {
		const watching = await rule([DRIFT_KEY]);
		const turnedOn = await rule([DRIFT_KEY]);
		await catchUpRules(ORG, [turnedOn]);
		expect(await alertsOf(watching.id)).toHaveLength(0);
		expect(await alertsOf(turnedOn.id)).toHaveLength(1);
	});

	it("opens nothing outside the rule's scope, and nothing for a rule that is off", async () => {
		const nonprod = await rule([DRIFT_KEY], { stages: ["nonprod"] });
		const off = await rule([DRIFT_KEY], {}, false);
		expect(await catchUpRules(ORG, [nonprod, off])).toBe(0);
		expect(await alertsOf(nonprod.id)).toHaveLength(0);
		expect(await alertsOf(off.id)).toHaveLength(0);
	});

	it("catches up a cloud account Alethia can no longer sign in to, at critical", async () => {
		const r = await rule([CLOUD_CONNECTION_FAILING_KEY]);
		await catchUpRules(ORG, [r]);
		const [opened] = await db()
			.select()
			.from(alerts)
			.where(and(eq(alerts.rule_id, r.id), eq(alerts.subject_key, connectionSubject(cutOff))));
		expect(opened).toMatchObject({ severity: "critical", status: "open" });
		expect(opened.context).toMatchObject({ caught_up: true });
	});
});
