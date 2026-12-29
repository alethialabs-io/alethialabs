// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RECOMMENDED_RULES } from "@/lib/alerts/recommended";
import { seedAlerts } from "@/lib/seed/alerts";
import { PROJECTS } from "@/lib/seed/catalog";
import { makeIds } from "@/lib/seed/ids";

/** A database that records what each insert wrote, one entry per row. */
function recordingDb() {
	const rows: Record<string, unknown>[] = [];
	const db = {
		insert: () => ({
			values: (v: Record<string, unknown> | Record<string, unknown>[]) => {
				for (const r of Array.isArray(v) ? v : [v]) rows.push(r);
				return { onConflictDoNothing: async () => undefined };
			},
		}),
	};
	return { db, rows };
}

const KEY_ENV = "ALETHIA_CRED_ENCRYPTION_KEY";
const prevKey = process.env[KEY_ENV];

describe("the demo seed's alerts", () => {
	// The webhook's URL is encrypted like any destination's, so the seed needs a credential key.
	beforeEach(() => {
		process.env[KEY_ENV] = randomBytes(32).toString("base64");
	});
	afterEach(() => {
		if (prevKey === undefined) delete process.env[KEY_ENV];
		else process.env[KEY_ENV] = prevKey;
	});

	it("routes the six recommended rules and carries every alert state the page draws", async () => {
		const { db, rows } = recordingDb();
		const id = makeIds("demo-test");
		const ctx = { db, ownerId: "o", orgId: "org-1", ownerEmail: "a@b.io", slug: "demo-test", id, now: new Date("2026-12-27T12:00:00Z") };
		const seeded = PROJECTS.map((p) => ({
			project: p,
			projectId: id(`project:${p.key}`),
			envs: p.environments.map((env) => ({ env, envId: id(`env:${p.key}/${env.stage}`) })),
		}));
		// The recording db stands in for drizzle's: only insert().values().onConflictDoNothing() is read.
		await seedAlerts({ ...ctx, db: db as never }, seeded);

		const channels = rows.filter((r) => r.type === "email" || r.type === "webhook");
		expect(channels.map((c) => c.name)).toEqual(["Owners and admins", "Platform on-call webhook"]);
		const webhook = channels[1];
		// The URL never sits in the config: it is in the encrypted secret.
		expect(JSON.stringify(webhook?.config)).not.toContain("hooks.acme.example");
		expect(webhook?.secret).toMatchObject({ v: expect.anything(), data: expect.any(String) });

		const rules = rows.filter((r) => Array.isArray(r.event_patterns));
		expect(rules.map((r) => r.name)).toEqual(RECOMMENDED_RULES.map((r) => r.name));

		const alerts = rows.filter((r) => typeof r.signal === "string");
		const bySignal = new Map(alerts.map((a) => [a.signal, a]));
		expect(bySignal.get("system.project.drift")).toMatchObject({ status: "open", environment_id: id("env:data-platform/production") });
		expect(bySignal.get("system.approval.waiting")).toMatchObject({ status: "acknowledged", acknowledged_at: expect.any(Date) });
		expect(bySignal.get("system.usage.threshold")).toMatchObject({ status: "snoozed", snoozed_until: expect.any(Date) });
		expect(bySignal.get("system.deploy.failed")).toMatchObject({ status: "resolved", resolved_reason: "auto" });
		expect(bySignal.get("system.alerts.destination_failing")).toMatchObject({ status: "open", subject_key: `channel:${webhook?.id}` });
		expect(bySignal.get("system.alerts.rule_noisy")).toMatchObject({ status: "open", rule_key: "builtin:problems-with-alerting" });

		const deliveries = rows.filter((r) => typeof r.event_key === "string");
		const dead = deliveries.filter((d) => d.status === "dead");
		expect(dead).toHaveLength(1);
		expect(dead[0]).toMatchObject({ channel_id: webhook?.id, alert_id: id("alert:drift") });
		const lastHour = deliveries.filter((d) => d.created_at instanceof Date && ctx.now.getTime() - d.created_at.getTime() < 3_600_000);
		expect(lastHour.length).toBeGreaterThanOrEqual(14);
	});

	it("skips an alert whose environment the seed did not create", async () => {
		const { db, rows } = recordingDb();
		const ctx = { db, ownerId: "o", orgId: "org-1", ownerEmail: "a@b.io", slug: "s", id: makeIds("s"), now: new Date() };
		await seedAlerts({ ...ctx, db: db as never }, []);
		const signals = rows.filter((r) => typeof r.signal === "string").map((r) => r.signal);
		expect(signals).not.toContain("system.project.drift");
		expect(signals).not.toContain("system.deploy.failed");
	});
});
