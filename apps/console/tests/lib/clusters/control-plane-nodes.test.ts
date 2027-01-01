// SPDX-FileCopyrightText: 2027 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// #10725: what a surface may say about a cluster's own control-plane nodes — only what the latest
// probe counted, only on a cloud whose control plane is the cluster's own (Hetzner).

import { describe, expect, it } from "vitest";
import {
	controlPlaneNodeCounts,
	controlPlaneNodesField,
	controlPlaneNodesFieldSchema,
	controlPlaneNodesSentence,
} from "@/lib/clusters/control-plane-nodes";

const AT = "2027-01-01T10:00:00.000Z";

describe("controlPlaneNodeCounts", () => {
	it("reads a probe's counts, 0 healthy included", () => {
		expect(controlPlaneNodeCounts({ controlPlaneNodeCount: 3, readyControlPlaneNodeCount: 2 })).toEqual({ count: 3, ready: 2 });
		expect(controlPlaneNodeCounts({ controlPlaneNodeCount: 3, readyControlPlaneNodeCount: 0 })).toEqual({ count: 3, ready: 0 });
	});

	it("is null when the probe did not count, or the numbers are not a count", () => {
		expect(controlPlaneNodeCounts(null)).toBeNull();
		expect(controlPlaneNodeCounts({})).toBeNull();
		expect(controlPlaneNodeCounts({ controlPlaneNodeCount: 3 })).toBeNull();
		expect(controlPlaneNodeCounts({ controlPlaneNodeCount: 2, readyControlPlaneNodeCount: 3 })).toBeNull();
		expect(controlPlaneNodeCounts({ controlPlaneNodeCount: -1, readyControlPlaneNodeCount: 0 })).toBeNull();
		expect(controlPlaneNodeCounts({ controlPlaneNodeCount: 2.5, readyControlPlaneNodeCount: 1 })).toBeNull();
		expect(controlPlaneNodeCounts({ controlPlaneNodeCount: "3", readyControlPlaneNodeCount: "2" })).toBeNull();
	});
});

describe("controlPlaneNodesField", () => {
	it("says count and healthy for a Hetzner cluster, and matches the served schema", () => {
		const field = controlPlaneNodesField("hetzner", { count: 3, ready: 2 }, AT);
		expect(field).toEqual({ count: 3, healthy: 2, read_at: AT });
		expect(controlPlaneNodesFieldSchema.parse(field)).toEqual(field);
	});

	it("is null on a cloud that runs the control plane, and before a probe counted", () => {
		expect(controlPlaneNodesField("aws", { count: 3, ready: 3 }, AT)).toBeNull();
		expect(controlPlaneNodesField("hetzner", null, AT)).toBeNull();
		expect(controlPlaneNodesField("hetzner", { count: 1, ready: 1 }, null)).toBeNull();
		expect(controlPlaneNodesFieldSchema.parse(null)).toBeNull();
	});
});

describe("controlPlaneNodesSentence", () => {
	it("says 2 of 3 after one node is stopped (the G-HA step)", () => {
		expect(controlPlaneNodesSentence({ count: 3, healthy: 2, read_at: AT })).toEqual({ tone: "degraded", healthy: 2, count: 3 });
	});

	it("reads all healthy and none healthy apart", () => {
		expect(controlPlaneNodesSentence({ count: 3, healthy: 3, read_at: AT })?.tone).toBe("all");
		expect(controlPlaneNodesSentence({ count: 1, healthy: 0, read_at: AT })?.tone).toBe("down");
	});

	it("says nothing without a count", () => {
		expect(controlPlaneNodesSentence(null)).toBeNull();
		expect(controlPlaneNodesSentence({ count: 0, healthy: 0, read_at: AT })).toBeNull();
	});
});
