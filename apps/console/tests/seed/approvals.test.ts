// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The demo seed's approvals (lib/seed/approvals.ts), checked without a database: the rows it writes,
// recorded through a fake that answers the Drizzle calls the seed makes. What the inbox makes of them
// against real Postgres is tests/integration/seed-demo-approvals.test.ts; this holds the shape that
// read depends on:
//   · each waiting request names a NEW plan of its own environment, carrying the request's digest,
//     dated after the seeded deploys (which run 180 minutes before the seed);
//   · the full-review set really is one: a destroy bound to a destroy-mode plan, a plan of more than
//     25 changes, a production deploy;
//   · the requesters are an agent, the CLI and a service token, and the access change's digest is
//     the one the engine computes.

import { getTableName, type Table } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { agentAppFor } from "@/lib/agents/catalog";
import { changeDigest } from "@/lib/approvals/access-change/change";
import type { Db } from "@/lib/db";
import { seedApprovals } from "@/lib/seed/approvals";
import { PROJECTS } from "@/lib/seed/catalog";
import { makeIds } from "@/lib/seed/ids";

/** One row the seed wrote: the table and the values. */
interface Written {
	table: string;
	values: Record<string, unknown>;
}

/** A fake that records every insert and update the seed makes, in order. */
function recordingDb(): { db: Db; written: Written[]; updated: Written[] } {
	const written: Written[] = [];
	const updated: Written[] = [];
	const done = { onConflictDoNothing: async () => undefined, onConflictDoUpdate: async () => undefined };
	const fake = {
		insert: (table: Table) => ({
			values: (v: Record<string, unknown> | Record<string, unknown>[]) => {
				for (const row of Array.isArray(v) ? v : [v]) written.push({ table: getTableName(table), values: row });
				return done;
			},
		}),
		update: (table: Table) => ({
			set: (v: Record<string, unknown>) => ({
				where: async () => {
					updated.push({ table: getTableName(table), values: v });
				},
			}),
		}),
	};
	return { db: fake as unknown as Db, written, updated };
}

const NOW = new Date("2026-12-27T09:00:00Z");
const MINUTE = 60_000;

/** Runs the seed against the recording fake, with the catalog's projects and one env id each. */
async function run() {
	const slug = "demo-unit";
	const id = makeIds(slug);
	const { db, written, updated } = recordingDb();
	const seeded = PROJECTS.map((p) => ({
		project: p,
		projectId: id(`project:${p.key}`),
		envs: p.environments.map((env) => ({ env, envId: id(`project:${p.key}/env/${env.stage}`) })),
	}));
	const connectors = { aws: id("connector:aws"), gcp: id("connector:gcp"), hetzner: id("connector:hetzner") };
	await seedApprovals({ db, ownerId: id("user:owner"), orgId: id("user:owner"), ownerEmail: "dana@acme.example", slug, id, now: NOW }, seeded, connectors);
	const rows = (table: string) => written.filter((w) => w.table === table).map((w) => w.values);
	return { id, rows, updated };
}

describe("the demo seed's approvals", () => {
	it("binds every waiting request to a new plan of its own environment, made after the seeded deploys", async () => {
		const { rows, id } = await run();
		const plans = new Map(rows("jobs").map((j) => [j.id, j]));
		const pending = rows("apply_approvals").filter((a) => a.status === undefined);
		expect(pending).toHaveLength(7);
		// A release names the apply it rolls forward (the environment's latest deploy), not a new plan.
		const release = pending.filter((a) => a.operation === "release");
		expect(release.map((a) => a.plan_job_id)).toEqual([id("job:web-storefront/production/deploy")]);
		const waiting = pending.filter((a) => a.operation !== "release");
		for (const a of waiting) {
			const plan = plans.get(a.plan_job_id);
			expect(plan).toMatchObject({ job_type: "PLAN", status: "SUCCESS", environment_id: a.environment_id, plan_sha256: a.plan_sha256 });
			const createdAt = plan?.created_at;
			expect(createdAt instanceof Date && createdAt.getTime() > NOW.getTime() - 180 * MINUTE).toBe(true);
			expect(plan?.destroy_plan).toBe(a.operation === "destroy");
			const expires = a.expires_at;
			expect(expires instanceof Date && expires.getTime() > NOW.getTime()).toBe(true);
		}
	});

	it("writes a full-review set: a destroy, a plan of more than 25 changes and a production deploy", async () => {
		const { id, rows } = await run();
		const byId = new Map(rows("apply_approvals").map((a) => [a.id, a]));
		const plans = new Map(rows("jobs").map((j) => [j.id, j]));
		expect(byId.get(id("approval:destroy-dev"))?.operation).toBe("destroy");
		const big = plans.get(byId.get(id("approval:checkout-rollout"))?.plan_job_id);
		const meta = big?.execution_metadata;
		const changes = meta && typeof meta === "object" ? Reflect.get(Reflect.get(meta, "plan_result"), "resource_changes") : null;
		expect(Array.isArray(changes) && changes.length).toBeGreaterThan(25);
		expect(byId.get(id("approval:prod-read-replica"))?.environment_id).toBe(id("project:payments-api/env/production"));
	});

	it("asks through an agent, the CLI and a service token, and decides five", async () => {
		const { rows, id, updated } = await run();
		const approvals = rows("apply_approvals");
		expect(new Set(approvals.map((a) => a.requester_credential))).toEqual(new Set(["agent_oauth", "cli_session", "service_token"]));
		// Every agent that asks is one the agent catalogue knows, so Approvals draws its mark.
		const agents = approvals.filter((a) => a.requester_credential === "agent_oauth").map((a) => String(a.requester_credential_ref));
		expect(new Set(agents.map((ref) => agentAppFor(ref)?.slug))).toEqual(new Set(["claude-code", "cursor"]));
		expect(approvals.map((a) => a.status).filter(Boolean).sort()).toEqual(["consumed", "consumed", "consumed", "expired", "rejected"]);
		expect(approvals.find((a) => a.status === "rejected")?.decision_reason).toEqual(expect.any(String));
		// Every consumed approval is bound to the deploy that used them, so Evidence's Approved link and
		// the Jobs page name them — including the one whose run a check stopped.
		expect(updated).toEqual([
			{ table: "jobs", values: { approval_id: id("approval:staging-deploy-used") } },
			{ table: "jobs", values: { approval_id: id("approval:prod-deploy-used") } },
			{ table: "jobs", values: { approval_id: id("approval:staging-deploy-stopped") } },
		]);
		expect(approvals.find((a) => a.id === id("approval:staging-deploy-stopped"))?.consumed_job_id).toBe(id("job:payments-api/staging/deploy-stopped"));
		expect(rows("org_agent_policy")[0]).toMatchObject({ require_different_approver: true, approval_ttl_minutes: 1440 });
	});

	it("records the access change under the digest the engine computes", async () => {
		const { rows } = await run();
		const [change] = rows("access_change_requests");
		expect(change?.change_sha256).toBe(changeDigest("sign_in_policy", { sessionIdleMinutes: 60 }));
		expect(change?.feature).toBe("sign_in_policy");
	});
});
