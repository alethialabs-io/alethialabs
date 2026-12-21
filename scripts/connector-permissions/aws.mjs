// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// AWS: infra/connector/aws/permissions.json → the CloudShell script, the OpenTofu module, the
// CloudFormation template and the console's preflight constants. The version is a role tag.

import { readFileSync } from "node:fs";
import { checkVersion, consoleHeader, makeContext, tsStringArray, wrapComment } from "./lib.mjs";

const SOURCE = "infra/connector/aws/permissions.json";
const SCRIPT = "infra/connector/aws/alethia-aws-setup.sh";
const TOFU = "infra/connector/aws/alethia-bootstrap.tf";
const CFN = "infra/connector/aws/alethia-bootstrap.yaml";
const CONSOLE_TS = "apps/console/lib/cloud-providers/generated/aws-connector-permissions.ts";

/** AWS's managed-policy size limit, counted without whitespace. */
const MANAGED_POLICY_LIMIT = 6144;
/** `aws cloudformation deploy --template-file` without an S3 bucket refuses a larger body. */
const CFN_INLINE_TEMPLATE_LIMIT = 51_200;

/** Lists an Allow statement's actions as an array (IAM allows a bare string). */
function actionsOf(statement) {
	if (statement.Action === undefined) return [];
	return Array.isArray(statement.Action) ? statement.Action : [statement.Action];
}

/**
 * Every concrete action an UNCONDITIONAL Allow grants: what the console simulates against a connected
 * role. Wildcards cannot be simulated and conditional grants need request context, so both are left
 * to the policy itself.
 */
function requiredActions(policies) {
	const out = new Set();
	for (const p of policies) {
		for (const s of p.document.Statement) {
			if (s.Effect !== "Allow" || s.Condition) continue;
			for (const a of actionsOf(s)) if (!a.includes("*") && !a.includes("?")) out.add(a);
		}
	}
	return [...out].sort();
}

/** Compact JSON with each statement on its own lines — readable in a script, small in a template. */
function policyJson(doc, indent) {
	const pad = (n) => indent + "  ".repeat(n);
	const stmts = doc.Statement.map((s) => {
		const fields = Object.entries(s).map(([k, v]) => `${pad(2)}${JSON.stringify(k)}: ${JSON.stringify(v)}`);
		return `${pad(1)}{\n${fields.join(",\n")}\n${pad(1)}}`;
	});
	return `${indent}{\n${pad(1)}"Version": ${JSON.stringify(doc.Version)},\n${pad(1)}"Statement": [\n${stmts
		.map((s) => `  ${s.replace(/\n/g, "\n  ")}`)
		.join(",\n")}\n${pad(1)}]\n${indent}}`;
}

/** Renders the shell region: the version, the policy list and one heredoc per policy document. */
function renderScript(set) {
	const lines = [
		`CONNECTOR_PERMISSIONS_VERSION="${set.version}"`,
		`CONNECTOR_VERSION_TAG_KEY="${set.tagKey}"`,
		`CONNECTOR_POLICIES="${set.policies.map((p) => `${p.key}:${p.suffix}`).join(" ")}"`,
	];
	for (const p of set.policies) {
		lines.push(`cat >"\${TMPD}/${p.key}.json" <<'JSON'`, policyJson(p.document, ""), "JSON");
	}
	return lines.join("\n");
}

/** Renders the OpenTofu region: the version locals, one aws_iam_policy per document, the attachments. */
function renderTofu(set) {
	const out = [
		"locals {",
		`  connector_permissions_version = "${set.version}"`,
		`  connector_version_tag_key     = "${set.tagKey}"`,
		"}",
	];
	for (const p of set.policies) {
		out.push(
			"",
			...wrapComment(p.description, "# "),
			`resource "aws_iam_policy" "${p.key}" {`,
			`  name   = "\${var.role_name}-${p.suffix}"`,
			"  policy = <<-JSON",
			policyJson(p.document, "    "),
			"  JSON",
			"}",
		);
	}
	const width = Math.max(...set.policies.map((p) => p.key.length));
	out.push(
		"",
		'resource "aws_iam_role_policy_attachment" "scoped" {',
		"  for_each = {",
		...set.policies.map((p) => `    ${p.key.padEnd(width)} = aws_iam_policy.${p.key}.arn`),
		"  }",
		"  role       = aws_iam_role.alethia_role.name",
		"  policy_arn = each.value",
		"}",
	);
	return out.join("\n");
}

/** Renders the CloudFormation Mappings region (the version the role's tag reads). */
function renderCfnMapping(set) {
	return ["ConnectorPermissions:", "  Set:", `    Version: '${set.version}'`].join("\n");
}

/** Renders the CloudFormation managed policies, each attached to the role by `Roles`. */
function renderCfnPolicies(set) {
	const out = [];
	for (const p of set.policies) {
		out.push(
			...wrapComment(p.description, "# "),
			`AlethiaPolicy${p.suffix}:`,
			"  Type: AWS::IAM::ManagedPolicy",
			"  Properties:",
			`    Description: ${JSON.stringify(`Alethia connector permission set v${set.version}: ${p.suffix}`)}`,
			"    Roles:",
			"      - !Ref AlethiaProvisionerRole",
			`    PolicyDocument: ${JSON.stringify(p.document)}`,
		);
	}
	return out.join("\n");
}

/** Renders the console module the preflight imports. */
function renderConsole(set) {
	const actions = requiredActions(set.policies);
	return `${consoleHeader(SOURCE, "the setup script, the OpenTofu module and the CloudFormation template")}
/** The AWS connector permission set the setup artifacts create, stamped on the role as a tag. */
export const AWS_CONNECTOR_PERMISSIONS_VERSION = ${set.version};

/** The role tag that carries {@link AWS_CONNECTOR_PERMISSIONS_VERSION}. */
export const AWS_CONNECTOR_VERSION_TAG_KEY = ${JSON.stringify(set.tagKey)};

/**
 * Every concrete action an unconditional Allow in the permission set grants: what the preflight asks
 * IAM to simulate for a connected role (${actions.length} actions).
 */
${tsStringArray("AWS_CONNECTOR_REQUIRED_ACTIONS", actions)}`;
}

/** Validates the source's shape and the AWS limits the artifacts must respect. */
function validate(ctx, set) {
	if (typeof set.tagKey !== "string" || !set.tagKey) ctx.problems.push(`${SOURCE}: tagKey is missing`);
	const keys = new Set();
	for (const p of set.policies) {
		if (keys.has(p.key)) ctx.problems.push(`${SOURCE}: duplicate policy key ${p.key}`);
		keys.add(p.key);
		if (!/^[a-z_]+$/.test(p.key) || !/^[A-Za-z]+$/.test(p.suffix)) ctx.problems.push(`${SOURCE}: bad key/suffix on ${p.key}`);
		const size = JSON.stringify(p.document).replace(/\s/g, "").length;
		if (size > MANAGED_POLICY_LIMIT) {
			ctx.problems.push(`${SOURCE}: policy ${p.key} is ${size} characters; AWS refuses a managed policy over ${MANAGED_POLICY_LIMIT}. Split it.`);
		}
		for (const s of p.document.Statement) {
			for (const a of actionsOf(s)) {
				if (!/^[a-z0-9-]+:[A-Za-z0-9*?]+$/.test(a)) ctx.problems.push(`${SOURCE}: ${p.key}: malformed action ${JSON.stringify(a)}`);
			}
		}
	}
}

/** Generates every AWS artifact; returns the context with its outputs and problems. */
export function generateAws() {
	const ctx = makeContext(SOURCE);
	const set = JSON.parse(readFileSync(SOURCE, "utf8"));
	validate(ctx, set);
	checkVersion(ctx, set, set.policies);
	ctx.region(SCRIPT, "aws-permissions", renderScript(set));
	ctx.region(TOFU, "aws-permissions", renderTofu(set));
	ctx.region(CFN, "aws-permissions-mapping", renderCfnMapping(set));
	ctx.region(CFN, "aws-permissions-policies", renderCfnPolicies(set));
	const cfn = ctx.read(CFN);
	if (Buffer.byteLength(cfn) > CFN_INLINE_TEMPLATE_LIMIT) {
		ctx.problems.push(`${CFN}: ${Buffer.byteLength(cfn)} bytes; \`aws cloudformation deploy --template-file\` (the CLI's local flow) refuses over ${CFN_INLINE_TEMPLATE_LIMIT}.`);
	}
	ctx.outputs.set(CONSOLE_TS, renderConsole(set));
	return { name: "AWS", version: set.version, ctx };
}
