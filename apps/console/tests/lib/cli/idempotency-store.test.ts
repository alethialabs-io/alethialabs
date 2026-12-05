// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// The Postgres idempotency store and the sweep (CLI-L11b, #6932), on drizzle's proxy driver: the
// statements are built by the same drizzle configuration the service database uses, and each answer
// is scripted. This pins WHAT is sent — the one-statement claim with its takeover condition, the
// claim-token guard on complete and release, the locked batch delete. What those statements then do
// to real rows (two requests racing, expiry, takeover, the sweep) is
// tests/integration/cli-idempotency.test.ts.

import { drizzle } from "drizzle-orm/pg-proxy";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as schema from "@/lib/db/schema";

/** One statement drizzle sent: its SQL and parameters. */
interface Sent {
	sql: string;
	params: unknown[];
}

const proxy = vi.hoisted(() => ({ sent: [] as { sql: string; params: unknown[] }[], answers: [] as unknown[][][] }));

vi.mock("@/lib/db", () => ({
	getServiceDb: () =>
		drizzle(
			async (sql, params) => {
				proxy.sent.push({ sql, params });
				return { rows: proxy.answers.shift() ?? [] };
			},
			{ schema, casing: "snake_case" },
		),
}));

const { postgresIdempotencyStore, CLI_IDEMPOTENCY_TAKEOVER_MS, CLI_IDEMPOTENCY_TTL_MS } = await import(
	"@/lib/cli/idempotency"
);
const { sweepExpiredCliIdempotencyKeys, startCliIdempotencySweeper, CLI_IDEMPOTENCY_SWEEP_BATCH } = await import(
	"@/lib/cli/idempotency-sweep"
);

const INPUT = {
	orgId: "6f1c2c84-3f0e-4f43-9c39-0d2b8f1a0001",
	caller: "user:6f1c2c84-3f0e-4f43-9c39-0d2b8f1a0002",
	keySha256: "a".repeat(64),
	requestSha256: "b".repeat(64),
};
const CLAIM = { id: "6f1c2c84-3f0e-4f43-9c39-0d2b8f1a0010", claimToken: "6f1c2c84-3f0e-4f43-9c39-0d2b8f1a0011" };

beforeEach(() => {
	proxy.sent.length = 0;
	proxy.answers.length = 0;
});

/** The statements sent so far. */
function sent(): Sent[] {
	return proxy.sent;
}

describe("postgresIdempotencyStore.claim", () => {
	it("takes the key in one upsert whose update fires only for an expired row or a stale claim on the same request", async () => {
		proxy.answers.push([[CLAIM.id, CLAIM.claimToken]]);
		const outcome = await postgresIdempotencyStore.claim(INPUT);
		expect(outcome).toEqual({ kind: "claimed", id: CLAIM.id, claimToken: CLAIM.claimToken });
		expect(sent()).toHaveLength(1);
		const [{ sql, params }] = sent();
		expect(sql).toMatch(/^insert into "cli_idempotency_keys"/);
		expect(sql).toContain('on conflict ("org_id","caller","key_sha256") do update set');
		expect(sql).toMatch(/where "cli_idempotency_keys"\."expires_at" <= now\(\) OR \("cli_idempotency_keys"\."state" = 'in_progress' AND "cli_idempotency_keys"\."locked_at" < now\(\) - make_interval\(secs => \$\d+\) AND "cli_idempotency_keys"\."request_sha256" = \$\d+\)/);
		expect(sql).toContain('returning "id", "claim_token"');
		expect(params).toContain(CLI_IDEMPOTENCY_TAKEOVER_MS / 1000);
		expect(params).toContain(CLI_IDEMPOTENCY_TTL_MS / 1000);
		expect(params).toEqual(expect.arrayContaining([INPUT.orgId, INPUT.caller, INPUT.keySha256, INPUT.requestSha256]));
	});

	it("reads the row that holds the key when the upsert took nothing", async () => {
		proxy.answers.push([], [["completed", INPUT.requestSha256, 201, "application/json", null]]);
		const outcome = await postgresIdempotencyStore.claim(INPUT);
		expect(outcome).toEqual({
			kind: "held",
			row: {
				state: "completed",
				request_sha256: INPUT.requestSha256,
				response_status: 201,
				response_content_type: "application/json",
				response_body: null,
			},
		});
		expect(sent()[1]?.sql).toMatch(/^select .* from "cli_idempotency_keys" where \("cli_idempotency_keys"\."org_id" = \$1 and "cli_idempotency_keys"\."caller" = \$2 and "cli_idempotency_keys"\."key_sha256" = \$3\) limit \$4$/);
	});

	it("tries once more when the holding row vanished, then gives up loudly", async () => {
		proxy.answers.push([], [], [[CLAIM.id, CLAIM.claimToken]]);
		expect(await postgresIdempotencyStore.claim(INPUT)).toMatchObject({ kind: "claimed" });
		proxy.answers.length = 0;
		await expect(postgresIdempotencyStore.claim(INPUT)).rejects.toThrow("could not be claimed or read");
	});
});

describe("postgresIdempotencyStore.complete and release", () => {
	it("store the answer only on a claim this request still holds", async () => {
		await postgresIdempotencyStore.complete(CLAIM, { status: 201, contentType: "application/json", body: null });
		await postgresIdempotencyStore.release(CLAIM);
		const [complete, release] = sent();
		expect(complete?.sql).toMatch(/^update "cli_idempotency_keys" set "state" = \$1, "response_status" = \$2/);
		expect(complete?.sql).toContain('where ("cli_idempotency_keys"."id" = $');
		expect(complete?.sql).toContain('"cli_idempotency_keys"."claim_token" = $');
		expect(complete?.sql).toContain('"cli_idempotency_keys"."state" = $');
		expect(complete?.params).toEqual(expect.arrayContaining(["completed", 201, CLAIM.id, CLAIM.claimToken, "in_progress"]));
		expect(release?.sql).toMatch(/^delete from "cli_idempotency_keys" where/);
		expect(release?.params).toEqual([CLAIM.id, CLAIM.claimToken, "in_progress"]);
	});
});

describe("sweepExpiredCliIdempotencyKeys", () => {
	it("deletes one locked batch of expired rows and reports the count", async () => {
		proxy.answers.push([["x"], ["y"]]);
		expect(await sweepExpiredCliIdempotencyKeys()).toEqual({ deleted: 2 });
		const [{ sql, params }] = sent();
		expect(sql).toMatch(/^delete from "cli_idempotency_keys" where "cli_idempotency_keys"\."id" in \(select "id" from "cli_idempotency_keys" where "cli_idempotency_keys"\."expires_at" <= now\(\) limit \$1 for update skip locked\)/);
		expect(params).toEqual([CLI_IDEMPOTENCY_SWEEP_BATCH]);
	});

	it("reports nothing deleted on an empty table", async () => {
		expect(await sweepExpiredCliIdempotencyKeys()).toEqual({ deleted: 0 });
	});
});

describe("startCliIdempotencySweeper", () => {
	afterEach(() => {
		if (globalThis.__alethiaCliIdempotencySweeper) clearInterval(globalThis.__alethiaCliIdempotencySweeper);
		globalThis.__alethiaCliIdempotencySweeper = undefined;
		vi.unstubAllEnvs();
	});

	it("starts nothing without a database", () => {
		vi.stubEnv("ALETHIA_DATABASE_URL", "");
		startCliIdempotencySweeper();
		expect(globalThis.__alethiaCliIdempotencySweeper).toBeUndefined();
	});

	it("starts one interval, however often it is called", () => {
		vi.stubEnv("ALETHIA_DATABASE_URL", "postgres://unused.invalid/db");
		startCliIdempotencySweeper();
		const first = globalThis.__alethiaCliIdempotencySweeper;
		expect(first).toBeDefined();
		startCliIdempotencySweeper();
		expect(globalThis.__alethiaCliIdempotencySweeper).toBe(first);
	});
});
