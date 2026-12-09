// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Integration (EDN-E8, real Postgres): the audit-stream delivery worker's claims about the database,
// which no in-memory model can make (ee/src/audit-stream/worker.test.ts makes the rest).
//
//   1. A row that commits LATE is not skipped. Row A's transaction stays open while row B (a later
//      transaction) commits; nothing is delivered, because A's transaction holds the horizon. Once
//      A commits, A is delivered, then B.
//   2. Events of an organization arrive in `(xact_id, id)` order, each with its stable id.
//   3. The webhook signature verifies with the destination's secret.
//   4. Each status class leads to its state: 503 and 429 are retried (still active, a retry
//      scheduled); 400, 401 and 403 are `invalid`.
//   5. `invalid` never recovers on its own: nothing more is sent, whatever the receiver says.
//   6. Nothing written before the destination's `starts_at` is sent (Q25).
//   7. A destination whose cursor row the retention GC removed records one `audit_stream.gap`.
//
// The worker is the one the ENTERPRISE edition starts (`startEnterpriseWorkers()`, from
// `ee/dist/index.js` — `pnpm -F @alethia/ee build`), over the real service connection and the real
// sealed secrets. Two things are replaced: the HTTP transport (`safeDeliver`, a recorder answering a
// chosen status) and the change notification (a no-op tap), so the worker is driven by its backoff
// timer alone.
//
// TIME IS THE TEST'S, NOT THE CLOCK'S (#9099). The worker's `setInterval` is a fake timer: a test makes
// its destination due, fires one tick by hand (`tick()`), and waits until that tick's pass has FINISHED
// — the supervised loop's heartbeat says so (`getLoopHeartbeats()`, the registry /api/health reads).
// Waiting on a row instead (the cursor reaching the last id) raced the worker: the cursor is written as each batch
// is delivered, but the claim ends only afterwards, and until it ends `next_attempt_at` still holds
// the claim's two-minute lease. One run read the row in that window and saw a timestamp where the
// finished claim writes null.

import { randomBytes, randomUUID } from "node:crypto";
import { and, asc, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";

/** Hoisted state: the edition to restore, the recorded requests and the status to answer. */
interface Hoisted {
	previousEdition: string | undefined;
	sent: { url: string; body: string; signature: string }[];
	answer: number;
}

const h = vi.hoisted((): Hoisted => {
	const previousEdition = process.env.ALETHIA_EDITION;
	// Before ANY import: the edition is decided on the first read of `lib/enterprise`.
	process.env.ALETHIA_EDITION = "enterprise";
	process.env.ALETHIA_CRED_ENCRYPTION_KEY ||= Buffer.from(
		Array.from({ length: 32 }, (_, i) => i * 7 + 3),
	).toString("base64");
	return { previousEdition, sent: [], answer: 200 };
});

vi.mock("@/lib/net/ssrf-guard", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@/lib/net/ssrf-guard")>();
	return {
		...actual,
		safeDeliver: async (url: string, init?: RequestInit): Promise<Response> => {
			const headers = new Headers(init?.headers);
			h.sent.push({
				url,
				body: typeof init?.body === "string" ? init.body : "",
				signature: headers.get("X-Alethia-Signature") ?? "",
			});
			return new Response(null, { status: h.answer });
		},
	};
});
// No LISTEN connection: the worker is driven by its backoff timer here.
vi.mock("@/lib/realtime", () => ({ getChangeTransport: () => ({ tap: () => () => {} }) }));

import { encryptSecret } from "@/lib/crypto/secrets";
import { getServiceDb } from "@/lib/db";
import { auditStreamDestination, authzActivityLog, organization } from "@/lib/db/schema";
import { editionState, type EnterpriseWorkersStop, startEnterpriseWorkers } from "@/lib/enterprise";
import { getLoopHeartbeats, type LoopHeartbeat } from "@/lib/observability/heartbeats";
import { describeIfDb, purgeAuthzActivityLog } from "./db";

// At FILE level, so the edition is restored even when the suite below is skipped.
afterAll(() => {
	if (h.previousEdition === undefined) delete process.env.ALETHIA_EDITION;
	else process.env.ALETHIA_EDITION = h.previousEdition;
});

const ORG = randomUUID();
const ACTOR = randomUUID();
const SECRET = `whsec_${randomBytes(16).toString("hex")}`;
const URL_IN = "https://receiver.example.com/audit";

/** The worker's backoff timer (`TICK_MS` in ee/src/audit-stream/worker.ts); advancing by it fires one tick. */
const TICK_MS = 5_000;

/** How many ticks {@link deliverUntil} fires before giving up. */
const MAX_TICKS = 5;

/**
 * The longest one pass may take: a bound on a hang, never a schedule anything waits out. Generous,
 * because the first pass lazily imports the modules it delivers through, and CI imports are slow.
 */
const PASS_TIMEOUT_MS = 45_000;

/** The worker's supervised loop (`LOOP_ID` in ee/src/audit-stream/worker.ts). */
const DELIVERY_LOOP_ID = "audit-stream-delivery";

/** The delivery loop's heartbeat, or null before the worker's first pass has registered it. */
function deliveryHeartbeat(): LoopHeartbeat | null {
	return getLoopHeartbeats().find((hb) => hb.id === DELIVERY_LOOP_ID) ?? null;
}

/** How many passes the delivery loop has started so far. */
function passesStarted(): number {
	return deliveryHeartbeat()?.runs ?? 0;
}

/**
 * Whether the last pass the loop started has ended: `superviseLoop` stamps `lastRunAt` as a pass
 * starts and `lastSuccessAt` or `lastErrorAt` (never earlier) as it ends. Under controlled time a
 * tick starts exactly one pass — nothing else asks for one, the change notification being a no-op —
 * so no second pass can start in the same millisecond the first one ended.
 */
function lastPassEnded(hb: LoopHeartbeat): boolean {
	const started = hb.lastRunAt;
	if (started === null) return false;
	return [hb.lastSuccessAt, hb.lastErrorAt].some((at) => at !== null && at >= started);
}

/** Waits until the loop has started a pass after `since` passes, and that pass has ended. */
async function passesSettled(since: number): Promise<void> {
	const deadline = Date.now() + PASS_TIMEOUT_MS;
	for (;;) {
		const hb = deliveryHeartbeat();
		if (hb !== null && hb.runs > since && lastPassEnded(hb)) {
			if (hb.lastErrorAt !== null && hb.lastErrorAt >= (hb.lastRunAt ?? "")) {
				throw new Error(`the delivery pass threw: ${hb.lastError ?? "unknown error"}`);
			}
			return;
		}
		if (Date.now() > deadline) {
			throw new Error(`timed out waiting for the delivery pass (since ${since}, heartbeat ${JSON.stringify(hb)})`);
		}
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

/** Fires one tick of the worker's backoff timer and waits until the pass it started has ended. */
async function tick(): Promise<void> {
	const since = passesStarted();
	vi.advanceTimersByTime(TICK_MS);
	await passesSettled(since);
}

/**
 * Makes the destination due and ticks until `check` holds, at most {@link MAX_TICKS} times. One tick
 * is enough unless a transaction elsewhere in the database holds the commit horizon, in which case the
 * worker waits for it (`HELD_ROWS_RETRY_MS`) and the next tick catches up.
 */
async function deliverUntil(id: string, what: string, check: () => Promise<boolean>): Promise<void> {
	for (let i = 0; i < MAX_TICKS; i++) {
		await makeDue(id);
		await tick();
		if (await check()) return;
	}
	throw new Error(`${what} did not happen in ${MAX_TICKS} ticks`);
}

/** The event ids delivered to this file's receiver so far, in order. */
function deliveredIds(): string[] {
	return h.sent
		.filter((call) => call.url === URL_IN)
		.flatMap((call) => {
			const parsed: unknown = JSON.parse(call.body);
			if (!Array.isArray(parsed)) return [];
			return parsed.flatMap((event: unknown) =>
				typeof event === "object" && event !== null && "id" in event && typeof event.id === "string" ? [event.id] : [],
			);
		});
}

/** Writes one activity row for the organization and answers its id. */
async function writeActivity(action: string): Promise<number> {
	const [row] = await getServiceDb()
		.insert(authzActivityLog)
		.values({ org_id: ORG, actor_id: ACTOR, action, resource_type: "project", decision: true })
		.returning({ id: authzActivityLog.id });
	if (!row) throw new Error("no activity row");
	return row.id;
}

/** Creates a webhook destination, streaming from now, and answers its id. It is idle until made due. */
async function createDestination(): Promise<string> {
	const [row] = await getServiceDb()
		.insert(auditStreamDestination)
		.values({
			org_id: ORG,
			name: `it-${randomUUID().slice(0, 8)}`,
			kind: "webhook",
			config: { kind: "webhook", url: URL_IN, format: "json_array" },
			secret: encryptSecret({ value: SECRET }),
		})
		.returning({ id: auditStreamDestination.id });
	if (!row) throw new Error("no destination row");
	return row.id;
}

/** The destination's bookkeeping. */
async function destination(id: string) {
	const [row] = await getServiceDb()
		.select({
			state: auditStreamDestination.state,
			failures: auditStreamDestination.consecutive_failures,
			cursorId: auditStreamDestination.cursor_id,
			nextAttemptAt: auditStreamDestination.next_attempt_at,
			lastError: auditStreamDestination.last_error,
		})
		.from(auditStreamDestination)
		.where(eq(auditStreamDestination.id, id));
	if (!row) throw new Error("no destination");
	return row;
}

/**
 * Makes the destination due now, so the next tick of the backoff timer claims it — unless a claim
 * holds it. A claim's lease is `next_attempt_at` two minutes ahead; moving it to now would let a
 * second claim send the same batch while the first is still in flight (a duplicate the at-least-once
 * contract allows, and the order assertions here would read as a failure).
 */
async function makeDue(id: string): Promise<void> {
	await getServiceDb()
		.update(auditStreamDestination)
		.set({ next_attempt_at: sql`now()` })
		.where(
			and(
				eq(auditStreamDestination.id, id),
				sql`(${auditStreamDestination.next_attempt_at} is null or ${auditStreamDestination.next_attempt_at} < now() + interval '60 seconds')`,
			),
		);
}

/** The signature check a receiver makes (reference/api/identity/audit-stream.mdx). */
async function verifies(header: string, body: string): Promise<boolean> {
	const { createHmac, timingSafeEqual } = await import("node:crypto");
	const parts = header.split(",").map((part) => part.split("=", 2));
	const t = Number(parts.find(([key]) => key === "t")?.[1]);
	if (!Number.isFinite(t) || Math.abs(Date.now() / 1000 - t) > 300) return false;
	const expected = createHmac("sha256", SECRET).update(`${t}.${body}`).digest();
	return parts.some(([key, value]) => key === "v1" && value?.length === 64 && timingSafeEqual(Buffer.from(value, "hex"), expected));
}

describeIfDb("audit-stream delivery (real Postgres, enterprise edition)", () => {
	let stop: EnterpriseWorkersStop | null = null;

	beforeAll(async () => {
		// A missing or broken ee/dist fails the load rather than skipping into the community edition.
		if (editionState().kind !== "enterprise") throw new Error("the enterprise edition did not load");
		await getServiceDb().insert(organization).values({ id: ORG, name: `it-audit-stream-${ORG.slice(0, 8)}` });
		// Only the interval is faked: the database driver's own timers, and `Date`, stay real.
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
		const since = passesStarted();
		stop = startEnterpriseWorkers();
		// The worker's boot pass claims every idle destination. Let it finish over an empty table
		// first, so it cannot claim a destination a test creates and race the test's own trigger.
		await passesSettled(since);
	}, 60_000);

	beforeEach(async () => {
		h.sent.length = 0;
		h.answer = 200;
		await getServiceDb().delete(auditStreamDestination).where(eq(auditStreamDestination.org_id, ORG));
	});

	afterAll(async () => {
		await stop?.();
		vi.useRealTimers();
		await getServiceDb().delete(organization).where(eq(organization.id, ORG));
		await purgeAuthzActivityLog(eq(authzActivityLog.org_id, ORG));
	});

	it("sends nothing written before the destination existed, then the rest in order, signed", async () => {
		await writeActivity("it.before");
		const id = await createDestination();
		const a = await writeActivity("it.a");
		const b = await writeActivity("it.b");
		await deliverUntil(id, "the delivery", async () => (await destination(id)).cursorId === b);
		expect(deliveredIds()).toEqual([`${ORG}:${a}`, `${ORG}:${b}`]);
		const call = h.sent.find((c) => c.url === URL_IN);
		expect(await verifies(call?.signature ?? "", call?.body ?? "")).toBe(true);
		// The pass has finished, so the claim has ended: caught up with nothing held, the destination
		// is idle until its log grows — no lease left on it and no retry armed.
		expect(await destination(id)).toMatchObject({ state: "active", failures: 0, nextAttemptAt: null });
	}, 60_000);

	it("holds a row whose transaction commits late, then delivers it before the row that committed first", async () => {
		const id = await createDestination();
		let release: () => void = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let opened: () => void = () => {};
		const isOpen = new Promise<void>((resolve) => {
			opened = resolve;
		});
		let lateId = 0;
		const late = getServiceDb().transaction(async (tx) => {
			const [row] = await tx
				.insert(authzActivityLog)
				.values({ org_id: ORG, actor_id: ACTOR, action: "it.late", resource_type: "project", decision: true })
				.returning({ id: authzActivityLog.id });
			lateId = row?.id ?? 0;
			opened();
			await gate;
		});
		await isOpen;
		const early = await writeActivity("it.early");
		await makeDue(id);
		await tick();
		expect(deliveredIds()).toEqual([]);
		expect((await destination(id)).cursorId).toBeNull();

		release();
		await late;
		await deliverUntil(id, "the held rows", async () => (await destination(id)).cursorId === early);
		expect(lateId).toBeLessThan(early);
		expect(deliveredIds()).toEqual([`${ORG}:${lateId}`, `${ORG}:${early}`]);
	}, 60_000);

	const statusCases: [number, "active" | "invalid", boolean][] = [
		[503, "active", true],
		[429, "active", true],
		[400, "invalid", false],
		[401, "invalid", false],
		[403, "invalid", false],
	];
	it.each(statusCases)(
		"answers HTTP %i with state %s",
		async (status, state, retried) => {
			const id = await createDestination();
			await writeActivity(`it.status-${status}`);
			h.answer = status;
			await deliverUntil(id, "the failed attempt", async () => (await destination(id)).failures === 1);
			const row = await destination(id);
			expect(row.state).toBe(state);
			expect(row.cursorId).toBeNull();
			expect(row.lastError).toContain(`HTTP ${status}`);
			expect(row.nextAttemptAt !== null).toBe(retried);
		},
		60_000,
	);

	it("never brings an invalid destination back on its own", async () => {
		const id = await createDestination();
		await writeActivity("it.refused");
		h.answer = 401;
		await deliverUntil(id, "the refusal", async () => (await destination(id)).state === "invalid");

		h.answer = 200;
		h.sent.length = 0;
		await writeActivity("it.after-refusal");
		await makeDue(id);
		await tick();
		expect(deliveredIds()).toEqual([]);
		expect((await destination(id)).state).toBe("invalid");
		const changes = await getServiceDb()
			.select({ reason: authzActivityLog.reason })
			.from(authzActivityLog)
			.where(
				and(
					eq(authzActivityLog.org_id, ORG),
					eq(authzActivityLog.action, "audit_stream.state_changed"),
					eq(authzActivityLog.resource_id, id),
				),
			)
			.orderBy(asc(authzActivityLog.id));
		expect(changes.map((c) => c.reason)).toEqual(["active → invalid: The webhook answered HTTP 401"]);
	}, 60_000);

	it("records one retention gap when the cursor row is gone", async () => {
		const id = await createDestination();
		await getServiceDb()
			.update(auditStreamDestination)
			.set({
				cursor_xact_id: 1,
				cursor_id: -1,
				starts_at: sql`now() - interval '400 days'`,
				last_success_at: sql`now() - interval '400 days'`,
				next_attempt_at: sql`now()`,
			})
			.where(eq(auditStreamDestination.id, id));
		/** The gap events recorded for the destination. */
		const gaps = () =>
			getServiceDb()
				.select({ reason: authzActivityLog.reason })
				.from(authzActivityLog)
				.where(and(eq(authzActivityLog.action, "audit_stream.gap"), eq(authzActivityLog.resource_id, id)));
		await deliverUntil(id, "the gap event", async () => (await gaps()).length > 0);
		await makeDue(id);
		await tick();
		const recorded = await gaps();
		expect(recorded).toHaveLength(1);
		expect(recorded[0]?.reason).toMatch(/^retention: /);
	}, 60_000);
});
