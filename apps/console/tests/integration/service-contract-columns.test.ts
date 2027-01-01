// SPDX-FileCopyrightText: 2027 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Integration (#10798): the design contract's six service columns on project_services, against real
// Postgres. (1) every field round-trips through the component reader the design and the snapshot both
// use (readEnvComponents), and a service that sets none reads back NULL on all six, which
// serviceContractFields turns into no keys; (2) each CHECK refuses the value the contract refuses —
// named in the assertion, so a CHECK that quietly stops firing reds here rather than passing vacuously.

import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { getServiceDb } from "@/lib/db";
import { projectEnvironments, projectServices, projects } from "@/lib/db/schema";
import { serviceContractFields } from "@/lib/projects/service-contract-columns";
import { readEnvComponents } from "@/lib/queries/project-components-read";
import { describeIfDb, refusalText } from "./db";

const ORG = randomUUID();
const USER = randomUUID();
const PROJ = randomUUID();
const ENV = randomUUID();
const API = randomUUID();
const NIGHTLY = randomUUID();
const PLAIN = randomUUID();

const probe = { type: "http" as const, path: "/ready", port: 8080, initial_delay_seconds: 5, period_seconds: 10, failure_threshold: 3 };

describeIfDb("project_services — the design contract's service columns", () => {
	beforeAll(async () => {
		const db = getServiceDb();
		await db.insert(projects).values({
			id: PROJ,
			org_id: ORG,
			user_id: USER,
			project_name: `p-${PROJ}`,
			region: "westeurope",
			iac_version: "1.0",
		});
		await db.insert(projectEnvironments).values({ id: ENV, project_id: PROJ, user_id: USER, name: "production", is_default: true });
		const image = { kind: "image" as const, image: "nginx:1.27" };
		await db.insert(projectServices).values([
			{
				id: API,
				project_id: PROJ,
				environment_id: ENV,
				name: "api",
				source: image,
				readiness_probe: probe,
				liveness_probe: { type: "tcp", port: 8080 },
				disruption_budget: { max_unavailable: 2 },
				autoscale: { min_replicas: 2, max_replicas: 6, cpu_target_percent: 70 },
			},
			{ id: NIGHTLY, project_id: PROJ, environment_id: ENV, name: "nightly", type: "cronjob", source: image, schedule: "*/5 * * * *", retries: 0 },
			{ id: PLAIN, project_id: PROJ, environment_id: ENV, name: "plain", source: image },
		]);
	});

	afterAll(async () => {
		await getServiceDb().delete(projects).where(eq(projects.id, PROJ));
	});

	it("every field round-trips through readEnvComponents; an untouched service reads NULL → no keys", async () => {
		const { services } = await readEnvComponents(getServiceDb(), PROJ, ENV);
		const byName = new Map(services.map((s) => [s.name, s]));
		expect(serviceContractFields(byName.get("api") ?? {})).toEqual({
			readiness_probe: probe,
			liveness_probe: { type: "tcp", port: 8080 },
			disruption_budget: { max_unavailable: 2 },
			autoscale: { min_replicas: 2, max_replicas: 6, cpu_target_percent: 70 },
		});
		// retries 0 is a value, not "unset": it must survive the NULL filter.
		expect(serviceContractFields(byName.get("nightly") ?? {})).toEqual({ schedule: "*/5 * * * *", retries: 0 });
		const plain = byName.get("plain");
		expect(plain?.schedule).toBeNull();
		expect(plain?.autoscale).toBeNull();
		expect(serviceContractFields(plain ?? {})).toEqual({});
	});

	/** Runs one UPDATE that must be refused, and returns Postgres's text for the constraint match. */
	const refused = (id: string, set: ReturnType<typeof sql>) =>
		refusalText(() => getServiceDb().execute(sql`UPDATE project_services SET ${set} WHERE id = ${id}`));

	it.each([
		["retries above 10", NIGHTLY, sql`retries = 11`, "project_services_retries_range"],
		["negative retries", NIGHTLY, sql`retries = -1`, "project_services_retries_range"],
		["a schedule that is not cron", NIGHTLY, sql`schedule = 'every day'`, "project_services_schedule_cron"],
		["a schedule on a deployment", PLAIN, sql`schedule = '@daily'`, "project_services_schedule_cronjob_only"],
		["retries on a deployment", PLAIN, sql`retries = 2`, "project_services_retries_job_only"],
		["autoscale on a cron job", NIGHTLY, sql`autoscale = '{"min_replicas":1,"max_replicas":2,"cpu_target_percent":50}'::jsonb`, "project_services_long_running_only"],
		["a budget on a cron job", NIGHTLY, sql`disruption_budget = '{"max_unavailable":1}'::jsonb`, "project_services_long_running_only"],
		["a budget of 0", PLAIN, sql`disruption_budget = '{"max_unavailable":0}'::jsonb`, "project_services_disruption_budget_min"],
		["a budget with no number", PLAIN, sql`disruption_budget = '{}'::jsonb`, "project_services_disruption_budget_min"],
		["a CPU target under 10", PLAIN, sql`autoscale = '{"min_replicas":1,"max_replicas":2,"cpu_target_percent":5}'::jsonb`, "project_services_autoscale_bounds"],
		["a CPU target over 95", PLAIN, sql`autoscale = '{"min_replicas":1,"max_replicas":2,"cpu_target_percent":99}'::jsonb`, "project_services_autoscale_bounds"],
		["min above max replicas", PLAIN, sql`autoscale = '{"min_replicas":5,"max_replicas":2,"cpu_target_percent":50}'::jsonb`, "project_services_autoscale_bounds"],
		["a probe type outside http|tcp", PLAIN, sql`readiness_probe = '{"type":"exec","port":80}'::jsonb`, "project_services_readiness_probe_shape"],
		["a probe port out of range", PLAIN, sql`liveness_probe = '{"type":"tcp","port":70000}'::jsonb`, "project_services_liveness_probe_shape"],
		["an http probe whose path is a URL", PLAIN, sql`readiness_probe = '{"type":"http","port":80,"path":"http://evil.example/"}'::jsonb`, "project_services_readiness_probe_shape"],
		// A missing key reads as SQL NULL, and a CHECK that evaluates to NULL passes; these pin `IS TRUE`.
		["an http probe with no path", PLAIN, sql`liveness_probe = '{"type":"http","port":80}'::jsonb`, "project_services_liveness_probe_shape"],
		["a probe with no type", PLAIN, sql`readiness_probe = '{"port":80}'::jsonb`, "project_services_readiness_probe_shape"],
		["a probe with no port", PLAIN, sql`readiness_probe = '{"type":"tcp"}'::jsonb`, "project_services_readiness_probe_shape"],
		["autoscale with no CPU target", PLAIN, sql`autoscale = '{"min_replicas":1,"max_replicas":2}'::jsonb`, "project_services_autoscale_bounds"],
	])("refuses %s", async (_label, id, set, constraint) => {
		expect(await refused(id, set)).toContain(constraint);
	});
});
