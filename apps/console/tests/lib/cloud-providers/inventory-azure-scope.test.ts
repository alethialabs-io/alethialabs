// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// The network inventory lists what the connection's role can read: the subscription, or — for a
// resource-group-scoped connection — its own group, since its role cannot list anything above it.

import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({ getServiceDb: () => ({}) }));

import { azureVnetListUrl } from "@/lib/cloud-providers/inventory/azure";

const SUB = "33333333-3333-4333-8333-333333333333";

describe("azureVnetListUrl", () => {
	it("lists the subscription for a subscription-scoped connection", () => {
		expect(azureVnetListUrl(SUB, null)).toBe(
			`https://management.azure.com/subscriptions/${SUB}/providers/Microsoft.Network/virtualNetworks?api-version=2023-09-01`,
		);
	});

	it("lists only the group for a resource-group-scoped connection", () => {
		expect(azureVnetListUrl(SUB, "team-payments")).toBe(
			`https://management.azure.com/subscriptions/${SUB}/resourceGroups/team-payments/providers/Microsoft.Network/virtualNetworks?api-version=2023-09-01`,
		);
	});
});
