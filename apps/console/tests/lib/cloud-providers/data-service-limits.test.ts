// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// One database and one cache per environment on the clouds whose template builds only the first
// (lib/cloud-providers/data-service-limits.ts). The Go mirror is packages/core/cloud/validate.go;
// TestSingleInstanceDataCloudsMirror holds the two cloud lists together.

import { describe, expect, it } from "vitest";
import {
	boardDataServiceLimitIssues,
	dataServiceLimitIssues,
	dataServiceLimitMessage,
	designDataServiceLimitIssues,
	SINGLE_INSTANCE_DATA_CLOUDS,
} from "@/lib/cloud-providers/data-service-limits";

describe("dataServiceLimitIssues", () => {
	it("refuses every database after the first on each limited cloud, never the first", () => {
		for (const provider of SINGLE_INSTANCE_DATA_CLOUDS) {
			const issues = dataServiceLimitIssues([
				{ kind: "database", index: 0, provider },
				{ kind: "database", index: 1, provider },
				{ kind: "database", index: 2, provider },
			]);
			expect(issues.map((i) => i.index)).toEqual([1, 2]);
		}
	});

	it("counts databases and caches separately: one of each is fine", () => {
		expect(
			dataServiceLimitIssues([
				{ kind: "database", index: 0, provider: "gcp" },
				{ kind: "cache", index: 0, provider: "gcp" },
			]),
		).toEqual([]);
	});

	it("allows Hetzner, which builds each one, and a cloud it cannot read", () => {
		expect(
			dataServiceLimitIssues([
				{ kind: "cache", index: 0, provider: "hetzner" },
				{ kind: "cache", index: 1, provider: "hetzner" },
				{ kind: "cache", index: 2, provider: null },
				{ kind: "cache", index: 3, provider: null },
			]),
		).toEqual([]);
	});

	it("counts per cloud, so one database on each of two clouds is fine", () => {
		expect(
			dataServiceLimitIssues([
				{ kind: "database", index: 0, provider: "aws" },
				{ kind: "database", index: 1, provider: "azure" },
			]),
		).toEqual([]);
	});
});

describe("dataServiceLimitMessage", () => {
	it("says what the cloud supports today, in plain words", () => {
		expect(dataServiceLimitMessage("cache", "azure")).toBe(
			"Azure supports one cache per environment today, so this cache would not be built. Keep one cache in this environment.",
		);
		expect(dataServiceLimitMessage("database", "hetzner")).toBeNull();
	});
});

describe("boardDataServiceLimitIssues", () => {
	it("marks the extra card, in board order", () => {
		const cards = [
			{ id: "db-a", data: { kind: "database", provider: "aws" } },
			{ id: "c-a", data: { kind: "cache", provider: "aws" } },
			{ id: "db-b", data: { kind: "database", provider: "aws" } },
			{ id: "q", data: { kind: "queue", provider: "aws" } },
		];
		expect(boardDataServiceLimitIssues(cards).map((i) => i.node.id)).toEqual(["db-b"]);
	});

	it("puts a card with no placement of its own on the project card's cloud", () => {
		const onProject = (provider: string) => [
			{ id: "project", data: { kind: "project", provider } },
			{ id: "c-a", data: { kind: "cache", provider: null } },
			{ id: "c-b", data: { kind: "cache", provider: null } },
		];
		expect(boardDataServiceLimitIssues(onProject("gcp")).map((i) => i.node.id)).toEqual(["c-b"]);
		expect(boardDataServiceLimitIssues(onProject("hetzner"))).toEqual([]);
	});
});

describe("designDataServiceLimitIssues", () => {
	const providers: Record<string, string> = { "acct-aws": "aws", "acct-hz": "hetzner" };
	const providerOf = async (id: string) => providers[id] ?? null;

	it("reads each entry's own account, else the project's, and points at the entry", async () => {
		const issues = await designDataServiceLimitIssues(
			{
				project: { cloud_identity_id: "acct-aws" },
				databases: [{ name: "orders" }, { name: "billing" }, { name: "events", cloud_identity_id: "acct-hz" }],
			},
			providerOf,
		);
		expect(issues).toEqual([
			expect.objectContaining({ path: ["databases", 1], name: "billing", kind: "database" }),
		]);
	});

	it("falls back to the account the project already stores when the design names none", async () => {
		const design = { project: { cloud_identity_id: null }, caches: [{ name: "a" }, { name: "b" }] };
		expect(await designDataServiceLimitIssues(design, providerOf)).toEqual([]);
		expect(await designDataServiceLimitIssues(design, providerOf, "acct-aws")).toEqual([
			expect.objectContaining({ path: ["caches", 1], name: "b" }),
		]);
	});

	it("asks no account anything for a design with at most one of each", async () => {
		let asked = 0;
		await designDataServiceLimitIssues({ project: { cloud_identity_id: "acct-aws" }, databases: [{}], caches: [{}] }, async () => {
			asked++;
			return "aws";
		});
		expect(asked).toBe(0);
	});
});
