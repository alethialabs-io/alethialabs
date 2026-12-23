// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Connector auto-pairing, the wire half (lib/connectors/pairing.ts): what a setup script may deliver,
// the code's shape, and what the sheet shows a person before they press Connect.

import { describe, expect, it } from "vitest";
import {
	isPairingCodeShape,
	pairArgs,
	pairingAccountLabel,
	pairingSubmissionSchema,
	pairingValuesSchema,
} from "@/lib/connectors/pairing";

const CODE = `alethia_pair_${"A".repeat(30)}-_`;
const ORG = "6f1c2a7e-3b4d-4e5f-8a9b-0c1d2e3f4a5b";
const GUID = "11111111-2222-3333-4444-555555555555";

describe("pairing code shape", () => {
	it("accepts the minted shape and nothing else", () => {
		expect(isPairingCodeShape(CODE)).toBe(true);
		expect(isPairingCodeShape(`${CODE}x`)).toBe(false);
		expect(isPairingCodeShape(CODE.replace("alethia_pair_", "pair_"))).toBe(false);
		expect(isPairingCodeShape(`alethia_pair_${"A".repeat(31)};`)).toBe(false);
		expect(isPairingCodeShape(undefined)).toBe(false);
	});

	it("only a well-shaped code reaches a command", () => {
		expect(pairArgs(CODE)).toEqual(["--pair", CODE]);
		// Anything else — including text with shell metacharacters — adds nothing to the command.
		expect(pairArgs("alethia_pair_$(rm -rf ~)")).toEqual([]);
		expect(pairArgs(null)).toEqual([]);
	});
});

describe("what a script may deliver", () => {
	it("takes each cloud's ids in the connect form's own shape", () => {
		expect(pairingValuesSchema.safeParse({ cloud: "aws", roleArn: "arn:aws:iam::123456789012:role/AlethiaProvisionerRole" }).success).toBe(true);
		expect(
			pairingValuesSchema.safeParse({ cloud: "azure", subscriptionId: GUID, tenantId: GUID, clientId: GUID, resourceGroup: "rg-shop" }).success,
		).toBe(true);
		expect(pairingValuesSchema.safeParse({ cloud: "gcp", projectId: "my-project-123", projectNumber: "123456789012" }).success).toBe(true);
		expect(pairingValuesSchema.safeParse({ cloud: "alibaba", roleArn: "acs:ram::5123456789012345:role/AlethiaProvisioner" }).success).toBe(true);
	});

	it("refuses an id of the wrong shape", () => {
		expect(pairingValuesSchema.safeParse({ cloud: "aws", roleArn: "arn:aws:cloudformation:eu-west-1:123456789012:stack/x" }).success).toBe(false);
		expect(pairingValuesSchema.safeParse({ cloud: "azure", subscriptionId: "nope", tenantId: GUID, clientId: GUID }).success).toBe(false);
		expect(pairingValuesSchema.safeParse({ cloud: "gcp", projectId: "My_Project", projectNumber: "1" }).success).toBe(false);
		expect(pairingValuesSchema.safeParse({ cloud: "azure", subscriptionId: GUID, tenantId: GUID, clientId: GUID, resourceGroup: "bad'rg" }).success).toBe(false);
	});

	it("refuses any key the form does not collect, so nothing else can be parked in a row", () => {
		expect(
			pairingValuesSchema.safeParse({ cloud: "aws", roleArn: "arn:aws:iam::123456789012:role/R", note: "<script>" }).success,
		).toBe(false);
		expect(pairingSubmissionSchema.safeParse({ code: CODE, org: ORG, values: { cloud: "gcp", projectId: "my-project-123", projectNumber: "1" }, extra: 1 }).success).toBe(false);
	});

	it("refuses a cloud that has no setup script", () => {
		expect(pairingValuesSchema.safeParse({ cloud: "hetzner", token: "x" }).success).toBe(false);
	});

	it("takes a submission with an organization id in any case, and normalises it", () => {
		const parsed = pairingSubmissionSchema.safeParse({
			code: CODE,
			org: ORG.toUpperCase(),
			values: { cloud: "gcp", projectId: "my-project-123", projectNumber: "1" },
		});
		expect(parsed.success && parsed.data.org).toBe(ORG);
		expect(pairingSubmissionSchema.safeParse({ code: CODE, org: "not-an-org", values: { cloud: "gcp", projectId: "my-project-123", projectNumber: "1" } }).success).toBe(false);
	});
});

describe("the account the person confirms", () => {
	it("names the account each cloud's ids belong to", () => {
		expect(pairingAccountLabel({ cloud: "aws", roleArn: "arn:aws:iam::123456789012:role/R" })).toBe("AWS account 123456789012");
		expect(pairingAccountLabel({ cloud: "alibaba", roleArn: "acs:ram::5123456789012345:role/R" })).toBe("Alibaba Cloud account 5123456789012345");
		expect(pairingAccountLabel({ cloud: "azure", subscriptionId: GUID, tenantId: GUID, clientId: GUID })).toBe(`Azure subscription ${GUID}`);
		expect(pairingAccountLabel({ cloud: "azure", subscriptionId: GUID, tenantId: GUID, clientId: GUID, resourceGroup: "rg" })).toBe(
			`Azure subscription ${GUID}, resource group rg`,
		);
		expect(pairingAccountLabel({ cloud: "gcp", projectId: "my-project-123", projectNumber: "42" })).toBe("GCP project my-project-123 (42)");
	});
});
