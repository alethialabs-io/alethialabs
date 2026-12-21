#!/usr/bin/env node
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The AWS connector's permission set has ONE source of truth: infra/connector/aws/permissions.json.
// This writes it into every artifact that creates the connector role, so the three setup paths can
// never grant different actions again:
//
//   infra/connector/aws/alethia-aws-setup.sh   (CloudShell script)   region `generated:aws-permissions`
//   infra/connector/aws/alethia-bootstrap.tf   (OpenTofu module)     region `generated:aws-permissions`
//   infra/connector/aws/alethia-bootstrap.yaml (CloudFormation)      regions `generated:aws-permissions-*`
//   apps/console/lib/cloud-providers/generated/aws-connector-permissions.ts (the console's preflight)
//
// Measured reason (2026-12-21, prod): a role made by an older script lacked iam:TagPolicy; the
// console said "Connection verified", the plan passed, and the deploy hung 40 minutes on AccessDenied.
// The CloudFormation template had drifted further still (service wildcards, no autoscaling SLR).
//
// Versioning: `version` is stamped on the role as the tag `tagKey`. `digests` records the sha256 of
// the policies each version shipped, so changing an action without bumping `version` is refused here
// (an old role tagged with the same number would otherwise pass the console's fast path).
//
// Run: node scripts/gen-connector-permissions.mjs           (rewrite the regions, record the digest)
//      node scripts/gen-connector-permissions.mjs --check   (exit 1 on any drift; CI)
// After writing, run `pnpm sync:connector-assets` so the served copies follow.

import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";

const SOURCE = "infra/connector/aws/permissions.json";
const SCRIPT = "infra/connector/aws/alethia-aws-setup.sh";
const TOFU = "infra/connector/aws/alethia-bootstrap.tf";
const CFN = "infra/connector/aws/alethia-bootstrap.yaml";
const CONSOLE_TS = "apps/console/lib/cloud-providers/generated/aws-connector-permissions.ts";

/** AWS's managed-policy size limit, counted without whitespace. */
const MANAGED_POLICY_LIMIT = 6144;
/** `aws cloudformation deploy --template-file` without an S3 bucket refuses a larger body. */
const CFN_INLINE_TEMPLATE_LIMIT = 51_200;

const check = process.argv.includes("--check");
const problems = [];

/** sha256 over the canonical JSON of the policies — what a version number promises. */
function digestOf(policies) {
	return createHash("sha256").update(JSON.stringify(policies)).digest("hex");
}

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

/** Replaces the body between `# >>> generated:<name>` and `# <<< generated:<name>`, keeping the markers. */
function replaceRegion(text, file, name, body) {
	const re = new RegExp(`^([ \\t]*)# >>> generated:${name}\\b[^\\n]*\\n[\\s\\S]*?^[ \\t]*# <<< generated:${name}[^\\n]*$`, "m");
	const m = text.match(re);
	if (!m) {
		problems.push(`${file}: no "# >>> generated:${name}" … "# <<< generated:${name}" region`);
		return text;
	}
	const indent = m[1];
	const open = `${indent}# >>> generated:${name} — from ${SOURCE} by \`pnpm gen:connector-permissions\`. Edit that file, not this block.`;
	const close = `${indent}# <<< generated:${name}`;
	const inner = body
		.split("\n")
		.map((l) => (l === "" ? "" : indent + l))
		.join("\n");
	return text.replace(re, () => `${open}\n${inner}\n${close}`);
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

/** CloudFormation logical id for a policy key: compute_net → AlethiaPolicyComputeNet. */
function cfnLogicalId(p) {
	return `AlethiaPolicy${p.suffix}`;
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
			`${cfnLogicalId(p)}:`,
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
	return `// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// GENERATED by scripts/gen-connector-permissions.mjs — DO NOT EDIT.
// Source of truth: ${SOURCE}, which is also written into the setup script,
// the OpenTofu module and the CloudFormation template. Run \`pnpm gen:connector-permissions\`.

/** The AWS connector permission set the setup artifacts create, stamped on the role as a tag. */
export const AWS_CONNECTOR_PERMISSIONS_VERSION = ${set.version};

/** The role tag that carries {@link AWS_CONNECTOR_PERMISSIONS_VERSION}. */
export const AWS_CONNECTOR_VERSION_TAG_KEY = ${JSON.stringify(set.tagKey)};

/**
 * Every concrete action an unconditional Allow in the permission set grants: what the preflight asks
 * IAM to simulate for a connected role (${actions.length} actions).
 */
export const AWS_CONNECTOR_REQUIRED_ACTIONS: readonly string[] = [
${actions.map((a) => `\t${JSON.stringify(a)},`).join("\n")}
];
`;
}

/** Wraps prose into comment lines of at most ~100 columns. */
function wrapComment(text, prefix) {
	const words = text.split(/\s+/);
	const lines = [];
	let cur = "";
	for (const w of words) {
		if (cur && (cur + " " + w).length > 98) {
			lines.push(prefix + cur);
			cur = w;
		} else cur = cur ? `${cur} ${w}` : w;
	}
	if (cur) lines.push(prefix + cur);
	return lines;
}

/** Validates the source's shape and the AWS limits the artifacts must respect. */
function validate(set) {
	if (!Number.isInteger(set.version) || set.version < 1) problems.push(`${SOURCE}: version must be a positive integer`);
	if (typeof set.tagKey !== "string" || !set.tagKey) problems.push(`${SOURCE}: tagKey is missing`);
	const keys = new Set();
	for (const p of set.policies) {
		if (keys.has(p.key)) problems.push(`${SOURCE}: duplicate policy key ${p.key}`);
		keys.add(p.key);
		if (!/^[a-z_]+$/.test(p.key) || !/^[A-Za-z]+$/.test(p.suffix)) problems.push(`${SOURCE}: bad key/suffix on ${p.key}`);
		const size = JSON.stringify(p.document).replace(/\s/g, "").length;
		if (size > MANAGED_POLICY_LIMIT) {
			problems.push(`${SOURCE}: policy ${p.key} is ${size} characters; AWS refuses a managed policy over ${MANAGED_POLICY_LIMIT}. Split it.`);
		}
		for (const s of p.document.Statement) {
			for (const a of actionsOf(s)) {
				if (!/^[a-z0-9-]+:[A-Za-z0-9*?]+$/.test(a)) problems.push(`${SOURCE}: ${p.key}: malformed action ${JSON.stringify(a)}`);
			}
		}
	}
	const digest = digestOf(set.policies);
	const recorded = set.digests?.[String(set.version)];
	if (recorded && recorded !== digest) {
		problems.push(
			`${SOURCE}: the policies changed but "version" is still ${set.version}. Bump it to ${set.version + 1}: a role already tagged v${set.version} would otherwise pass the console's preflight without the new actions.`,
		);
	}
	for (const [v, d] of Object.entries(set.digests ?? {})) {
		if (Number(v) !== set.version && d === digest) problems.push(`${SOURCE}: version ${set.version} repeats the policies of version ${v}`);
	}
	return { digest, recorded };
}

const raw = readFileSync(SOURCE, "utf8");
const set = JSON.parse(raw);
const { digest, recorded } = validate(set);

const outputs = new Map();
const read = (f) => outputs.get(f) ?? readFileSync(f, "utf8");
outputs.set(SCRIPT, replaceRegion(read(SCRIPT), SCRIPT, "aws-permissions", renderScript(set)));
outputs.set(TOFU, replaceRegion(read(TOFU), TOFU, "aws-permissions", renderTofu(set)));
let cfn = replaceRegion(read(CFN), CFN, "aws-permissions-mapping", renderCfnMapping(set));
cfn = replaceRegion(cfn, CFN, "aws-permissions-policies", renderCfnPolicies(set));
outputs.set(CFN, cfn);
if (Buffer.byteLength(cfn) > CFN_INLINE_TEMPLATE_LIMIT) {
	problems.push(`${CFN}: ${Buffer.byteLength(cfn)} bytes; \`aws cloudformation deploy --template-file\` (the CLI's local flow) refuses over ${CFN_INLINE_TEMPLATE_LIMIT}.`);
}
outputs.set(CONSOLE_TS, renderConsole(set));
if (!recorded) {
	set.digests = { ...(set.digests ?? {}), [String(set.version)]: digest };
	outputs.set(SOURCE, `${JSON.stringify(set, null, "\t")}\n`);
}

if (problems.length) {
	console.error(`✗ connector permissions:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
	process.exit(1);
}

const stale = [];
for (const [file, next] of outputs) {
	let before = null;
	try {
		before = readFileSync(file, "utf8");
	} catch {}
	if (before === next) continue;
	if (check) stale.push(file);
	else {
		writeFileSync(file, next);
		console.log(`  wrote ${file}`);
	}
}
if (check && stale.length) {
	console.error(
		`✗ connector permission set out of date (source of truth: ${SOURCE}):\n${stale.map((f) => `  - ${f}`).join("\n")}\n  Run \`pnpm gen:connector-permissions\`, then \`pnpm sync:connector-assets\`, and commit the result.`,
	);
	process.exit(1);
}
console.log(
	check
		? `✓ connector permission set v${set.version} matches the setup script, the OpenTofu module, the CloudFormation template and the console`
		: `✓ connector permission set v${set.version} written`,
);
