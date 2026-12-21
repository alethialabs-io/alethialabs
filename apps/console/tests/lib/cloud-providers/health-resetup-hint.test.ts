// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// A federated connection set up before the connector subject named the organization has a trust that
// does not accept the organization's subject, so its probe fails until the setup is re-run once.
// `probeHealth` tells such a connection how to upgrade; it says nothing extra to a connection that is
// healthy, newer, or on a cloud that does not federate.

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { HealthResult } from "@/lib/cloud-providers/health";

const h = vi.hoisted(() => {
	const result: HealthResult = { status: "disconnected", accountId: null, error: "AccessDenied", missingPermissions: [] };
	return { result };
});

vi.mock("@/lib/cloud-providers/health/aws", () => ({ probeAwsHealth: async () => h.result }));
vi.mock("@/lib/cloud-providers/health/azure", () => ({ probeAzureHealth: async () => h.result }));
vi.mock("@/lib/cloud-providers/health/gcp", () => ({ probeGcpHealth: async () => h.result }));
vi.mock("@/lib/cloud-providers/health/alibaba", () => ({ probeAlibabaHealth: async () => h.result }));
vi.mock("@/lib/cloud-providers/health/tokencloud", () => ({ probeTokenCloudHealth: async () => h.result }));

import { probeHealth, RESETUP_HINT } from "@/lib/cloud-providers/health";

const ORG_ID = "0b9f3c3e-6a39-4f7e-9d43-1c2b8e5f7a10";
const BEFORE = new Date("2026-06-01T00:00:00Z");
const AFTER = new Date("2027-02-01T00:00:00Z");

beforeEach(() => {
	h.result = { status: "disconnected", accountId: null, error: "AccessDenied", missingPermissions: [] };
});

describe("probeHealth — re-setup hint", () => {
	it.each(["aws", "gcp", "azure", "alibaba"] as const)(
		"%s: an older federated connection that fails is told to re-run its setup",
		async (provider) => {
			const r = await probeHealth({ provider, org_id: ORG_ID, credentials: {}, created_at: BEFORE });
			expect(r?.error).toBe(`AccessDenied ${RESETUP_HINT}`);
		},
	);

	it("says nothing extra to a newer connection", async () => {
		const r = await probeHealth({ provider: "aws", org_id: ORG_ID, credentials: {}, created_at: AFTER });
		expect(r?.error).toBe("AccessDenied");
	});

	it("says nothing extra to a healthy connection", async () => {
		h.result = { status: "connected", accountId: "1", error: null, missingPermissions: [] };
		const r = await probeHealth({ provider: "aws", org_id: ORG_ID, credentials: {}, created_at: BEFORE });
		expect(r?.error).toBeNull();
	});

	it("says nothing extra to a cloud that does not federate", async () => {
		const r = await probeHealth({
			provider: "hetzner",
			org_id: ORG_ID,
			credentials: { token: { v: 0, iv: "iv", tag: "tag", data: "data" } },
			created_at: BEFORE,
		});
		expect(r?.error).toBe("AccessDenied");
	});
});
