// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The Activity records of connector auto-pairing (lib/connectors/pairing-audit.ts): what they say,
// and that they keep the source network's class, never the address, and never the code.

import { beforeEach, describe, expect, it, vi } from "vitest";

const recordActivity = vi.fn((..._args: unknown[]) => undefined);
vi.mock("@/lib/authz/activity", () => ({ recordActivity: (...args: unknown[]) => recordActivity(...args) }));

const { ipClass, pairingAccountId, recordPairingMinted, recordPairingRedeemed, redeemedReason } = await import(
	"@/lib/connectors/pairing-audit"
);

const MINTER = { userId: "1a2b3c4d-5e6f-4a1b-8c2d-3e4f5a6b7c8d", orgId: "6f1c2a7e-3b4d-4e5f-8a9b-0c1d2e3f4a5b" };
const PAIRING = "0b9f3c3e-6a39-4f7e-9d43-1c2b8e5f7a10";
const GUID = "11111111-2222-3333-4444-555555555555";

beforeEach(() => recordActivity.mockClear());

describe("ipClass", () => {
	it.each([
		["203.0.113.7", "public"],
		["2001:db8::1", "public"],
		["10.1.2.3", "private"],
		["172.20.0.1", "private"],
		["192.168.1.1", "private"],
		["100.64.0.9", "private"],
		["fd00::1", "private"],
		["127.0.0.1", "loopback"],
		["::1", "loopback"],
		[null, "unknown"],
		["not-an-ip", "unknown"],
	] as const)("%s is %s", (ip, expected) => {
		expect(ipClass(ip)).toBe(expected);
	});
});

describe("the account a delivery names", () => {
	it("is the account, subscription or project the ids belong to", () => {
		expect(pairingAccountId({ cloud: "aws", roleArn: "arn:aws:iam::123456789012:role/R" })).toBe("123456789012");
		expect(pairingAccountId({ cloud: "alibaba", roleArn: "acs:ram::5123456789012345:role/R" })).toBe("5123456789012345");
		expect(pairingAccountId({ cloud: "azure", subscriptionId: GUID, tenantId: GUID, clientId: GUID })).toBe(GUID);
		expect(pairingAccountId({ cloud: "azure", subscriptionId: GUID, tenantId: GUID, clientId: GUID, resourceGroup: "rg" })).toBe(`${GUID}/rg`);
		expect(pairingAccountId({ cloud: "gcp", projectId: "my-project-123", projectNumber: "42" })).toBe("my-project-123");
	});
});

describe("the records", () => {
	it("a mint names the person and the cloud", () => {
		recordPairingMinted({ ...MINTER }, PAIRING, "aws");
		expect(recordActivity).toHaveBeenCalledWith(MINTER, "connector_pairing.minted", { type: "connector_pairing", id: PAIRING }, {
			resourceName: "aws connect sheet",
			reason: "cloud aws",
		});
	});

	it("a redeem names the minter, the cloud, the account and the network class — not the address", () => {
		const values = { cloud: "aws", roleArn: "arn:aws:iam::123456789012:role/R" } as const;
		recordPairingRedeemed(MINTER, PAIRING, values, "203.0.113.7");
		const [actor, action, resource, opts] = recordActivity.mock.calls[0] ?? [];
		expect(actor).toEqual(MINTER);
		expect(action).toBe("connector_pairing.redeemed");
		expect(resource).toEqual({ type: "connector_pairing", id: PAIRING });
		expect(opts).toEqual({ resourceName: "aws connect sheet", reason: redeemedReason(values, "public") });
		expect(JSON.stringify(recordActivity.mock.calls)).not.toContain("203.0.113.7");
		expect(redeemedReason(values, "public")).toBe(
			"sent by the setup script · cloud aws · account 123456789012 · from a public network",
		);
	});
});
