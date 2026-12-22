// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Integration: connector auto-pairing (lib/connectors/pairing-server.ts, connector_pairings) against
// real Postgres. Each claim is driven in its failing direction next to a control that succeeds:
//
//   1. The code is never stored: the row holds its SHA-256 and nothing that can be redeemed.
//   2. A redeem is single use, bound to its org and its cloud, and dead after its window — and every
//      one of those failures is the same `false`.
//   3. RLS is org AND user: the minter reads their pairing; a teammate in the same org, the same
//      person in another org, and another org read nothing (needs the distinct app role).
//   4. The redeem — and only the redeem — notifies, on `ou:<org>:<minter>` alone.
//   5. The sweep deletes rows an hour past their window and nothing younger.

import { randomUUID } from "node:crypto";
import { eq, inArray, sql } from "drizzle-orm";
import postgres from "postgres";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { Actor } from "@/lib/authz/types";
import { hashPairingCode, mintPairing, readPairing, redeemPairing } from "@/lib/connectors/pairing-server";
import { sweepExpiredPairings } from "@/lib/connectors/pairing-sweep";
import { getServiceDb, withScope } from "@/lib/db";
import { connectorPairings, profiles } from "@/lib/db/schema";
import { type ChangeNotice, keysFor } from "@/lib/realtime/routing";
import { APP_ROLE_DISTINCT, describeIfDb, refusalText } from "./db";

const ORG_A = randomUUID();
const ORG_B = randomUUID();
const USER = randomUUID();
const TEAMMATE = randomUUID();
const OTHER = randomUUID();

const AWS = { cloud: "aws", roleArn: "arn:aws:iam::123456789012:role/AlethiaProvisionerRole" } as const;
const GCP = { cloud: "gcp", projectId: "my-project-123", projectNumber: "42" } as const;

/** The person minting, in `orgId`. */
function actor(userId: string, orgId: string): Actor {
	return { userId, orgId, credential: "session" };
}

interface Notice {
	t: string;
	id: string | null;
	o: string | null;
	u: string | null;
	p: string | null;
	n?: string;
}

const db = () => getServiceDb();
let listener: ReturnType<typeof postgres>;
const heard: Notice[] = [];

/** Runs `op` (committed), then returns exactly the connectors notices it emitted (sentinel-fenced). */
async function emitted(op: () => Promise<unknown>): Promise<Notice[]> {
	await op();
	const n = randomUUID();
	await db().execute(sql`select pg_notify('alethia_change', ${JSON.stringify({ t: "_sentinel", n })})`);
	for (let i = 0; i < 200; i++) {
		const at = heard.findIndex((x) => x.t === "_sentinel" && x.n === n);
		if (at >= 0) return heard.splice(0, at + 1).slice(0, at).filter((x) => x.t === "connectors");
		await new Promise((r) => setTimeout(r, 25));
	}
	throw new Error(`sentinel ${n} never arrived — the LISTEN connection is not hearing alethia_change`);
}

describeIfDb("connector_pairings — single use, binding, RLS, notify, sweep", () => {
	beforeAll(async () => {
		await db().insert(profiles).values([{ id: USER }, { id: TEAMMATE }, { id: OTHER }]);
		listener = postgres(process.env.ALETHIA_DATABASE_URL ?? "", { max: 1 });
		await listener.listen("alethia_change", (payload) => heard.push(JSON.parse(payload)));
	});

	afterAll(async () => {
		await listener?.end({ timeout: 1 });
		await db().delete(connectorPairings).where(inArray(connectorPairings.org_id, [ORG_A, ORG_B]));
		await db().delete(profiles).where(inArray(profiles.id, [USER, TEAMMATE, OTHER]));
	});

	it("stores the code's hash, never the code", async () => {
		const minted = await mintPairing(actor(USER, ORG_A), "aws");
		const [row] = await db().select().from(connectorPairings).where(eq(connectorPairings.id, minted.pairingId));
		expect(row.code_hash).toBe(hashPairingCode(minted.code));
		expect(JSON.stringify(row)).not.toContain(minted.code);
		expect(row.result).toBeNull();
		expect(row.org_id).toBe(ORG_A);
		expect(row.user_id).toBe(USER);
	});

	it("redeems once; a replay, another org's address and another cloud are the same refusal", async () => {
		const minted = await mintPairing(actor(USER, ORG_A), "aws");
		expect(await redeemPairing({ code: minted.code, org: ORG_B, values: AWS })).toBeNull();
		expect(await redeemPairing({ code: minted.code, org: ORG_A, values: GCP })).toBeNull();
		// The redeem names whose pairing took the ids — the Activity record is written as that person.
		expect(await redeemPairing({ code: minted.code, org: ORG_A, values: AWS })).toEqual({
			pairingId: minted.pairingId,
			orgId: ORG_A,
			userId: USER,
		});
		// The replay — even with different ids — changes nothing.
		const replay = { ...AWS, roleArn: "arn:aws:iam::999999999999:role/Attacker" };
		expect(await redeemPairing({ code: minted.code, org: ORG_A, values: replay })).toBeNull();
		const read = await readPairing(actor(USER, ORG_A), minted.pairingId);
		expect(read?.status).toBe("received");
		expect(read?.values).toEqual(AWS);
	});

	it("refuses a code past its window", async () => {
		const minted = await mintPairing(actor(USER, ORG_A), "gcp");
		await db()
			.update(connectorPairings)
			.set({ created_at: sql`now() - interval '20 minutes'`, expires_at: sql`now() - interval '1 minute'` })
			.where(eq(connectorPairings.id, minted.pairingId));
		expect(await redeemPairing({ code: minted.code, org: ORG_A, values: GCP })).toBeNull();
		expect((await readPairing(actor(USER, ORG_A), minted.pairingId))?.status).toBe("expired");
	});

	it("refuses a code nobody minted", async () => {
		expect(await redeemPairing({ code: `alethia_pair_${"Z".repeat(32)}`, org: ORG_A, values: AWS })).toBeNull();
	});

	it("holds a result only once submitted, and only a small object", async () => {
		const base = { org_id: ORG_A, user_id: USER, provider: "aws", expires_at: new Date(Date.now() + 60_000) };
		const iff = await refusalText(() =>
			db().insert(connectorPairings).values({ ...base, code_hash: hashPairingCode(randomUUID()), result: AWS }),
		);
		expect(iff).toContain("connector_pairings_result_iff_submitted");
		const cloud = await refusalText(() =>
			db().insert(connectorPairings).values({ ...base, provider: "hetzner", code_hash: hashPairingCode(randomUUID()) }),
		);
		expect(cloud).toContain("connector_pairings_provider");
		const shape = await refusalText(() => db().insert(connectorPairings).values({ ...base, code_hash: "not-a-hash" }));
		expect(shape).toContain("connector_pairings_code_hash_shape");
	});

	it("RLS: only the minter, in the org it was minted in, reads the pairing", async () => {
		if (!APP_ROLE_DISTINCT) return;
		const minted = await mintPairing(actor(USER, ORG_A), "aws");
		expect(await readPairing(actor(USER, ORG_A), minted.pairingId)).not.toBeNull();
		expect(await readPairing(actor(TEAMMATE, ORG_A), minted.pairingId)).toBeNull();
		expect(await readPairing(actor(USER, ORG_B), minted.pairingId)).toBeNull();
		expect(await readPairing(actor(OTHER, ORG_B), minted.pairingId)).toBeNull();
		// A teammate cannot delete it out from under the minter either.
		const deleted = await withScope({ ownerId: TEAMMATE, orgId: ORG_A }, (tx) =>
			tx.delete(connectorPairings).where(eq(connectorPairings.id, minted.pairingId)).returning({ id: connectorPairings.id }),
		);
		expect(deleted).toHaveLength(0);
	});

	it("RLS: nobody mints on another person's behalf", async () => {
		if (!APP_ROLE_DISTINCT) return;
		const text = await refusalText(() =>
			withScope({ ownerId: TEAMMATE, orgId: ORG_A }, (tx) =>
				tx.insert(connectorPairings).values({
					org_id: ORG_A,
					user_id: USER,
					provider: "aws",
					code_hash: hashPairingCode(randomUUID()),
					expires_at: new Date(Date.now() + 60_000),
				}),
			),
		);
		expect(text).toMatch(/row-level security/i);
	});

	it("the redeem notifies the minter's streams in that org alone; the mint notifies nothing", async () => {
		// Drain what earlier tests' redeems emitted, so the mint below is measured on its own.
		await emitted(async () => undefined);
		let minted = { pairingId: "", code: "", expiresAt: "" };
		const onMint = await emitted(async () => {
			minted = await mintPairing(actor(USER, ORG_A), "aws");
		});
		expect(onMint).toEqual([]);
		const onRedeem = await emitted(() => redeemPairing({ code: minted.code, org: ORG_A, values: AWS }));
		expect(onRedeem).toEqual([{ t: "connectors", id: minted.pairingId, o: ORG_A, u: USER, p: null }]);
		const notice: ChangeNotice = { kind: "change", t: "connectors", id: minted.pairingId, o: ORG_A, u: USER, p: null };
		expect(keysFor(notice).map((r) => r.key)).toEqual([`ou:${ORG_A}:${USER}`]);
		// A refused replay writes nothing, so it tells nobody anything.
		expect(await emitted(() => redeemPairing({ code: minted.code, org: ORG_A, values: AWS }))).toEqual([]);
	});

	it("the sweep deletes pairings an hour past their window, and nothing younger", async () => {
		const old = await mintPairing(actor(USER, ORG_A), "aws");
		const lapsed = await mintPairing(actor(USER, ORG_A), "aws");
		await db()
			.update(connectorPairings)
			.set({ created_at: sql`now() - interval '3 hours'`, expires_at: sql`now() - interval '2 hours'` })
			.where(eq(connectorPairings.id, old.pairingId));
		await db()
			.update(connectorPairings)
			.set({ created_at: sql`now() - interval '30 minutes'`, expires_at: sql`now() - interval '10 minutes'` })
			.where(eq(connectorPairings.id, lapsed.pairingId));
		await sweepExpiredPairings(db());
		const left = await db()
			.select({ id: connectorPairings.id })
			.from(connectorPairings)
			.where(inArray(connectorPairings.id, [old.pairingId, lapsed.pairingId]));
		expect(left.map((r) => r.id)).toEqual([lapsed.pairingId]);
	});
});
