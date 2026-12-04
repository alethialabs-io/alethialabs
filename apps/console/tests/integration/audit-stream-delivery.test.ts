// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Integration (EDN-E8, real Postgres): the audit-stream delivery worker's claims about the database,
// which no in-memory model can make (ee/src/audit-stream/worker.test.ts makes the rest).
//
//   1. A row that commits LATE is not skipped. Row A's transaction stays open while row B (a later
//      transaction) commits; a pass delivers neither, because A's transaction holds the horizon. Once
//      A commits, the next pass delivers A then B.
//   2. Events of an organization arrive in `(xact_id, id)` order, each with its stable id.
//   3. The webhook signature verifies with the destination's secret.
//   4. Each status class leads to its state: 2xx active, 503 and 429 retried (still active, a retry
//      scheduled), 400, 401 and 403 invalid.
//   5. `invalid` never recovers on its own: a later pass sends nothing, whatever the receiver says.
//   6. Nothing written before the destination's `starts_at` is sent (Q25).
//   7. A destination whose cursor row the retention GC removed records one `audit_stream.gap`.
//
// The worker is the enterprise module's own source (ee/src/audit-stream/), run over the service
// connection; only the HTTP transport is replaced, by a recorder that answers a chosen status.

import { randomBytes, randomUUID } from "node:crypto";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";

vi.hoisted(() => {
	process.env.ALETHIA_CRED_ENCRYPTION_KEY ||= randomBytes(32).toString("base64");
});

import { decryptSecret, encryptSecret } from "@/lib/crypto/secrets";
import { getServiceDb } from "@/lib/db";
import { auditStreamDestination, authzActivityLog, organization } from "@/lib/db/schema";
import { SIGNATURE_HEADER, verifyWebhookSignature } from "../../../../ee/src/audit-stream/signature";
import { type AuditStreamDeps, type DeliverInit, runPass } from "../../../../ee/src/audit-stream/worker";
import { describeIfDb, purgeAuthzActivityLog } from "./db";

const ORG = randomUUID();
const ACTOR = randomUUID();
const SECRET = `whsec_${randomBytes(16).toString("hex")}`;

/** One recorded request. */
interface Sent {
	url: string;
	init: DeliverInit;
}

const sent: Sent[] = [];
let answer = 200;

const deps: AuditStreamDeps = {
	db: getServiceDb(),
	openSecret: (envelope) => decryptSecret(envelope),
	safeDeliver: async (url, init) => {
		sent.push({ url, init });
		return { status: answer };
	},
	directDeliver: async () => {
		throw new Error("private delivery is not used here");
	},
	allowPrivate: () => false,
	stsFetch: async () => ({ status: 500, text: "" }),
	oidcIssuer: { configured: () => false, mintToken: async () => "" },
	emailOrgOwners: async () => 0,
	emitAlertEvent: () => {},
	now: () => Date.now(),
	log: () => {},
};

/** One pass over this file's organization. */
function pass(): ReturnType<typeof runPass> {
	return runPass(deps, { kind: "org", orgId: ORG }, new Map());
}

/** The event ids delivered so far, in order. */
function deliveredIds(): string[] {
	return sent.flatMap((call) => {
		const parsed: unknown = JSON.parse(call.init.body);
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

/** Creates a webhook destination, streaming from now, and answers its id. */
async function createDestination(): Promise<string> {
	const [row] = await getServiceDb()
		.insert(auditStreamDestination)
		.values({
			org_id: ORG,
			name: `it-${randomUUID().slice(0, 8)}`,
			kind: "webhook",
			config: { kind: "webhook", url: "https://receiver.example.com/audit", format: "json_array" },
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

/** Makes every destination of the organization due now (skips the backoff wait). */
async function makeDue(): Promise<void> {
	await getServiceDb()
		.update(auditStreamDestination)
		.set({ next_attempt_at: sql`now()` })
		.where(eq(auditStreamDestination.org_id, ORG));
}

describeIfDb("audit-stream delivery (real Postgres)", () => {
	beforeAll(async () => {
		await getServiceDb().insert(organization).values({ id: ORG, name: `it-audit-stream-${ORG.slice(0, 8)}` });
	});

	beforeEach(async () => {
		sent.length = 0;
		answer = 200;
		await getServiceDb().delete(auditStreamDestination).where(eq(auditStreamDestination.org_id, ORG));
	});

	afterAll(async () => {
		await getServiceDb().delete(organization).where(eq(organization.id, ORG));
		await purgeAuthzActivityLog(eq(authzActivityLog.org_id, ORG));
	});

	it("sends nothing written before the destination existed, then the rest in order, signed", async () => {
		await writeActivity("it.before");
		const id = await createDestination();
		const a = await writeActivity("it.a");
		const b = await writeActivity("it.b");
		const result = await pass();
		expect(result.failed).toBe(0);
		expect(deliveredIds()).toEqual([`${ORG}:${a}`, `${ORG}:${b}`]);
		const call = sent[0];
		expect(call?.url).toBe("https://receiver.example.com/audit");
		const header = call?.init.headers[SIGNATURE_HEADER] ?? "";
		expect(verifyWebhookSignature(SECRET, header, call?.init.body ?? "", Math.floor(Date.now() / 1000))).toBe(true);
		expect(await destination(id)).toMatchObject({ state: "active", failures: 0, cursorId: b, nextAttemptAt: null });
	});

	it("holds a row whose transaction commits late, then delivers it before the row that committed first", async () => {
		const id = await createDestination();
		let release: () => void = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let lateId = 0;
		let opened: () => void = () => {};
		const isOpen = new Promise<void>((resolve) => {
			opened = resolve;
		});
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

		await pass();
		expect(sent).toHaveLength(0);
		const held = await destination(id);
		expect(held.cursorId).toBeNull();
		expect(held.nextAttemptAt).not.toBeNull(); // it looks again shortly rather than going idle

		release();
		await late;
		await makeDue();
		await pass();
		expect(lateId).toBeLessThan(early);
		expect(deliveredIds()).toEqual([`${ORG}:${lateId}`, `${ORG}:${early}`]);
		expect((await destination(id)).cursorId).toBe(early);
	});

	const statusCases: [number, "active" | "invalid", boolean][] = [
		[503, "active", true],
		[429, "active", true],
		[400, "invalid", false],
		[401, "invalid", false],
		[403, "invalid", false],
	];
	it.each(statusCases)("answers HTTP %i with state %s", async (status, state, retried) => {
		const id = await createDestination();
		await writeActivity(`it.status-${status}`);
		answer = status;
		await pass();
		const row = await destination(id);
		expect(row.state).toBe(state);
		expect(row.failures).toBe(1);
		expect(row.cursorId).toBeNull();
		expect(row.lastError).toContain(`HTTP ${status}`);
		expect(row.nextAttemptAt !== null).toBe(retried);
	});

	it("never brings an invalid destination back on its own", async () => {
		const id = await createDestination();
		await writeActivity("it.refused");
		answer = 401;
		await pass();
		expect((await destination(id)).state).toBe("invalid");

		answer = 200;
		sent.length = 0;
		await writeActivity("it.after-refusal");
		await makeDue();
		await pass();
		await runPass(deps, { kind: "all" }, new Map());
		expect(sent.filter((call) => call.url === "https://receiver.example.com/audit")).toHaveLength(0);
		expect((await destination(id)).state).toBe("invalid");
		const changes = await getServiceDb()
			.select({ reason: authzActivityLog.reason })
			.from(authzActivityLog)
			.where(and(eq(authzActivityLog.org_id, ORG), eq(authzActivityLog.action, "audit_stream.state_changed"), eq(authzActivityLog.resource_id, id)))
			.orderBy(asc(authzActivityLog.id));
		expect(changes.map((c) => c.reason)).toEqual(["active → invalid: The webhook answered HTTP 401"]);
	});

	it("records one retention gap when the cursor row is gone", async () => {
		const id = await createDestination();
		await getServiceDb()
			.update(auditStreamDestination)
			.set({
				cursor_xact_id: 1,
				cursor_id: -1,
				starts_at: sql`now() - interval '400 days'`,
				last_success_at: sql`now() - interval '400 days'`,
			})
			.where(eq(auditStreamDestination.id, id));
		await pass();
		await makeDue();
		await pass();
		const gaps = await getServiceDb()
			.select({ reason: authzActivityLog.reason })
			.from(authzActivityLog)
			.where(and(eq(authzActivityLog.action, "audit_stream.gap"), inArray(authzActivityLog.resource_id, [id])));
		expect(gaps).toHaveLength(1);
		expect(gaps[0]?.reason).toMatch(/^retention: /);
	});
});
