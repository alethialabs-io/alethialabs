// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Integration: Settings › Classification's rail on the keyset contract
// (`queryClassificationDimensionsPage`, lib/queries/classification.ts) against real Postgres, inside
// `withScope` so RLS keeps the walk to this test's org. Pins the editor's order (position, then
// creation) across a cursor walk, the search reaching a dimension through one of its values, and the
// two empty states `universeEmpty` tells apart.

import { randomUUID } from "node:crypto";
import { inArray } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { getServiceDb, withScope } from "@/lib/db";
import { classificationDimension, classificationValue } from "@/lib/db/schema";
import { dimensionSortText, queryClassificationDimensionsPage } from "@/lib/queries/classification";
import { decodeKeysetTextCursor, type KeysetTextPageRequest } from "@/lib/queries/keyset";
import { describeIfDb } from "./db";

const ORG_ID = randomUUID();
const EMPTY_ORG_ID = randomUUID();
const USER_ID = randomUUID();
// Positions out of insertion order, so the walk proves it reads `position`, not creation.
const DIM_TEAM = randomUUID(); // position 2
const DIM_ENV = randomUUID(); // position 0
const DIM_TIER = randomUUID(); // position 1
const ALL = [DIM_TEAM, DIM_ENV, DIM_TIER];

/** One page of the rail for `org`, under RLS. */
function railPage(org: string, search: string | undefined, page: KeysetTextPageRequest) {
	return withScope({ ownerId: USER_ID, orgId: org }, (tx) => queryClassificationDimensionsPage(tx, search, page));
}

describeIfDb("classification rail (keyset)", () => {
	beforeAll(async () => {
		const db = getServiceDb();
		await db.insert(classificationDimension).values([
			{ id: DIM_TEAM, org_id: ORG_ID, created_by: USER_ID, key: `team-${DIM_TEAM.slice(0, 6)}`, label: "Team", position: 2 },
			{ id: DIM_ENV, org_id: ORG_ID, created_by: USER_ID, key: `env-${DIM_ENV.slice(0, 6)}`, label: "Environment", position: 0 },
			{ id: DIM_TIER, org_id: ORG_ID, created_by: USER_ID, key: `tier-${DIM_TIER.slice(0, 6)}`, label: "Tier", position: 1 },
		]);
		await db.insert(classificationValue).values([
			{ org_id: ORG_ID, dimension_id: DIM_TEAM, value: "payments", label: "Payments" },
			{ org_id: ORG_ID, dimension_id: DIM_ENV, value: "prod", label: "Production" },
		]);
	});

	afterAll(async () => {
		// Deleting the dimensions cascades their values.
		await getServiceDb().delete(classificationDimension).where(inArray(classificationDimension.id, ALL));
	});

	it("walks the rail in the editor's order, one row a page, ending exactly", async () => {
		const first = await railPage(ORG_ID, undefined, { limit: 1 });
		expect(first.rows.map((d) => d.id)).toEqual([DIM_ENV]);
		expect(first.universeEmpty).toBe(false);
		expect(first.facets).toBeNull();
		const cursor = first.nextCursor === null ? undefined : decodeKeysetTextCursor(first.nextCursor) ?? undefined;
		expect(cursor).toBeDefined();

		const second = await railPage(ORG_ID, undefined, { cursor, limit: 2 });
		expect(second.rows.map((d) => d.id)).toEqual([DIM_TIER, DIM_TEAM]);
		expect(second.nextCursor).toBeNull();
		// A later page carries neither facets nor the universe probe.
		expect(second.universeEmpty).toBeNull();
	});

	it("finds a dimension through one of its values, with all of its values", async () => {
		const page = await railPage(ORG_ID, "paym", { limit: 50 });
		expect(page.rows.map((d) => d.id)).toEqual([DIM_TEAM]);
		expect(page.rows[0]?.values.map((v) => v.value)).toEqual(["payments"]);
	});

	it("a search that matches nothing is a FILTERED empty; an org with no taxonomy is the blank slate", async () => {
		const filtered = await railPage(ORG_ID, "zzz-no-such", { limit: 50 });
		expect(filtered.rows).toEqual([]);
		expect(filtered.universeEmpty).toBe(false);

		const blank = await railPage(EMPTY_ORG_ID, undefined, { limit: 50 });
		expect(blank.rows).toEqual([]);
		expect(blank.universeEmpty).toBe(true);
		const blankSearched = await railPage(EMPTY_ORG_ID, "anything", { limit: 50 });
		expect(blankSearched.universeEmpty).toBe(true);
	});

	it("sorts positions numerically through their padded sort text", () => {
		const at = new Date("2026-12-26T00:00:00.000Z");
		const texts = [10, 2, 0].map((position) => dimensionSortText({ position, created_at: at }));
		expect([...texts].sort()).toEqual([texts[2], texts[1], texts[0]]);
	});
});
