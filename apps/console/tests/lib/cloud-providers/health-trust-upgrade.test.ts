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

import { probeHealth } from "@/lib/cloud-providers/health";
import { LEGACY_TRUST_ERROR } from "@/lib/cloud-providers/trust-upgrade";

const ORG_ID = "0b9f3c3e-6a39-4f7e-9d43-1c2b8e5f7a10";
const BEFORE = new Date("2026-12-01T00:00:00Z");
const AFTER = new Date("2026-12-22T00:00:00Z");
const SUBJECT = `alethia:connector:org:${ORG_ID}`;

beforeEach(() => {
	h.result = { status: "disconnected", accountId: null, error: "AccessDenied", missingPermissions: [] };
});

describe("probeHealth — a connection still on the earlier shared subject", () => {
	it.each(["aws", "gcp", "azure", "alibaba"] as const)(
		"%s: an older connection never verified under its organization's subject says so, plainly",
		async (provider) => {
			const r = await probeHealth({ provider, org_id: ORG_ID, credentials: {}, created_at: BEFORE });
			expect(r?.error).toBe(LEGACY_TRUST_ERROR);
		},
	);

	it("keeps the cloud's message for an older connection that HAS verified under its subject", async () => {
		const r = await probeHealth({
			provider: "aws",
			org_id: ORG_ID,
			credentials: { trust_subject: SUBJECT },
			created_at: BEFORE,
		});
		expect(r?.error).toBe("AccessDenied");
	});

	it("keeps the cloud's message for a connection made after the per-organization subject", async () => {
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
