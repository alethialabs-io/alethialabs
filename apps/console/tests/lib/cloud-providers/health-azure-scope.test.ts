// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// The Azure health probe reads at the scope the connection's role is assigned on. A resource-group-
// scoped role cannot list the subscription's locations or its resource groups (RBAC inherits downward
// only), so probing it at the subscription would report a working connection as "denied". It reads its
// own group instead, and probes the group's resources.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ permissionsScope: [] as unknown[], selfTrust: null as string | null, confinement: null as string | null }));

vi.mock("@/lib/cloud-providers/session/azure", () => ({
	assumeAzureIdentity: () => ({ getToken: async () => ({ token: "arm-token" }) }),
}));
vi.mock("@/lib/oidc/assertion-source", () => ({ workloadSubjectFor: (org: string) => `alethia:connector:org:${org}` }));
vi.mock("@/lib/cloud-providers/permissions/preflight", () => ({
	azureConnectorPermissions: async (_token: string, scope: unknown) => {
		h.permissionsScope.push(scope);
		return { status: "current", requiredVersion: 1, roleVersion: 1, evidence: "tag", missing: [] };
	},
	missingPermissionLabels: () => [],
	azureSelfTrustFindingFor: async () => h.selfTrust,
	azureConfinementFinding: async () => h.confinement,
}));

import { probeAzureHealth } from "@/lib/cloud-providers/health/azure";

const SUB = "33333333-3333-4333-8333-333333333333";
const credentials = (resourceGroup?: string) => ({
	tenant_id: "12345678-1234-1234-1234-123456789abc",
	client_id: "22222222-2222-4222-8222-222222222222",
	subscription_id: SUB,
	...(resourceGroup ? { resource_group: resourceGroup } : {}),
});

let urls: string[] = [];
let answer: (url: string) => number = () => 200;

beforeEach(() => {
	urls = [];
	h.permissionsScope = [];
	h.selfTrust = null;
	h.confinement = null;
	answer = () => 200;
	vi.stubGlobal(
		"fetch",
		vi.fn(async (url: string) => {
			urls.push(url);
			return new Response("{}", { status: answer(url) });
		}),
	);
});
afterEach(() => vi.unstubAllGlobals());

describe("probeAzureHealth — scope", () => {
	it("a subscription-scoped connection is probed at the subscription, as before", async () => {
		const r = await probeAzureHealth({ org_id: "org", credentials: credentials() });
		expect(r.status).toBe("connected");
		expect(urls[0]).toBe(`https://management.azure.com/subscriptions/${SUB}/locations?api-version=2022-12-01`);
		expect(h.permissionsScope).toEqual([{ subscriptionId: SUB, resourceGroup: null }]);
	});

	it("a resource-group-scoped connection reads its own group and never lists the subscription", async () => {
		const r = await probeAzureHealth({ org_id: "org", credentials: credentials("team-payments") });
		expect(r.status).toBe("connected");
		const group = `https://management.azure.com/subscriptions/${SUB}/resourceGroups/team-payments`;
		expect(urls[0]).toBe(`${group}?api-version=2021-04-01`);
		expect(urls.every((u) => u.startsWith(group))).toBe(true);
		expect(h.permissionsScope).toEqual([{ subscriptionId: SUB, resourceGroup: "team-payments" }]);
	});

	it("a missing group reads as disconnected, naming the group", async () => {
		answer = () => 404;
		const r = await probeAzureHealth({ org_id: "org", credentials: credentials("team-payments") });
		expect(r.status).toBe("disconnected");
		expect(r.error).toContain("resource group team-payments");
	});

	// An identity that can rewrite its own trust marks the connection; it does not disconnect it.
	it("an identity that can rewrite its own trust is a finding on a connected connection", async () => {
		h.selfTrust = "Security: this managed identity can write its own federated credentials";
		const r = await probeAzureHealth({ org_id: "org", credentials: credentials() });
		expect(r.status).toBe("degraded");
		expect(r.missingPermissions).toEqual([h.selfTrust]);
	});

	// A resource-group-scoped connection that can write outside its group is reported on the connection
	// (and the plan gate refuses it — connector-permissions-azure.test.ts).
	it("a resource-group connection that is not confined is a finding on it", async () => {
		h.confinement = "This Azure connection is scoped to resource group team-payments, but …";
		const r = await probeAzureHealth({ org_id: "org", credentials: credentials("team-payments") });
		expect(r.status).toBe("degraded");
		expect(r.missingPermissions).toContain(h.confinement);
	});
});
