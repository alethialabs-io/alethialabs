// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The board marks a second database or cache on a cloud whose template builds only the first on the
// card itself, the moment it is added (lib/cloud-providers/data-service-limits.ts) — not at deploy.

import { beforeEach, describe, expect, it } from "vitest";
import { nodeReadiness } from "@/lib/canvas/node-status";
import { board } from "@/lib/canvas/store/board";

/** The board's design, with the project card placed on `provider`. */
function designOn(provider: "aws" | "hetzner") {
	return board.document
		.getState()
		.designNodes.map((n) => (n.data.kind === "project" ? { ...n, data: { ...n.data, provider } } : n));
}

beforeEach(() => {
	board.reset();
});

describe("nodeReadiness — one database per environment", () => {
	it("marks the second database on AWS as needing setup, with the reason, and leaves the first alone", () => {
		board.document.getState().addNodeWithConfig("database", { name: "orders" }, null, undefined, null);
		board.document.getState().addNodeWithConfig("database", { name: "billing" }, null, undefined, null);
		const nodes = designOn("aws");
		const [first, second] = nodes.filter((n) => n.data.kind === "database");

		const extra = nodeReadiness(nodes, null, second.id);
		expect(extra.state).toBe("needs-setup");
		expect(extra.issue).toContain("AWS supports one database per environment today");
		expect(nodeReadiness(nodes, null, first.id).issue ?? "").not.toContain("per environment");
	});

	it("does not mark a second database on Hetzner", () => {
		board.document.getState().addNodeWithConfig("database", { name: "orders" }, null, undefined, null);
		board.document.getState().addNodeWithConfig("database", { name: "billing" }, null, undefined, null);
		const nodes = designOn("hetzner");
		const second = nodes.filter((n) => n.data.kind === "database")[1];
		expect(nodeReadiness(nodes, null, second.id).issue ?? "").not.toContain("per environment");
	});
});
