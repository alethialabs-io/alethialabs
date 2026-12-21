// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// The connector permission preflight (lib/cloud-providers/permissions). The defect it exists for,
// measured on prod 2026-12-21: a role made by an older setup script lacked iam:TagPolicy, the console
// said "Connection verified", the plan passed, and the deploy failed every aws_iam_policy create — the
// VPC CNI's IRSA policy among them — so the node group sat CREATING for 30+ minutes. Each case below is
// a way that role could have been let through again.

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
	type AwsIamPort,
	checkAwsConnectorPermissions,
	roleNameFromArn,
} from "@/lib/cloud-providers/permissions/aws";
import {
	actionMatches,
	actionsNotGranted,
	connectorPermissionRefusal,
	decideConnectorPermissions,
	parseVersionTag,
} from "@/lib/cloud-providers/permissions/evaluate";
import {
	AWS_CONNECTOR_PERMISSIONS_VERSION,
	AWS_CONNECTOR_REQUIRED_ACTIONS,
	AWS_CONNECTOR_VERSION_TAG_KEY,
} from "@/lib/cloud-providers/generated/aws-connector-permissions";

const repo = (...p: string[]) => resolve(__dirname, "../../../../..", ...p);

/** The canonical permission set, read as the generator reads it. */
interface PermissionSet {
	version: number;
	tagKey: string;
	policies: { key: string; suffix: string; document: { Statement: Statement[] } }[];
}
interface Statement {
	Sid?: string;
	Effect: string;
	Action?: string | string[];
	Condition?: object;
}

/** Narrows parsed JSON to the permission set's shape (enough for these assertions). */
function isPermissionSet(v: unknown): v is PermissionSet {
	return typeof v === "object" && v !== null && "version" in v && "policies" in v;
}

const parsedSet: unknown = JSON.parse(
	readFileSync(repo("infra/connector/aws/permissions.json"), "utf8"),
);
if (!isPermissionSet(parsedSet)) throw new Error("permissions.json lost its shape");
const SET = parsedSet;

/** The policy documents a role made by the script BEFORE #7289 carried: no TagPolicy family. */
function preTagPolicyDocuments(): unknown[] {
	const dropped = new Set([
		"iam:TagPolicy",
		"iam:UntagPolicy",
		"iam:ListPolicyTags",
		"iam:SimulatePrincipalPolicy",
	]);
	return SET.policies.map((p) => ({
		Version: "2012-10-17",
		Statement: p.document.Statement.filter((s) => s.Sid !== "ConnectorSelfCheck").map((s) => ({
			...s,
			Action: Array.isArray(s.Action) ? s.Action.filter((a) => !dropped.has(a)) : s.Action,
		})),
	}));
}

const ROLE = "arn:aws:iam::123456789012:role/AlethiaProvisionerRole";

/** A fake IAM answering from fixed data; each method can be made to fail like a denied call. */
function fakePort(over: Partial<AwsIamPort> = {}): AwsIamPort {
	return {
		roleTags: vi.fn(async () => new Map<string, string>()),
		simulateDenied: vi.fn(async () => []),
		policyDocuments: vi.fn(async () => []),
		...over,
	};
}

/** What IAM throws for an action the role lacks. */
function accessDenied(): Error {
	const e = new Error("User is not authorized to perform: iam:SimulatePrincipalPolicy");
	e.name = "AccessDenied";
	return e;
}

describe("parseVersionTag", () => {
	it("reads a positive integer and nothing else", () => {
		expect(parseVersionTag("3")).toBe(3);
		expect(parseVersionTag(" 2 ")).toBe(2);
		expect(parseVersionTag("0")).toBeNull();
		expect(parseVersionTag("v2")).toBeNull();
		expect(parseVersionTag("")).toBeNull();
		expect(parseVersionTag(undefined)).toBeNull();
	});
});

describe("actionMatches", () => {
	it("matches IAM wildcards case-insensitively and nothing looser", () => {
		expect(actionMatches("ec2:Describe*", "ec2:DescribeVpcs")).toBe(true);
		expect(actionMatches("iam:*", "iam:TagPolicy")).toBe(true);
		expect(actionMatches("*", "s3:PutObject")).toBe(true);
		expect(actionMatches("IAM:tagpolicy", "iam:TagPolicy")).toBe(true);
		expect(actionMatches("iam:Tag?olicy", "iam:TagPolicy")).toBe(true);
		expect(actionMatches("iam:TagRole", "iam:TagPolicy")).toBe(false);
		expect(actionMatches("iam:Tag", "iam:TagPolicy")).toBe(false);
		expect(actionMatches("ec2:Describe*", "eks:DescribeCluster")).toBe(false);
	});
});

describe("actionsNotGranted (a role read back and evaluated locally)", () => {
	it("finds exactly the actions the pre-#7289 role lacked, iam:TagPolicy first among them", () => {
		const missing = actionsNotGranted(AWS_CONNECTOR_REQUIRED_ACTIONS, preTagPolicyDocuments());
		expect(missing).toEqual([
			"iam:ListPolicyTags",
			"iam:SimulatePrincipalPolicy",
			"iam:TagPolicy",
			"iam:UntagPolicy",
		]);
	});

	it("finds nothing missing on the current set, and on an AdministratorAccess role", () => {
		expect(
			actionsNotGranted(
				AWS_CONNECTOR_REQUIRED_ACTIONS,
				SET.policies.map((p) => p.document),
			),
		).toEqual([]);
		const admin = { Statement: { Effect: "Allow", Action: "*", Resource: "*" } };
		expect(actionsNotGranted(AWS_CONNECTOR_REQUIRED_ACTIONS, [admin])).toEqual([]);
	});

	it("counts a conditional Allow as granted, and only an unconditional Deny as taking away", () => {
		const docs = [
			{
				Statement: [
					{
						Effect: "Allow",
						Action: ["iam:TagPolicy", "iam:CreatePolicy"],
						Resource: "*",
						Condition: { StringEquals: { "aws:RequestedRegion": "eu-west-1" } },
					},
					{ Effect: "Deny", Action: "iam:CreatePolicy", Resource: "*" },
					{
						Effect: "Deny",
						Action: "iam:TagPolicy",
						Resource: "*",
						Condition: { Bool: { "aws:MultiFactorAuthPresent": "false" } },
					},
				],
			},
		];
		expect(actionsNotGranted(["iam:TagPolicy", "iam:CreatePolicy"], docs)).toEqual([
			"iam:CreatePolicy",
		]);
	});

	it("honours NotAction, and answers null — not 'everything missing' — when nothing parses", () => {
		const docs = [{ Statement: [{ Effect: "Allow", NotAction: ["iam:*"], Resource: "*" }] }];
		expect(actionsNotGranted(["ec2:CreateVpc", "iam:TagPolicy"], docs)).toEqual([
			"iam:TagPolicy",
		]);
		expect(actionsNotGranted(["iam:TagPolicy"], [null, "not a policy"])).toBeNull();
	});
});

describe("decideConnectorPermissions", () => {
	const required = 2;

	it("trusts a current tag without further evidence", () => {
		const v = decideConnectorPermissions({
			requiredVersion: required,
			roleVersion: 2,
			simulatedMissing: null,
			policyMissing: null,
		});
		expect(v).toMatchObject({ status: "current", evidence: "tag", missing: [] });
	});

	it("prefers the simulation over a policy read-back", () => {
		const v = decideConnectorPermissions({
			requiredVersion: required,
			roleVersion: null,
			simulatedMissing: ["iam:TagPolicy"],
			policyMissing: ["s3:PutObject"],
		});
		expect(v).toMatchObject({ status: "stale", evidence: "simulate", missing: ["iam:TagPolicy"] });
	});

	it("reads an older tag with nothing missing as current (the role was widened by hand)", () => {
		const v = decideConnectorPermissions({
			requiredVersion: required,
			roleVersion: 1,
			simulatedMissing: [],
			policyMissing: null,
		});
		expect(v.status).toBe("current");
	});

	it("refuses an older TAGGED role it cannot inspect, but never an untagged one", () => {
		expect(
			decideConnectorPermissions({
				requiredVersion: required,
				roleVersion: 1,
				simulatedMissing: null,
				policyMissing: null,
			}),
		).toMatchObject({ status: "stale", evidence: "tag", missing: [] });
		expect(
			decideConnectorPermissions({
				requiredVersion: required,
				roleVersion: null,
				simulatedMissing: null,
				policyMissing: null,
			}),
		).toMatchObject({ status: "unknown", evidence: "none" });
	});
});

describe("checkAwsConnectorPermissions", () => {
	it("stops at a current version tag: one call, no simulation", async () => {
		const port = fakePort({
			roleTags: vi.fn(
				async () =>
					new Map([[AWS_CONNECTOR_VERSION_TAG_KEY, String(AWS_CONNECTOR_PERMISSIONS_VERSION)]]),
			),
		});
		const v = await checkAwsConnectorPermissions(ROLE, port);
		expect(v.status).toBe("current");
		expect(port.simulateDenied).not.toHaveBeenCalled();
		expect(port.roleTags).toHaveBeenCalledWith("AlethiaProvisionerRole");
	});

	it("simulates every required action for an untagged role and lists what IAM denies", async () => {
		const port = fakePort({ simulateDenied: vi.fn(async () => ["iam:TagPolicy"]) });
		const v = await checkAwsConnectorPermissions(ROLE, port);
		expect(port.simulateDenied).toHaveBeenCalledWith(ROLE, AWS_CONNECTOR_REQUIRED_ACTIONS);
		expect(v).toMatchObject({ status: "stale", evidence: "simulate", missing: ["iam:TagPolicy"] });
		expect(port.policyDocuments).not.toHaveBeenCalled();
	});

	it("falls back to the role's own policies when it may not simulate — the 2026-12-21 role", async () => {
		const port = fakePort({
			simulateDenied: vi.fn(async () => {
				throw accessDenied();
			}),
			policyDocuments: vi.fn(async () => preTagPolicyDocuments()),
		});
		const v = await checkAwsConnectorPermissions(ROLE, port);
		expect(v.status).toBe("stale");
		expect(v.evidence).toBe("policies");
		expect(v.missing).toContain("iam:TagPolicy");
		expect(v.roleVersion).toBeNull();
	});

	it("answers unknown — never a throw, never a refusal — when nothing can be read", async () => {
		const port = fakePort({
			roleTags: vi.fn(async () => {
				throw accessDenied();
			}),
			simulateDenied: vi.fn(async () => {
				throw accessDenied();
			}),
			policyDocuments: vi.fn(async () => {
				throw accessDenied();
			}),
		});
		const v = await checkAwsConnectorPermissions(ROLE, port);
		expect(v.status).toBe("unknown");
		expect(connectorPermissionRefusal(v, { cloud: "AWS", principal: ROLE })).toBeNull();
	});
});

describe("roleNameFromArn", () => {
	it("takes the last segment of a pathed role and refuses what is not a role", () => {
		expect(roleNameFromArn(ROLE)).toBe("AlethiaProvisionerRole");
		expect(roleNameFromArn("arn:aws:iam::123456789012:role/alethia-e2e/alethia-e2e-nightly")).toBe(
			"alethia-e2e-nightly",
		);
		expect(roleNameFromArn("arn:aws:iam::123456789012:user/someone")).toBeNull();
	});
});

describe("connectorPermissionRefusal", () => {
	const subject = { cloud: "AWS", principal: ROLE };

	it("names the missing actions, the version gap and the one fix", () => {
		const msg = connectorPermissionRefusal(
			{
				status: "stale",
				roleVersion: null,
				requiredVersion: 1,
				missing: ["iam:TagPolicy", "iam:UntagPolicy"],
				evidence: "policies",
			},
			subject,
		);
		expect(msg).toContain("missing 2 permissions");
		expect(msg).toContain("iam:TagPolicy, iam:UntagPolicy");
		expect(msg).toContain(ROLE);
		expect(msg).toContain("before the connector's permissions were versioned");
		expect(msg).toContain("Re-run the setup command");
		expect(msg).toContain("Nothing was planned or created.");
	});

	it("summarises a long list instead of printing hundreds of actions", () => {
		const missing = Array.from({ length: 30 }, (_, i) => `ec2:Action${i}`);
		const msg = connectorPermissionRefusal(
			{ status: "stale", roleVersion: 1, requiredVersion: 2, missing, evidence: "simulate" },
			subject,
		);
		expect(msg).toContain("and 18 more");
		expect(msg).toContain("permission set v1; the current set is v2");
		expect(msg).not.toContain("ec2:Action29");
	});

	it("refuses a stale tag with no list, and does not refuse current or unknown", () => {
		expect(
			connectorPermissionRefusal(
				{ status: "stale", roleVersion: 1, requiredVersion: 2, missing: [], evidence: "tag" },
				subject,
			),
		).toContain("older permission set");
		const statuses: ("current" | "unknown")[] = ["current", "unknown"];
		for (const status of statuses) {
			expect(
				connectorPermissionRefusal(
					{ status, roleVersion: null, requiredVersion: 1, missing: [], evidence: "none" },
					subject,
				),
			).toBeNull();
		}
	});
});
