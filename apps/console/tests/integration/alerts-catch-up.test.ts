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

import { APPROVAL_WAITING_KEY, approvalSubject } from "@/lib/alerts/approval-alerts";
import { CAUGHT_UP_NOTE, catchUpRules } from "@/lib/alerts/catch-up";
import { GITOPS_CREDENTIAL_KEY, gitopsCredentialSubject } from "@/lib/alerts/gitops-credential-alerts";
import { CONNECTOR_TOKEN_FAILED_KEY, connectorCredentialSubject } from "@/lib/connectors/health";
import { PROMOTION_BLOCKED_KEY } from "@/lib/promotions/lifecycle";
import { CLOUD_CONNECTION_FAILING_KEY, connectionSubject } from "@/lib/alerts/connection-alerts";
import { DRIFT_KEY, infraDriftSubject } from "@/lib/alerts/drift-alerts";
import { emitAlertEvent } from "@/lib/alerts/emit";
import { invalidateOrgRules } from "@/lib/alerts/rule-cache";
import { getServiceDb } from "@/lib/db";
import {
	accessChangeRequests,
	alertChannels,
	alertDeliveries,
	alertRuleChannels,
	alertRules,
	alerts,
	cloudIdentities,
	connectorHealth,
	environmentDrift,
	environmentPromotions,
	gitopsCredentialBindings,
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
	return (await driftedProductionOf(org)).envId;
}

/** The same, with its project. */
async function driftedProductionOf(org: string): Promise<{ projectId: string; envId: string }> {
	const [p] = await db()
		.insert(projects)
		.values({ user_id: org, org_id: org, project_name: `cu-${randomUUID().slice(0, 8)}`, region: "eu-central-1", iac_version: "1.9.5" })
		.returning({ id: projects.id });
	const [env] = await db()
		.insert(projectEnvironments)
		.values({ project_id: p.id, user_id: org, org_id: org, name: "production", stage: "production", is_default: true })
		.returning({ id: projectEnvironments.id });
	await db().insert(environmentDrift).values({ project_id: p.id, environment_id: env.id, in_sync: false, drifted: 2 });
	return { projectId: p.id, envId: env.id };
}

/** Another environment of the project, at `stage`. */
async function environment(projectId: string, name: string): Promise<string> {
	const [env] = await db()
		.insert(projectEnvironments)
		.values({ project_id: projectId, user_id: ORG, org_id: ORG, name, stage: "development" })
		.returning({ id: projectEnvironments.id });
	return env.id;
}

/** The subjects of one rule's alerts on `signal`. */
async function subjectsOf(ruleId: string, signal: string): Promise<string[]> {
	const rows = await db()
		.select({ subject: alerts.subject_key })
		.from(alerts)
		.where(and(eq(alerts.rule_id, ruleId), eq(alerts.signal, signal)));
	return rows.map((r) => r.subject).sort();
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
	await db().delete(connectorHealth).where(inArray(connectorHealth.org_id, ORGS));
	await db().delete(accessChangeRequests).where(inArray(accessChangeRequests.org_id, ORGS));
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

	it("catches up the requests waiting on a person: promotions parked for approval and access changes", async () => {
		const { projectId } = await driftedProductionOf(ORG);
		const source = await environment(projectId, "dev");
		const target = await environment(projectId, "qa");
		const [parked] = await db()
			.insert(environmentPromotions)
			.values({ project_id: projectId, user_id: ORG, org_id: ORG, source_environment_id: source, target_environment_id: target, status: "PENDING_APPROVAL" })
			.returning({ id: environmentPromotions.id });
		const [change] = await db()
			.insert(accessChangeRequests)
			.values({
				org_id: ORG,
				feature: "scim",
				tool: "request_scim_change",
				summary: "Turn SCIM on",
				change: {},
				change_sha256: "0".repeat(64),
				idempotency_key: randomUUID(),
				requester_user_id: ORG,
				requester_credential: "agent_oauth",
				expires_at: new Date(Date.now() + 86_400_000),
			})
			.returning({ id: accessChangeRequests.id });
		const r = await rule([APPROVAL_WAITING_KEY]);
		await catchUpRules(ORG, [r]);
		const subjects = await subjectsOf(r.id, APPROVAL_WAITING_KEY);
		expect(subjects).toContain(approvalSubject("promotion", parked.id));
		expect(subjects).toContain(approvalSubject("access_change", change.id));
	});

	it("a blocked promotion is caught up only while it is its target's latest", async () => {
		const { projectId } = await driftedProductionOf(ORG);
		const source = await environment(projectId, "dev");
		const stillBlocked = await environment(projectId, "stage-a");
		const since = await environment(projectId, "stage-b");
		const promote = (target: string, status: "BLOCKED" | "SUCCEEDED", at: Date) =>
			db()
				.insert(environmentPromotions)
				.values({ project_id: projectId, user_id: ORG, org_id: ORG, source_environment_id: source, target_environment_id: target, status, error_message: "verify failed", created_at: at });
		await promote(stillBlocked, "BLOCKED", new Date());
		await promote(since, "BLOCKED", new Date(Date.now() - 60_000));
		await promote(since, "SUCCEEDED", new Date());
		const r = await rule([PROMOTION_BLOCKED_KEY]);
		await catchUpRules(ORG, [r]);
		expect(await subjectsOf(r.id, PROMOTION_BLOCKED_KEY)).toEqual([`env:${stillBlocked}`]);
	});

	it("catches up a failed Git credential and a GitOps refresher refused for good, not one that will retry", async () => {
		const { projectId, envId: refused } = await driftedProductionOf(ORG);
		const retrying = await environment(projectId, "retry");
		const binding = (environmentId: string, error: string) =>
			db()
				.insert(gitopsCredentialBindings)
				.values({ environment_id: environmentId, org_id: ORG, subject: `s-${environmentId}`, audience: "a", repos: ["https://github.com/acme/apps"], last_refresh_error: error });
		await binding(refused, "repo_not_installed");
		await binding(retrying, "mint_unavailable");
		await db()
			.insert(connectorHealth)
			.values({ org_id: ORG, user_id: ORG, kind: "git", provider: "gitlab", status: "failed", last_error: "401" });

		const r = await rule([GITOPS_CREDENTIAL_KEY, CONNECTOR_TOKEN_FAILED_KEY]);
		await catchUpRules(ORG, [r]);
		expect(await subjectsOf(r.id, GITOPS_CREDENTIAL_KEY)).toEqual([gitopsCredentialSubject(refused)]);
		expect(await subjectsOf(r.id, CONNECTOR_TOKEN_FAILED_KEY)).toEqual([connectorCredentialSubject("gitlab", ORG)]);
	});
});
