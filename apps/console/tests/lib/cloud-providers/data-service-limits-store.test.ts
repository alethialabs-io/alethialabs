// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// The design-write refusal of a second database or cache (lib/cloud-providers/data-service-limits-store.ts),
// run by updateProjectDesign, stageChanges and createProject — and so by the board's save, the CLI's
// design route and the MCP design tools. A stand-in transaction answers the two reads it makes.

import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { getTableName } from "drizzle-orm";
import {
	assertDataServiceLimits,
	DataServiceLimitRefusedError,
} from "@/lib/cloud-providers/data-service-limits-store";

/**
 * A transaction whose `select…from(table)…` answers from `rows[table name]` (every account on the
 * one cloud given), recording each table it reads.
 * The chain is the one the store uses: `select().from().where().limit()`.
 */
function stubTx(rows: { projects?: unknown[]; cloud_identities?: unknown[] }) {
	const reads: string[] = [];
	const tx = {
		select: () => ({
			from: (table: Parameters<typeof getTableName>[0]) => ({
				where: () => ({
					limit: async () => {
						const name = getTableName(table);
						reads.push(name);
						return name === "projects" ? (rows.projects ?? []) : (rows.cloud_identities ?? []);
					},
				}),
			}),
		}),
	};
	return { tx, reads };
}

const AWS = [{ provider: "aws" }];

describe("assertDataServiceLimits", () => {
	it("refuses a second database on AWS, naming it", async () => {
		const { tx } = stubTx({ cloud_identities: AWS });
		const design = { project: { cloud_identity_id: "acct-aws" }, databases: [{ name: "orders" }, { name: "billing" }] };
		const refusal = assertDataServiceLimits(tx as never, design, "p1");
		await expect(refusal).rejects.toBeInstanceOf(DataServiceLimitRefusedError);
		await expect(assertDataServiceLimits(tx as never, design, "p1")).rejects.toThrow(
			'database "billing": AWS supports one database per environment today',
		);
	});

	it("lets one database and one cache through without reading anything", async () => {
		const { tx, reads } = stubTx({ cloud_identities: AWS });
		await assertDataServiceLimits(
			tx as never,
			{ project: { cloud_identity_id: "acct-aws" }, databases: [{ name: "orders" }], caches: [{ name: "s" }] },
			"p1",
		);
		expect(reads).toEqual([]);
	});

	it("allows two caches on Hetzner", async () => {
		const { tx } = stubTx({ cloud_identities: [{ provider: "hetzner" }] });
		await expect(
			assertDataServiceLimits(tx as never, { project: { cloud_identity_id: "acct-hz" }, caches: [{ name: "a" }, { name: "b" }] }),
		).resolves.toBeUndefined();
	});

	it("reads the project's stored account when the saved design names none", async () => {
		const { tx, reads } = stubTx({ projects: [{ id: "acct-aws" }], cloud_identities: AWS });
		await expect(
			assertDataServiceLimits(tx as never, { project: { cloud_identity_id: null }, caches: [{ name: "a" }, { name: "b" }] }, "p1"),
		).rejects.toThrow('cache "b"');
		expect(reads).toContain("projects");
	});
});
