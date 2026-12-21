// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// A failed apply's errors grouped by cause (beta run 2026-12-21). The job page showed forty
// "creating IAM Policy … AccessDenied … iam:TagPolicy" blocks as one wall; the summary must read them
// as ONE cause, counted, with the resources it hit, and name the missing permission first.
//
// FIXTURES ARE THE WIRE SHAPE: OpenTofu's diagnostic as the aws provider (aws-sdk-go-v2) prints it,
// with the box-drawing gutter tofu draws in colour mode, account and request ids zeroed. The runner's
// own wrapper (`Error: tofu apply failed: exit status 1`, then the same errors again) is included
// because that is what the log ends with.

import { describe, expect, it } from "vitest";
import { groupAdvice, groupTitle, summarizeFailure } from "@/lib/jobs/failure-summary";

/** One refused IAM policy create, as tofu prints it. */
function tagPolicyDenied(n: number): string {
	return [
		"╷",
		`│ Error: creating IAM Policy (alethia-beta-r1-p${n}): operation error IAM: CreatePolicy, https response error StatusCode: 403, RequestID: 00000000-0000-0000-0000-0000000000${n}, api error AccessDenied: User: arn:aws:sts::000000000000:assumed-role/AlethiaDeploy/alethia is not authorized to perform: iam:TagPolicy on resource: policy alethia-beta-r1-p${n} because no identity-based policy allows the iam:TagPolicy action`,
		"│ ",
		`│   with module.eks[0].aws_iam_policy.p${n},`,
		`│   on .terraform/modules/eks/main.tf line ${n}, in resource "aws_iam_policy" "p${n}":`,
		"╵",
		"",
	].join("\n");
}

const NODE_GROUP =
	'Error: creating EKS Node Group (alethia:workers): operation error EKS: CreateNodegroup, https response error StatusCode: 400, RequestID: 0, api error InvalidParameterException: Subnets are required\n\n  with module.eks[0].module.eks.module.eks_managed_node_group["eks_workers"].aws_eks_node_group.this[0],\n';

describe("summarizeFailure", () => {
	it("forty refusals of one action are one cause, counted, with each resource once", () => {
		const log = Array.from({ length: 40 }, (_, i) => tagPolicyDenied(i + 1)).join("");
		const summary = summarizeFailure(log);
		expect(summary.groups).toHaveLength(1);
		const [group] = summary.groups;
		expect(group).toMatchObject({
			cause: "permission",
			cloud: "aws",
			code: "AccessDenied",
			action: "iam:TagPolicy",
			operation: "creating IAM Policy",
			count: 40,
		});
		expect(group?.addresses).toHaveLength(40);
		expect(group?.addresses[0]).toBe("module.eks[0].aws_iam_policy.p1");
		expect(summary.primary).toBe(group);
	});

	it("the runner's wrapper and the errors it repeats are not counted twice", () => {
		const errors = tagPolicyDenied(1) + tagPolicyDenied(2);
		const log = `${errors}Error: tofu apply failed: exit status 1\n\n${errors}`;
		const summary = summarizeFailure(log);
		expect(summary.errors).toBe(2);
		expect(summary.groups.map((g) => [groupTitle(g), g.count])).toEqual([["Missing permission iam:TagPolicy", 2]]);
	});

	it("the wall form, with every newline lost, still reads", () => {
		const wall = (tagPolicyDenied(1) + tagPolicyDenied(2)).replaceAll("\n", " ");
		const summary = summarizeFailure(wall);
		expect(summary.groups).toHaveLength(1);
		expect(summary.groups[0]?.count).toBe(2);
		expect(summary.groups[0]?.addresses).toEqual(["module.eks[0].aws_iam_policy.p1", "module.eks[0].aws_iam_policy.p2"]);
	});

	it("causes stay apart, in the order they appeared, and the permission is the actionable one", () => {
		const summary = summarizeFailure(NODE_GROUP + tagPolicyDenied(1));
		expect(summary.groups.map((g) => g.cause)).toEqual(["other", "permission"]);
		expect(summary.primary?.cause).toBe("permission");
		expect(groupTitle(summary.groups[0]!)).toBe("creating EKS Node Group: InvalidParameterException");
		expect(summary.groups[0]?.addresses).toEqual([
			'module.eks[0].module.eks.module.eks_managed_node_group["eks_workers"].aws_eks_node_group.this[0]',
		]);
	});

	it("names the missing permission and the way to fix it, per cloud", () => {
		const aws = summarizeFailure(tagPolicyDenied(1)).primary!;
		expect(groupAdvice(aws)).toBe(
			"The connected role is missing iam:TagPolicy. Re-run the connection setup so it has the permission, then deploy again.",
		);
		const azure = summarizeFailure(
			"Error: creating Resource Group: unexpected status 403 (403 Forbidden) with error: AuthorizationFailed: The client 'x' with object id 'y' does not have authorization to perform action 'Microsoft.Resources/subscriptions/resourcegroups/write' over scope '/subscriptions/z'",
		).primary!;
		expect(azure).toMatchObject({ cloud: "azure", action: "Microsoft.Resources/subscriptions/resourcegroups/write" });
		expect(groupAdvice(azure)).toContain("The connected service principal is missing");
		const gcp = summarizeFailure(
			"Error: Error creating Network: googleapi: Error 403: Required 'compute.networks.create' permission for 'projects/p/global/networks/n', Permission 'compute.networks.create' denied on resource, forbidden",
		).primary!;
		expect(gcp).toMatchObject({ cloud: "gcp", code: "403", action: "compute.networks.create" });
		expect(groupAdvice(gcp)).toContain("The connected service account is missing compute.networks.create");
	});

	it("a capacity code is its own cause, with the runner's advice", () => {
		const summary = summarizeFailure(
			'Error: creating Flexible Server (Subscription: "0"): polling failed:\n\nStatus: "RegionalAllocationFailed"\nMessage: "We do not have sufficient capacity"\n\n  with module.azure_db[0].azurerm_postgresql_flexible_server.this[0],\n',
		);
		expect(summary.primary).toMatchObject({ cause: "capacity", cloud: "azure", code: "RegionalAllocationFailed" });
		expect(groupAdvice(summary.primary!)).toContain("Try another size, zone or region");
	});

	it("an error with no code is grouped by what the provider was doing, and has no advice", () => {
		const summary = summarizeFailure("Error: Invalid value for variable\n\nError: Invalid value for variable\n");
		expect(summary.groups).toHaveLength(1);
		expect(summary.groups[0]).toMatchObject({ cause: "other", code: null, operation: "Invalid value for variable" });
		expect(groupAdvice(summary.groups[0]!)).toBeNull();
	});

	it("text with no Error: block has nothing to group", () => {
		expect(summarizeFailure("runner lost its connection")).toEqual({ groups: [], primary: null, errors: 0 });
		expect(summarizeFailure("")).toEqual({ groups: [], primary: null, errors: 0 });
	});
});
