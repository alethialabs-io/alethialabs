// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Integration (#8143): what an organization whose gift or Enterprise contract ended may claim, against
// REAL Postgres and the real claim_next_job (programmables.sql, lapsed_claim_verdict).
//
// The rule: teardown and read-only jobs (DESTROY, PLAN, DETECT_DRIFT, …) are ALWAYS claimable, on the
// org's own runners and on the managed pool, whatever the plan cap. Teardown never waits at all; the
// read-only jobs are held to their own cap of 4 in flight (#8153). Every other job follows Hobby's limits:
// 2 at a time across the org; on the org's own runners only for a 14-day wind-down after the lapse,
// after which a job only they could run is FAILED with a reason, and one the managed pool can run is
// left for it. Concurrent claimers are serialized per org by an advisory lock, so they cannot together
// pass Hobby's concurrency.
//
// Isolation: every scenario uses a fresh organization; self runners claim only their own org's jobs,
// and the managed scenario filters its claims to its own cloud identity (as pool-cap-toctou does).

import { randomUUID } from "node:crypto";
import { eq, inArray, sql } from "drizzle-orm";
import postgres from "postgres";
import { afterEach, expect, it, vi } from "vitest";
import { describeIfDb } from "./db";

// recordJobFailed raises the job-failed alert; this file is about the claim, not the alert fan-out.
vi.mock("@/lib/alerts/emit", () => ({ emitAlertEventSafe: vi.fn() }));

import { POST as claimPost } from "@/app/api/jobs/claim/route";
import { getServiceDb } from "@/lib/db";
import {
	cloudIdentities,
	enterpriseActivation,
	jobs,
	organization,
	planCredit,
	runners,
} from "@/lib/db/schema";
import type { ProvisionJobType } from "@/lib/db/schema/enums";
import { hashRunnerToken } from "@/lib/runners/auth";

const DAY_MS = 24 * 60 * 60 * 1000;

const orgs: string[] = [];

/** A fresh organization whose gifted Pro ended `daysAgo` days ago, with nothing after it. */
async function lapsedOrg(daysAgo: number): Promise<string> {
	const id = randomUUID();
	orgs.push(id);
	const db = getServiceDb();
	await db.insert(organization).values({ id, name: `it-lapsed-${id.slice(0, 8)}` });
	const endsAt = new Date(Date.now() - daysAgo * DAY_MS);
	await db.insert(planCredit).values({
		organizationId: id,
		source: "gift",
		plan: "team",
		mode: "granted",
		termDays: 30,
		startsAt: new Date(endsAt.getTime() - 30 * DAY_MS),
		endsAt,
	});
	return id;
}

/** A fresh organization that never held a gift or a contract. */
async function plainOrg(): Promise<string> {
	const id = randomUUID();
	orgs.push(id);
	await getServiceDb().insert(organization).values({ id, name: `it-plain-${id.slice(0, 8)}` });
	return id;
}

/** n ONLINE self runners in `org`; returns [{id, hash, token}]. */
async function selfRunners(org: string, n: number): Promise<{ id: string; hash: string; token: string }[]> {
	const out: { id: string; hash: string; token: string }[] = [];
	for (let i = 0; i < n; i++) {
		const token = `it-lapsed-${randomUUID()}`;
		const hash = hashRunnerToken(token);
		const [r] = await getServiceDb()
			.insert(runners)
			.values({
				user_id: org,
				org_id: org,
				name: `it-lapsed-${org.slice(0, 8)}-${i}`,
				operator: "self",
				provisioning: "registered",
				token_hash: hash,
				status: "ONLINE",
			})
			.returning({ id: runners.id });
		out.push({ id: r.id, hash, token });
	}
	return out;
}

/** One QUEUED job of `type` in `org`, created `ageMs` ago (older first in the claim order). */
async function queue(
	org: string,
	type: ProvisionJobType,
	opts: { requiresSelf?: boolean; cloudId?: string; ageMs?: number } = {},
): Promise<string> {
	const [row] = await getServiceDb()
		.insert(jobs)
		.values({
			user_id: org,
			org_id: org,
			job_type: type,
			status: "QUEUED",
			config_snapshot: {},
			requires_self_runner: opts.requiresSelf ?? false,
			cloud_identity_id: opts.cloudId ?? null,
			created_at: new Date(Date.now() - (opts.ageMs ?? 0)),
		})
		.returning({ id: jobs.id });
	return row.id;
}

/** One claim_next_job call; the claimed (or refused) row's id and status, or null. */
async function claimSql(
	runner: { id: string; hash: string },
	cloudId: string | null = null,
): Promise<{ id: string; status: string; error_message: string | null } | null> {
	const rows = await getServiceDb().execute<{ id: string; status: string; error_message: string | null }>(
		sql`select id, status::text as status, error_message from public.claim_next_job(${runner.id}::uuid, ${runner.hash}, ${cloudId}::uuid)`,
	);
	return rows[0] ?? null;
}

/** A job's status and error. */
async function jobState(id: string): Promise<{ status: string; error: string | null }> {
	const [row] = await getServiceDb()
		.select({ status: jobs.status, error: jobs.error_message })
		.from(jobs)
		.where(eq(jobs.id, id));
	return { status: row.status, error: row.error };
}

describeIfDb("claim_next_job — an organization whose gift or contract ended (#8143)", () => {
	const runnerIds: string[] = [];
	const cloudIds: string[] = [];

	afterEach(async () => {
		const db = getServiceDb();
		if (orgs.length) await db.delete(jobs).where(inArray(jobs.org_id, orgs));
		if (runnerIds.length) await db.delete(runners).where(inArray(runners.id, runnerIds));
		if (cloudIds.length) await db.delete(cloudIdentities).where(inArray(cloudIdentities.id, cloudIds));
		if (orgs.length) {
			await db.delete(enterpriseActivation).where(inArray(enterpriseActivation.organizationId, orgs));
			await db.delete(planCredit).where(inArray(planCredit.organizationId, orgs));
			await db.delete(organization).where(inArray(organization.id, orgs));
		}
		orgs.length = 0;
		runnerIds.length = 0;
		cloudIds.length = 0;
	});

	it("past the wind-down, its own runner still claims DESTROY and PLAN, and fails a DEPLOY only it could run", async () => {
		const org = await lapsedOrg(20);
		const [runner] = await selfRunners(org, 1);
		runnerIds.push(runner.id);
		// The DEPLOY is the OLDEST, so it would be first in line if anything let it through.
		const deploy = await queue(org, "DEPLOY", { requiresSelf: true, ageMs: 60_000 });
		const destroy = await queue(org, "DESTROY", { ageMs: 30_000 });
		const plan = await queue(org, "PLAN");

		const claimed = new Set<string>();
		for (let i = 0; i < 3; i++) {
			const got = await claimSql(runner);
			expect(got).not.toBeNull();
			if (got?.status === "CLAIMED") claimed.add(got.id);
		}
		expect(claimed).toEqual(new Set([destroy, plan]));

		const refused = await jobState(deploy);
		expect(refused.status).toBe("FAILED");
		expect(refused.error).toMatch(/^Your gift ended on \d{1,2} [A-Z][a-z]{2} \d{4}\. Restore Pro to deploy on your own runners; you can still plan and tear down\.$/);

		// Two exempt jobs are in flight — Hobby's concurrency — and a drift check is still claimed.
		const drift = await queue(org, "DETECT_DRIFT");
		expect((await claimSql(runner))?.id).toBe(drift);
	});

	it("past the wind-down, a DEPLOY the managed pool can run is left QUEUED for it, not failed", async () => {
		const org = await lapsedOrg(20);
		const [runner] = await selfRunners(org, 1);
		runnerIds.push(runner.id);
		const deploy = await queue(org, "DEPLOY");
		expect(await claimSql(runner)).toBeNull();
		expect((await jobState(deploy)).status).toBe("QUEUED");
	});

	it("within the wind-down, its own runners take DEPLOYs at Hobby's concurrency, and a DESTROY passes the cap", async () => {
		const org = await lapsedOrg(3);
		const [runner] = await selfRunners(org, 1);
		runnerIds.push(runner.id);
		const deploys = [
			await queue(org, "DEPLOY", { ageMs: 90_000 }),
			await queue(org, "DEPLOY", { ageMs: 80_000 }),
			await queue(org, "DEPLOY", { ageMs: 70_000 }),
		];
		const destroy = await queue(org, "DESTROY");

		expect((await claimSql(runner))?.id).toBe(deploys[0]);
		expect((await claimSql(runner))?.id).toBe(deploys[1]);
		// At 2 in flight the third DEPLOY waits, and does not shadow the DESTROY behind it.
		expect((await claimSql(runner))?.id).toBe(destroy);
		expect(await claimSql(runner)).toBeNull();
		expect((await jobState(deploys[2])).status).toBe("QUEUED");
	});

	it("an ended Enterprise contract follows the same rule, and says so in the reason", async () => {
		const org = await plainOrg();
		const ended = new Date(Date.now() - 20 * DAY_MS);
		await getServiceDb().insert(enterpriseActivation).values({
			kind: "contract",
			contactEmail: "it-contract@example.test",
			salesOwnerEmail: "it-sales@example.test",
			organizationId: org,
			seats: 5,
			termStart: new Date(ended.getTime() - 400 * DAY_MS),
			termEnd: new Date(ended.getTime() - 30 * DAY_MS),
			orderFormKey: "it/order-form.pdf",
			orderFormReference: "IT-1",
			orderFormCountersignedAt: new Date(ended.getTime() - 400 * DAY_MS),
			linkExpiresAt: new Date(ended.getTime() - 380 * DAY_MS),
			state: "ended",
			endedAt: ended,
			createdByEmail: "it-staff@example.test",
		});
		const [runner] = await selfRunners(org, 1);
		runnerIds.push(runner.id);
		const deploy = await queue(org, "DEPLOY", { requiresSelf: true, ageMs: 10_000 });
		const destroy = await queue(org, "DESTROY");

		expect((await claimSql(runner))?.status).toBe("FAILED");
		expect((await jobState(deploy)).error).toMatch(/^Your Enterprise plan ended on /);
		expect((await claimSql(runner))?.id).toBe(destroy);
	});

	it("on the managed pool, a lapsed org's DESTROY and PLAN pass the plan cap while a DEPLOY waits at it", async () => {
		const org = await lapsedOrg(20);
		const [identity] = await getServiceDb()
			.insert(cloudIdentities)
			.values({ user_id: org, org_id: org, provider: "hetzner", name: `it-lapsed-${org.slice(0, 8)}` })
			.returning({ id: cloudIdentities.id });
		cloudIds.push(identity.id);
		const managedHash = `h-${randomUUID()}`;
		const [row] = await getServiceDb()
			.insert(runners)
			.values({ name: `it-lapsed-managed-${org.slice(0, 8)}`, operator: "managed", token_hash: managedHash, status: "ONLINE" })
			.returning({ id: runners.id });
		const managed = { id: row.id, hash: managedHash };
		runnerIds.push(managed.id);

		const deploys = [
			await queue(org, "DEPLOY", { cloudId: identity.id, ageMs: 90_000 }),
			await queue(org, "DEPLOY", { cloudId: identity.id, ageMs: 80_000 }),
			await queue(org, "DEPLOY", { cloudId: identity.id, ageMs: 70_000 }),
		];
		const destroy = await queue(org, "DESTROY", { cloudId: identity.id });
		const plan = await queue(org, "PLAN", { cloudId: identity.id });

		const got: string[] = [];
		for (let i = 0; i < 5; i++) {
			const c = await claimSql(managed, identity.id);
			if (c) got.push(c.id);
		}
		// The PLAN jumps the queue (interactive) and counts toward Hobby's 2, so ONE DEPLOY is admitted;
		// the DESTROY then passes the full cap, and the other DEPLOYs wait at it.
		expect(new Set(got)).toEqual(new Set([plan, deploys[0], destroy]));
		expect((await jobState(deploys[1])).status).toBe("QUEUED");
		expect((await jobState(deploys[2])).status).toBe("QUEUED");
	});

	it("caps a lapsed org's read-only jobs at 4 in flight: a 5th PLAN waits while a DESTROY still gets through (#8153)", async () => {
		const org = await lapsedOrg(20);
		const [runner] = await selfRunners(org, 1);
		runnerIds.push(runner.id);
		const plans: string[] = [];
		for (let i = 0; i < 5; i++) plans.push(await queue(org, "PLAN", { ageMs: (10 - i) * 1000 }));
		const destroy = await queue(org, "DESTROY");

		for (let i = 0; i < 4; i++) expect((await claimSql(runner))?.id).toBe(plans[i]);
		// The 5th PLAN is at the head of the queue (interactive priority, older) and waits at the cap;
		// the DESTROY behind it is claimed anyway, and then nothing more.
		expect((await claimSql(runner))?.id).toBe(destroy);
		expect(await claimSql(runner)).toBeNull();
		expect((await jobState(plans[4])).status).toBe("QUEUED");
	});

	it("concurrent claimers cannot together pass the read-only cap either (advisory lock)", async () => {
		const org = await lapsedOrg(20);
		const claimers = await selfRunners(org, 8);
		runnerIds.push(...claimers.map((c) => c.id));
		for (let i = 0; i < 7; i++) await queue(org, "PLAN", { ageMs: (7 - i) * 1000 });

		const url = process.env.ALETHIA_DATABASE_URL ?? "";
		const conns = claimers.map(() => postgres(url, { max: 1, idle_timeout: 2, onnotice: () => {} }));
		try {
			await Promise.all(conns.map((c) => c`select 1`));
			const settled = await Promise.allSettled(
				conns.map((c, i) => c`select id from public.claim_next_job(${claimers[i].id}::uuid, ${claimers[i].hash})`),
			);
			expect(settled.filter((s) => s.status === "rejected")).toEqual([]);
		} finally {
			await Promise.all(conns.map((c) => c.end({ timeout: 5 })));
		}
		const [{ n }] = await getServiceDb().execute<{ n: number }>(
			sql`select count(*)::int as n from public.jobs where org_id = ${org}::uuid and status = 'CLAIMED'`,
		);
		expect(Number(n)).toBe(4);
	});

	it("concurrent own-runner claimers cannot together pass Hobby's concurrency (advisory lock)", async () => {
		const org = await lapsedOrg(3);
		const claimers = await selfRunners(org, 6);
		runnerIds.push(...claimers.map((c) => c.id));
		for (let i = 0; i < 5; i++) await queue(org, "DEPLOY", { ageMs: (5 - i) * 1000 });

		const url = process.env.ALETHIA_DATABASE_URL ?? "";
		const conns = claimers.map(() => postgres(url, { max: 1, idle_timeout: 2, onnotice: () => {} }));
		try {
			await Promise.all(conns.map((c) => c`select 1`));
			const settled = await Promise.allSettled(
				conns.map((c, i) => c`select id from public.claim_next_job(${claimers[i].id}::uuid, ${claimers[i].hash})`),
			);
			expect(settled.filter((s) => s.status === "rejected")).toEqual([]);
		} finally {
			await Promise.all(conns.map((c) => c.end({ timeout: 5 })));
		}
		const [{ n }] = await getServiceDb().execute<{ n: number }>(
			sql`select count(*)::int as n from public.jobs where org_id = ${org}::uuid and status = 'CLAIMED'`,
		);
		expect(Number(n)).toBe(2);
	});

	it("leaves every other organization's own runners uncapped", async () => {
		const org = await plainOrg();
		const [runner] = await selfRunners(org, 1);
		runnerIds.push(runner.id);
		for (let i = 0; i < 3; i++) await queue(org, "DEPLOY", { ageMs: (3 - i) * 1000 });
		for (let i = 0; i < 3; i++) expect((await claimSql(runner))?.status).toBe("CLAIMED");
	});

	it("the claim route finishes a refused job as a failure and hands the runner no job", async () => {
		const org = await lapsedOrg(20);
		const [runner] = await selfRunners(org, 1);
		runnerIds.push(runner.id);
		const deploy = await queue(org, "DEPLOY", { requiresSelf: true });
		const res = await claimPost(
			new Request("https://console.local/api/jobs/claim", {
				method: "POST",
				headers: { "X-Runner-ID": runner.id, "X-Runner-Token": runner.token },
			}),
		);
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ job: null });
		const after = await jobState(deploy);
		expect(after.status).toBe("FAILED");
		expect(after.error).toMatch(/Restore Pro to deploy on your own runners/);
	});
});
