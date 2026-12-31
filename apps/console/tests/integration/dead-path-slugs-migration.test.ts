// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Integration: migration 0234 against real Postgres. It renames an organization that holds a slug the
// proxy now answers 404 (lib/dead-paths.ts). A fresh database holds none, so applying the migration
// there proves nothing about the rename; this seeds some and runs the migration's own statement.
//
// Everything runs in one transaction that is rolled back.

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { inArray, sql } from "drizzle-orm";
import { expect, it } from "vitest";
import { getServiceDb } from "@/lib/db";
import { organization } from "@/lib/db/schema";
import { describeIfDb } from "./db";

/** Thrown to roll the transaction back once its results are read. */
class Rollback extends Error {}

describeIfDb("migration 0234 — an organization on a dead address moves to a free one", () => {
	it("renames only the holders, past slugs that are taken", async () => {
		const migration = readFileSync(join(__dirname, "../../lib/db/migrations/0234_dead_path_org_slugs.sql"), "utf8");
		const [free, blocked, first, second, other] = [randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID()];
		const otherSlug = `services-${other}`;
		const slugs = new Map<string, string | null>();

		await getServiceDb()
			.transaction(async (tx) => {
				await tx.insert(organization).values([
					{ id: free, name: "Free", slug: "consultancy" },
					{ id: blocked, name: "Blocked", slug: "portfolio" },
					{ id: first, name: "First", slug: "portfolio-org" },
					{ id: second, name: "Second", slug: "portfolio-org-2" },
					{ id: other, name: "Other", slug: otherSlug },
				]);
				await tx.execute(sql.raw(migration));
				const rows = await tx
					.select({ id: organization.id, slug: organization.slug })
					.from(organization)
					.where(inArray(organization.id, [free, blocked, first, second, other]));
				for (const row of rows) slugs.set(row.id, row.slug);
				throw new Rollback();
			})
			.catch((err: unknown) => {
				if (!(err instanceof Rollback)) throw err;
			});

		expect(slugs.get(free)).toBe("consultancy-org");
		expect(slugs.get(blocked)).toBe("portfolio-org-3");
		expect(slugs.get(first)).toBe("portfolio-org");
		expect(slugs.get(second)).toBe("portfolio-org-2");
		expect(slugs.get(other)).toBe(otherSlug);
	});
});
