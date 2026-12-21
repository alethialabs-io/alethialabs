// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// Script / OpenTofu / CloudFormation parity for the AWS connector permission set. The three ways a
// customer creates the connector role must grant the SAME actions at the SAME version, and the console
// must require exactly what they grant. Before this, the CloudFormation template granted service
// wildcards and lacked the autoscaling service-linked role, the CLI's embedded template still attached
// AdministratorAccess, and nothing compared any of them. This reads each artifact back and parses its
// policies, rather than trusting the generator that wrote them (scripts/gen-connector-permissions.mjs).

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
	AWS_CONNECTOR_PERMISSIONS_VERSION,
	AWS_CONNECTOR_REQUIRED_ACTIONS,
	AWS_CONNECTOR_VERSION_TAG_KEY,
} from "@/lib/cloud-providers/generated/aws-connector-permissions";

const repo = (...p: string[]) => resolve(__dirname, "../../../../..", ...p);

const permissionsJson = readFileSync(repo("infra/connector/aws/permissions.json"), "utf8");
const script = readFileSync(repo("infra/connector/aws/alethia-aws-setup.sh"), "utf8");
const tofu = readFileSync(repo("infra/connector/aws/alethia-bootstrap.tf"), "utf8");
const cfn = readFileSync(repo("infra/connector/aws/alethia-bootstrap.yaml"), "utf8");

interface Statement {
	Effect: string;
	Action?: string | string[];
	Condition?: object;
}
interface Policy {
	key: string;
	suffix: string;
	document: { Version: string; Statement: Statement[] };
}

/** Narrows the parsed source to what these assertions read. */
function isSource(v: unknown): v is { version: number; tagKey: string; policies: Policy[] } {
	return typeof v === "object" && v !== null && "version" in v && "tagKey" in v && "policies" in v;
}

const parsed: unknown = JSON.parse(permissionsJson);
if (!isSource(parsed)) throw new Error("permissions.json lost its shape");
const SOURCE = parsed;

/** Parses JSON or fails the test with the artifact named. */
function parseIn(where: string, text: string | undefined): unknown {
	if (text === undefined) throw new Error(`${where}: policy not found`);
	return JSON.parse(text);
}

describe("AWS connector permission set parity", () => {
	it("the setup script writes every policy document verbatim", () => {
		for (const p of SOURCE.policies) {
			const m = script.match(new RegExp(`cat >"\\$\\{TMPD\\}/${p.key}\\.json" <<'JSON'\\n([\\s\\S]*?)\\nJSON\\n`));
			expect(parseIn(`script ${p.key}`, m?.[1]), p.key).toEqual(p.document);
		}
		expect(script).toContain(
			`CONNECTOR_POLICIES="${SOURCE.policies.map((p) => `${p.key}:${p.suffix}`).join(" ")}"`,
		);
	});

	it("the OpenTofu module creates the same policies", () => {
		for (const p of SOURCE.policies) {
			const m = tofu.match(
				new RegExp(`resource "aws_iam_policy" "${p.key}" \\{[\\s\\S]*?policy = <<-JSON\\n([\\s\\S]*?)\\n\\s*JSON\\n`),
			);
			expect(parseIn(`tofu ${p.key}`, m?.[1]), p.key).toEqual(p.document);
			expect(tofu).toContain(`name   = "\${var.role_name}-${p.suffix}"`);
		}
	});

	it("the CloudFormation template attaches the same policies as managed policies, and nothing broader", () => {
		for (const p of SOURCE.policies) {
			const m = cfn.match(
				new RegExp(`\\n  AlethiaPolicy${p.suffix}:\\n[\\s\\S]*?\\n      PolicyDocument: (\\{.*\\})\\n`),
			);
			expect(parseIn(`cfn ${p.key}`, m?.[1]), p.key).toEqual(p.document);
		}
		expect(cfn).not.toMatch(/AdministratorAccess'?\s*$/m);
		expect(cfn).not.toMatch(/^\s+Policies:\s*$/m);
		expect(cfn).not.toMatch(/'[a-z0-9-]+:\*'/);
	});

	it("all three stamp the same version on the role, under the same tag", () => {
		const v = SOURCE.version;
		expect(AWS_CONNECTOR_PERMISSIONS_VERSION).toBe(v);
		expect(AWS_CONNECTOR_VERSION_TAG_KEY).toBe(SOURCE.tagKey);
		expect(script).toContain(`CONNECTOR_PERMISSIONS_VERSION="${v}"`);
		expect(script).toContain(`CONNECTOR_VERSION_TAG_KEY="${SOURCE.tagKey}"`);
		expect(script).toMatch(/aws iam tag-role --role-name "\$\{ROLE_NAME\}"/);
		expect(tofu).toContain(`connector_permissions_version = "${v}"`);
		expect(tofu).toContain(`connector_version_tag_key     = "${SOURCE.tagKey}"`);
		expect(tofu).toMatch(/\(local\.connector_version_tag_key\) = local\.connector_permissions_version/);
		expect(cfn).toContain(`    Version: '${v}'`);
		expect(cfn).toContain(`- Key: '${SOURCE.tagKey}'`);
		expect(cfn).toContain("Value: !FindInMap [ConnectorPermissions, Set, Version]");
	});

	it("the console requires exactly the concrete, unconditional actions the set grants", () => {
		const granted = new Set<string>();
		for (const p of SOURCE.policies) {
			for (const s of p.document.Statement) {
				if (s.Effect !== "Allow" || s.Condition) continue;
				for (const a of Array.isArray(s.Action) ? s.Action : [s.Action ?? ""]) {
					if (a && !a.includes("*")) granted.add(a);
				}
			}
		}
		expect([...AWS_CONNECTOR_REQUIRED_ACTIONS]).toEqual([...granted].sort());
		// The two the preflight itself depends on, and the one whose absence started this.
		expect(AWS_CONNECTOR_REQUIRED_ACTIONS).toContain("iam:SimulatePrincipalPolicy");
		expect(AWS_CONNECTOR_REQUIRED_ACTIONS).toContain("iam:ListRoleTags");
		expect(AWS_CONNECTOR_REQUIRED_ACTIONS).toContain("iam:TagPolicy");
	});

	it("re-running the script upgrades an existing role instead of skipping its policies", () => {
		// The old loop created a policy only when it did not exist, so a re-run never added an action.
		expect(script).toMatch(/aws iam create-policy-version --policy-arn "\$\{policy_arn\}"/);
		expect(script).toContain("--set-as-default");
		// IAM keeps five versions of a managed policy; the sixth create fails unless one is pruned.
		expect(script).toMatch(/aws iam delete-policy-version/);
		expect(script).not.toMatch(/if ! aws iam get-policy[^\n]*\n\s+aws iam create-policy /);
	});
});
