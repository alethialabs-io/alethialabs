// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The PROMOTION machine against real Postgres (PX-L5c, #9389; spec §4.4 step 3): the database tier of
// the state-machine exercise.
//
// Every write of `environment_promotions.status` goes through `transitionPromotion`
// (lib/promotions/transition.ts), a compare-and-set on the declared event's from-set
// (lib/state-machines/promotion.ts). This file races that write path under the spec's ceiling of 16
// concurrent actors and checks what Postgres let through against the table:
//
//   I1  a terminal promotion (SUCCEEDED FAILED BLOCKED CANCELLED) never changes, whatever races it;
//   I4  only a DEPLOYING promotion becomes SUCCEEDED, so none succeeds without its DEPLOY;
//   and every set of moves the database applied is a legal path of the table from where the round
//   began to where it ended.
//
// It also drives the real lifecycle where the old writes were unguarded: a DEPLOY success reported
// after a cancel used to mark the promotion SUCCEEDED.
//
// Every round is seeded; a failure names the seed (EXERCISE_STATE_SEED) and the moves it took.

import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { getServiceDb } from "@/lib/db";
import { environmentPromotions, jobs, projectEnvironments, projects } from "@/lib/db/schema";
import type { PromotionStatus } from "@/lib/db/schema/enums";
import { finalizePromotionOnDeploy } from "@/lib/promotions/lifecycle";
import { transitionPromotion } from "@/lib/promotions/transition";
import { PROMOTION_EVENTS, PROMOTION_MACHINE, PROMOTION_TERMINAL, type PromotionEvent } from "@/lib/state-machines/promotion";
import { eventsOf, step } from "@/lib/state-machines/table";
import { actorDatabase, DB_ACTORS, fulfilled, pick, race, runSettings, seededRandom } from "../exercise/state/invariants-db";
import { describeIfDb } from "./db";

const ORG = randomUUID();
const TERMINAL: readonly PromotionStatus[] = PROMOTION_TERMINAL;
/** The states a round may begin in: every state an event leaves. */
const OPEN: readonly PromotionStatus[] = ["PENDING_PLAN", "PENDING_APPROVAL", "DEPLOYING"];
const EVENTS = eventsOf(PROMOTION_MACHINE);

let projectId: string;
let sourceId: string;
const actors = actorDatabase();
const db = () => getServiceDb();

/** A fresh target environment: the one-active-per-target index allows one open promotion on each. */
async function seedTarget(): Promise<string> {
	const [t] = await db()
		.insert(projectEnvironments)
		.values({ project_id: projectId, user_id: ORG, name: `t-${randomUUID().slice(0, 8)}`, status: "ACTIVE", is_default: false })
		.returning({ id: projectEnvironments.id });
	return t.id;
}

/** A promotion into a fresh target, in `status`, optionally backed by a DEPLOY job; returns its id. */
async function seedPromotion(status: PromotionStatus, deployJobId: string | null = null): Promise<string> {
	const targetId = await seedTarget();
	const [p] = await db()
		.insert(environmentPromotions)
		.values({
			project_id: projectId,
			user_id: ORG,
			org_id: ORG,
			source_environment_id: sourceId,
			target_environment_id: targetId,
			deploy_job_id: deployJobId,
			status,
		})
		.returning({ id: environmentPromotions.id });
	return p.id;
}

/** A DEPLOY job of this project; returns its id. */
async function seedDeployJob(): Promise<string> {
	const [j] = await db()
		.insert(jobs)
		.values({ user_id: ORG, org_id: ORG, project_id: projectId, job_type: "DEPLOY", status: "PROCESSING", config_snapshot: {} })
		.returning({ id: jobs.id });
	return j.id;
}

/** A promotion's status, freshly read. */
async function statusOf(promotionId: string): Promise<PromotionStatus | undefined> {
	const [row] = await db()
		.select({ status: environmentPromotions.status })
		.from(environmentPromotions)
		.where(eq(environmentPromotions.id, promotionId));
	return row?.status;
}

/** Fires `event` at one promotion on an actor's own connection; whether it moved the row. */
function fire(promotionId: string, event: PromotionEvent): Promise<boolean> {
	return transitionPromotion(actors.db, eq(environmentPromotions.id, promotionId), event);
}

/**
 * Whether the applied events can be ordered into a legal path of the table from `start` to `end`:
 * what a set of compare-and-sets that each held must be. A depth-first search over the multiset.
 */
function legalPath(start: PromotionStatus, applied: readonly PromotionEvent[], end: PromotionStatus): boolean {
	const seen = new Set<string>();
	const go = (state: PromotionStatus, left: readonly PromotionEvent[]): boolean => {
		if (left.length === 0) return state === end;
		const key = `${state}|${[...left].sort().join(",")}`;
		if (seen.has(key)) return false;
		seen.add(key);
		for (let i = 0; i < left.length; i++) {
			if (left.indexOf(left[i]) !== i) continue;
			const r = step(PROMOTION_MACHINE, state, left[i]);
			if (r.ok && go(r.to, [...left.slice(0, i), ...left.slice(i + 1)])) return true;
		}
		return false;
	};
	return go(start, applied);
}

describeIfDb("exercise · the promotion machine against real Postgres (I1 I4)", () => {
	beforeAll(async () => {
		const [p] = await db()
			.insert(projects)
			.values({ user_id: ORG, org_id: ORG, project_name: `px-promo-${ORG.slice(0, 6)}`, region: "eu-central-1", iac_version: "1.9.5" })
			.returning({ id: projects.id });
		projectId = p.id;
		const [s] = await db()
			.insert(projectEnvironments)
			.values({ project_id: projectId, user_id: ORG, name: "dev", status: "ACTIVE", is_default: true })
			.returning({ id: projectEnvironments.id });
		sourceId = s.id;
	});

	afterAll(async () => {
		// Promotions and environments cascade off the project; the jobs are this org's own.
		await db().delete(environmentPromotions).where(eq(environmentPromotions.project_id, projectId));
		await db().delete(jobs).where(eq(jobs.org_id, ORG));
		await db().delete(projects).where(eq(projects.id, projectId));
		await actors.close();
	});

	it(`[I1] [I4] ${DB_ACTORS} concurrent actors firing seeded events only ever take a legal path of the table`, async () => {
		const { seed, sequences } = runSettings(24);
		const violations: string[] = [];
		for (let n = 0; n < sequences && violations.length === 0; n++) {
			const rng = seededRandom(seed + n);
			const start = pick(rng, OPEN);
			const id = await seedPromotion(start);
			const events = Array.from({ length: DB_ACTORS }, () => pick(rng, EVENTS));
			const results = await race(DB_ACTORS, (i) => fire(id, events[i]).then((moved) => ({ event: events[i], moved })));
			const done = fulfilled(results);
			if (done.length !== DB_ACTORS) violations.push(`seed ${seed + n}: ${DB_ACTORS - done.length} actor(s) threw`);
			const applied = done.filter((d) => d.moved).map((d) => d.event);
			const end = await statusOf(id);
			if (end === undefined) {
				violations.push(`seed ${seed + n}: the promotion is gone`);
				continue;
			}
			const trail = `seed ${seed + n}: ${start} + [${events.join(" ")}] applied [${applied.join(" ")}] → ${end}`;
			if (!legalPath(start, applied, end)) violations.push(`no legal path: ${trail}`);
			const intoTerminal = applied.filter((e) => TERMINAL.some((t) => t === PROMOTION_EVENTS[e].to));
			if (intoTerminal.length > 1) violations.push(`I1: two endings applied: ${trail}`);
			if (end === "SUCCEEDED" && !applied.includes("deploySucceeded")) violations.push(`I4: SUCCEEDED without deploySucceeded: ${trail}`);
			// [I1] once it ended, a second wave of every event moves nothing.
			if (TERMINAL.includes(end)) {
				const again = fulfilled(await race(DB_ACTORS, (i) => fire(id, EVENTS[i % EVENTS.length])));
				if (again.some(Boolean)) violations.push(`I1: a terminal ${end} moved again: ${trail}`);
				if ((await statusOf(id)) !== end) violations.push(`I1: terminal ${end} changed: ${trail}`);
			}
		}
		expect(violations).toEqual([]);
	});

	it(`[I1] a cancel racing ${DB_ACTORS / 2} DEPLOY successes: exactly one ending wins, and it stays`, async () => {
		const id = await seedPromotion("DEPLOYING");
		const events: PromotionEvent[] = Array.from({ length: DB_ACTORS }, (_, i) => (i % 2 === 0 ? "cancel" : "deploySucceeded"));
		const moved = fulfilled(await race(DB_ACTORS, (i) => fire(id, events[i])));
		expect(moved.filter(Boolean)).toHaveLength(1);
		const end = await statusOf(id);
		expect(["CANCELLED", "SUCCEEDED"]).toContain(end);
		expect(fulfilled(await race(DB_ACTORS, (i) => fire(id, events[i]))).some(Boolean)).toBe(false);
		expect(await statusOf(id)).toBe(end);
	});

	it("[I1] a DEPLOY success reported after a cancel leaves the promotion CANCELLED (finalizePromotionOnDeploy)", async () => {
		const deployJobId = await seedDeployJob();
		const id = await seedPromotion("DEPLOYING", deployJobId);
		expect(await fire(id, "cancel")).toBe(true);
		await finalizePromotionOnDeploy(deployJobId);
		expect(await statusOf(id)).toBe("CANCELLED");
		// Positive control: the same report on a promotion still DEPLOYING finalizes it.
		const liveJob = await seedDeployJob();
		const live = await seedPromotion("DEPLOYING", liveJob);
		await finalizePromotionOnDeploy(liveJob);
		expect(await statusOf(live)).toBe("SUCCEEDED");
	});
});
