// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Integration: the job claim reads the entitlements ledger for bring-your-own runners, against REAL
// Postgres and the real claim_next_job (programmables.sql, org_byo_switched_off / org_byo_granted in
// lapsed_claim_verdict).
//
//   1. A live staff switch-off of `byoRunners` stops the org's own runners claiming anything new,
//      teardown included. The jobs stay QUEUED (nothing is failed), and revoking the switch-off lets
//      the same runner claim them. A job already claimed is not touched.
//   2. The managed pool is not affected: it never reads the switch-off.
//   3. A switch-off whose window has ended, or that was revoked, changes nothing.
//   4. A live enable keeps a lapsed org's own runners past the wind-down (they would refuse without it).
//   5. With no grant, the verdict is the plan's, exactly as before, for every plan and both operators.

import { randomUUID } from "node:crypto";
import { eq, inArray, sql } from "drizzle-orm";
import { afterEach, expect, it } from "vitest";
import { getServiceDb } from "@/lib/db";
import {
	entitlementGrant,
	type EntitlementGrantInsert,
	jobs,
	organization,
	organizationBilling,
	planCredit,
	runners,
} from "@/lib/db/schema";
import type { BillingPlan, ProvisionJobType } from "@/lib/db/schema/enums";
import { hashRunnerToken } from "@/lib/runners/auth";
import { describeIfDb } from "./db";

const DAY_MS = 24 * 60 * 60 * 1000;
const STAFF = "operator@alethialabs.io";

const orgs: string[] = [];
const runnerIds: string[] = [];

/** A fresh organization that never held a gift or a contract. */
async function plainOrg(): Promise<string> {
	const id = randomUUID();
	orgs.push(id);
	await getServiceDb().insert(organization).values({ id, name: `it-byo-${id.slice(0, 8)}` });
	return id;
}

/** A fresh organization whose gifted Pro ended `daysAgo` days ago, with nothing after it. */
async function lapsedOrg(daysAgo: number): Promise<string> {
	const id = await plainOrg();
	const endsAt = new Date(Date.now() - daysAgo * DAY_MS);
	await getServiceDb()
		.insert(planCredit)
		.values({
			organizationId: id,
			source: "gift",
			plan: "pro",
			mode: "granted",
			termDays: 30,
			startsAt: new Date(endsAt.getTime() - 30 * DAY_MS),
			endsAt,
		});
	return id;
}

/** One ONLINE self runner in `org`. */
async function selfRunner(org: string): Promise<{ id: string; hash: string }> {
	const hash = hashRunnerToken(`it-byo-${randomUUID()}`);
	const [r] = await getServiceDb()
		.insert(runners)
		.values({
			user_id: org,
			org_id: org,
			name: `it-byo-${org.slice(0, 8)}`,
			operator: "self",
			provisioning: "registered",
			token_hash: hash,
			status: "ONLINE",
		})
		.returning({ id: runners.id });
	runnerIds.push(r.id);
	return { id: r.id, hash };
}

/** One QUEUED job of `type` in `org`, only a self runner can run it, created `ageMs` ago. */
async function queue(org: string, type: ProvisionJobType, ageMs = 0): Promise<string> {
	const [row] = await getServiceDb()
		.insert(jobs)
		.values({
			user_id: org,
			org_id: org,
			job_type: type,
			status: "QUEUED",
			config_snapshot: {},
			requires_self_runner: true,
			created_at: new Date(Date.now() - ageMs),
		})
		.returning({ id: jobs.id });
	return row.id;
}

/** One claim_next_job call: the claimed (or refused) row's id and status, or null. */
async function claim(runner: { id: string; hash: string }): Promise<{ id: string; status: string } | null> {
	const rows = await getServiceDb().execute<{ id: string; status: string }>(
		sql`select id, status::text as status from public.claim_next_job(${runner.id}::uuid, ${runner.hash})`,
	);
	return rows[0] ?? null;
}

/** lapsed_claim_verdict for one job type and runner operator. */
async function verdict(org: string, type: ProvisionJobType, operator: "self" | "managed"): Promise<string> {
	const rows = await getServiceDb().execute<{ v: string }>(
		sql`select public.lapsed_claim_verdict(${org}::uuid, ${type}::public.provision_job_type, ${operator}::public.runner_operator) as v`,
	);
	return rows[0].v;
}

/** Records a byoRunners grant for `org` (a staff security switch-off unless `over` says otherwise); answers its id. */
async function grant(org: string, over: Partial<EntitlementGrantInsert> = {}): Promise<string> {
	const [row] = await getServiceDb()
		.insert(entitlementGrant)
		.values({
			organizationId: org,
			featureKey: "byoRunners",
			effect: "disable",
			source: "staff",
			incident: "security",
			catalogLine: "pro",
			catalogVersion: "1",
			reason: "The organization's runner token leaked in a public repository",
			createdBy: STAFF,
			...over,
		})
		.returning({ id: entitlementGrant.id });
	return row.id;
}

/** Revokes grant `id` the way lib/entitlements/staff.ts does. */
async function revoke(id: string): Promise<void> {
	await getServiceDb()
		.update(entitlementGrant)
		.set({ revokedAt: new Date(), revokedBy: STAFF, revokedReason: "Token rotated; runner re-registered" })
		.where(eq(entitlementGrant.id, id));
}

/** A job's status. */
async function status(id: string): Promise<string> {
	const [row] = await getServiceDb().select({ status: jobs.status }).from(jobs).where(eq(jobs.id, id));
	return row.status;
}

describeIfDb("claim_next_job reads the entitlements ledger for bring-your-own runners", () => {
	afterEach(async () => {
		const db = getServiceDb();
		if (orgs.length) await db.delete(jobs).where(inArray(jobs.org_id, orgs));
		if (runnerIds.length) await db.delete(runners).where(inArray(runners.id, runnerIds));
		if (orgs.length) {
			await db.delete(planCredit).where(inArray(planCredit.organizationId, orgs));
			await db.delete(organizationBilling).where(inArray(organizationBilling.organizationId, orgs));
			// Cascades the org's grants (the only delete entitlement_grant allows).
			await db.delete(organization).where(inArray(organization.id, orgs));
		}
		orgs.length = 0;
		runnerIds.length = 0;
	});

	it("a staff switch-off stops the org's own runners taking anything new, teardown included; revoking it resumes them", async () => {
		const org = await plainOrg();
		const runner = await selfRunner(org);
		const running = await queue(org, "DEPLOY", 90_000);
		expect((await claim(runner))?.id).toBe(running);

		const deploy = await queue(org, "DEPLOY", 60_000);
		const destroy = await queue(org, "DESTROY", 30_000);
		const off = await grant(org);

		expect(await claim(runner)).toBeNull();
		expect(await claim(runner)).toBeNull();
		// Held, never failed: the switch-off is reversible and so is what it holds.
		expect(await status(deploy)).toBe("QUEUED");
		expect(await status(destroy)).toBe("QUEUED");
		// The job already claimed before the switch-off is left to finish.
		expect(await status(running)).toBe("CLAIMED");

		await revoke(off);
		const resumed = new Set([(await claim(runner))?.id, (await claim(runner))?.id]);
		expect(resumed).toEqual(new Set([deploy, destroy]));
	});

	it("leaves the managed pool alone: only the org's own runners read the switch-off", async () => {
		const org = await plainOrg();
		await grant(org);
		expect(await verdict(org, "DEPLOY", "self")).toBe("wait");
		expect(await verdict(org, "DESTROY", "self")).toBe("wait");
		expect(await verdict(org, "DEPLOY", "managed")).toBe("admit");
		expect(await verdict(org, "DESTROY", "managed")).toBe("admit");
	});

	it("ignores a switch-off that has ended, has not started, or was revoked", async () => {
		const ended = await plainOrg();
		await grant(ended, { validFrom: new Date(Date.now() - 2 * DAY_MS), validUntil: new Date(Date.now() - DAY_MS) });
		expect(await verdict(ended, "DEPLOY", "self")).toBe("admit");

		const later = await plainOrg();
		await grant(later, { validFrom: new Date(Date.now() + DAY_MS) });
		expect(await verdict(later, "DEPLOY", "self")).toBe("admit");

		const revoked = await plainOrg();
		await revoke(await grant(revoked));
		expect(await verdict(revoked, "DEPLOY", "self")).toBe("admit");

		// Another feature's switch-off is not this one.
		const other = await plainOrg();
		await grant(other, { featureKey: "alerting" });
		expect(await verdict(other, "DEPLOY", "self")).toBe("admit");
	});

	it("a live enable keeps a lapsed org's own runners past the wind-down; without it they refuse", async () => {
		const org = await lapsedOrg(20);
		expect(await verdict(org, "DEPLOY", "self")).toBe("refuse");
		const on = await grant(org, { effect: "enable", source: "contract", incident: null, reason: "Order form 2027-004 keeps own runners" });
		expect(await verdict(org, "DEPLOY", "self")).toBe("admit");
		await revoke(on);
		expect(await verdict(org, "DEPLOY", "self")).toBe("refuse");
	});

	it("a switch-off wins over an enable, as in the resolver", async () => {
		const org = await lapsedOrg(20);
		await grant(org, { effect: "enable", source: "contract", incident: null, reason: "Order form 2027-005 keeps own runners" });
		await grant(org);
		expect(await verdict(org, "DEPLOY", "self")).toBe("wait");
		expect(await verdict(org, "DESTROY", "self")).toBe("wait");
	});

	it("with no grant, answers what the plan answered before, for every plan and both operators", async () => {
		const plans: (BillingPlan | null)[] = [null, "community", "pro", "enterprise"];
		for (const plan of plans) {
			const org = await plainOrg();
			if (plan) await getServiceDb().insert(organizationBilling).values({ organizationId: org, plan, status: "active" });
			for (const operator of ["self", "managed"] as const) {
				for (const type of ["DEPLOY", "DESTROY", "PLAN"] as const) {
					expect(await verdict(org, type, operator), `${plan ?? "no billing row"} ${operator} ${type}`).toBe("admit");
				}
			}
		}
		// The lapse rule is unchanged too (tests/integration/claim-lapsed-org.test.ts holds the rest).
		const lapsed = await lapsedOrg(20);
		expect(await verdict(lapsed, "DEPLOY", "self")).toBe("refuse");
		expect(await verdict(lapsed, "DEPLOY", "managed")).toBe("admit");
		expect(await verdict(lapsed, "DESTROY", "self")).toBe("admit");
		const winding = await lapsedOrg(3);
		expect(await verdict(winding, "DEPLOY", "self")).toBe("admit");
	});
});
