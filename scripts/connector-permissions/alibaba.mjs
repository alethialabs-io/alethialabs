// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Alibaba: infra/connector/alibaba/permissions.json → the Cloud Shell script, the OpenTofu module and
// the console's preflight constants. The permission set is the four enumerated custom RAM policies and
// the service-linked-role policy (which also lets the role read its own policies for the preflight).
// The version is stamped in the RAM role's description, as `<roleDescription> (<marker>=<version>)`.
//
// The two copies had drifted before this existed: the script's Data policy lacked every KMS key verb
// main.tf gained in #2262, so a script-made connection 403'd at the ACK Secrets-encryption key
// (kms:CreateKey) after a green plan.

import { readFileSync } from "node:fs";
import { checkVersion, consoleHeader, makeContext, tsStringArray, wrapComment } from "./lib.mjs";

const SOURCE = "infra/connector/alibaba/permissions.json";
const SCRIPT = "infra/connector/alibaba/alethia-alibaba-setup.sh";
const TOFU = "infra/connector/alibaba/main.tf";
const CONSOLE_TS = "apps/console/lib/cloud-providers/generated/alibaba-connector-permissions.ts";

/** RAM's custom-policy document size limit, counted without whitespace. */
const RAM_POLICY_LIMIT = 6144;

/** The document of one provisioning policy, exactly as both artifacts create it. */
function provisionDocument(p) {
	return { Version: "1", Statement: [{ Effect: "Allow", Action: p.actions, Resource: "*" }] };
}

/** The service-linked-role policy's document. */
function slrDocument(set) {
	return { Version: "1", Statement: set.serviceLinkedRoles.statements };
}

/** The role description with the version stamped in. */
function stampedDescription(set) {
	return `${set.roleDescription} (${set.versionMarker}=${set.version})`;
}

/** Every concrete action an unconditional Allow grants: what the preflight evaluates the role for. */
function requiredActions(set) {
	const out = new Set();
	const docs = [...set.policies.map(provisionDocument), slrDocument(set)];
	for (const d of docs) {
		for (const s of d.Statement) {
			if (s.Effect !== "Allow" || s.Condition) continue;
			for (const a of [].concat(s.Action)) if (!a.includes("*")) out.add(a);
		}
	}
	return [...out].sort();
}

/** Shell: the version, the role description and the policy documents. */
function renderScriptPolicies(set) {
	return [
		`CONNECTOR_PERMISSIONS_VERSION="${set.version}"`,
		`CONNECTOR_VERSION_MARKER="${set.versionMarker}"`,
		`ROLE_DESCRIPTION=${JSON.stringify(stampedDescription(set))}`,
		...set.policies.map((p) => `POLICY_${p.key.toUpperCase()}='${JSON.stringify(provisionDocument(p))}'`),
		`SLR_DOC='${JSON.stringify(slrDocument(set))}'`,
	].join("\n");
}

/** Shell: one upsert per policy (create, else roll a new default version), then attach. */
function renderScriptUpserts(set) {
	const width = Math.max(...set.policies.map((p) => p.key.length)) + 3;
	return [
		...set.policies.map(
			(p) =>
				`upsert_policy ${`"\${ROLE_NAME}-${p.key}"`.padEnd(width + 14)} "\${POLICY_${p.key.toUpperCase()}}" ${JSON.stringify(set.policyDescription)}`,
		),
		`upsert_policy "\${SLR_POLICY_NAME}" "\${SLR_DOC}" ${JSON.stringify(set.serviceLinkedRoles.description)}`,
	].join("\n");
}

/** OpenTofu: the version locals. */
function renderTofuVersion(set) {
	return [
		"locals {",
		`  connector_permissions_version = "${set.version}"`,
		`  connector_role_description    = ${JSON.stringify(stampedDescription(set))}`,
		"}",
	].join("\n");
}

/** OpenTofu: the provisioning policies' action lists (for_each keys unchanged, so no address moves). */
function renderTofuPolicies(set) {
	const out = ["locals {", "  provisioning_custom_policies = {"];
	set.policies.forEach((p, i) => {
		if (i > 0) out.push("");
		if (p.note) out.push(...wrapComment(p.note, "    # "));
		out.push(`    ${p.key} = [`, ...p.actions.map((a) => `      "${a}",`), "    ]");
	});
	out.push("  }", "}");
	return out.join("\n");
}

/** OpenTofu: the service-linked-role policy (address unchanged). */
function renderTofuSlr(set) {
	return [
		'resource "alicloud_ram_policy" "service_linked_roles" {',
		'  policy_name     = "${var.role_name}-ServiceLinkedRoles"',
		"  policy_document = <<-JSON",
		...JSON.stringify(slrDocument(set), null, 2)
			.split("\n")
			.map((l) => `    ${l}`),
		"  JSON",
		`  description     = ${JSON.stringify(set.serviceLinkedRoles.description)}`,
		"}",
	].join("\n");
}

/** The console module the preflight imports. */
function renderConsole(set) {
	const actions = requiredActions(set);
	return `${consoleHeader(SOURCE, "the Cloud Shell setup script and the OpenTofu module")}
/** The Alibaba connector permission set the setup artifacts create. */
export const ALIBABA_CONNECTOR_PERMISSIONS_VERSION = ${set.version};

/** Written into the RAM role's description as \`<marker>=<version>\`. */
export const ALIBABA_CONNECTOR_VERSION_MARKER = ${JSON.stringify(set.versionMarker)};

/**
 * Every concrete action an unconditional Allow in the permission set grants: what the preflight
 * evaluates the role's own policies for (${actions.length} actions).
 */
${tsStringArray("ALIBABA_CONNECTOR_REQUIRED_ACTIONS", actions)}
/**
 * The ACK default service roles an account must hold before ACK creates a cluster in it, which the
 * preflight checks with ram:GetRole (the connector role may read roles; it may not create them). The
 * setup script creates these and a few optional ones; ACK's first-use authorization prompt creates them
 * too. Account set-up, not a permission of the role, so not part of the versioned set.
 */
${tsStringArray(
	"ALIBABA_ACK_REQUIRED_SERVICE_ROLES",
	set.ackAccountSetup.serviceRoles.filter((r) => r.requiredBeforeDeploy).map((r) => r.name),
)}`;
}

/** The ACK default service roles, as `name:service` words for the script's loop. */
function renderScriptAckRoles(set) {
	const a = set.ackAccountSetup;
	return [
		`ACK_SERVICE_TYPE="${a.serviceType}"`,
		`ACK_SERVICE_ROLES="${a.serviceRoles.map((r) => `${r.name}:${r.service}`).join(" ")}"`,
	].join("\n");
}

/** OpenTofu: the ACK activation type and the default service roles the account needs. */
function renderTofuAckRoles(set) {
	const a = set.ackAccountSetup;
	const width = Math.max(...a.serviceRoles.map((r) => r.name.length));
	return [
		"locals {",
		`  ack_service_type = "${a.serviceType}"`,
		"  # role name => the service it trusts. Each carries the System policy \"<name>Policy\".",
		"  ack_service_roles = {",
		...a.serviceRoles.map((r) => `    ${r.name.padEnd(width)} = "${r.service}"`),
		"  }",
		"}",
	].join("\n");
}

/** Validates the ACK account set-up block. */
function validateAck(ctx, set) {
	const a = set.ackAccountSetup;
	if (!a || !Array.isArray(a.serviceRoles) || a.serviceRoles.length === 0) {
		ctx.problems.push(`${SOURCE}: ackAccountSetup.serviceRoles is missing`);
		return;
	}
	if (!["propayasgo", "edgepayasgo"].includes(a.serviceType)) ctx.problems.push(`${SOURCE}: ackAccountSetup.serviceType must be propayasgo or edgepayasgo`);
	const seen = new Set();
	for (const r of a.serviceRoles) {
		if (!/^Aliyun[A-Za-z0-9]+Role$/.test(r.name)) ctx.problems.push(`${SOURCE}: ACK service role ${r.name} is not an Aliyun…Role name`);
		if (!/^[a-z]+\.aliyuncs\.com$/.test(r.service)) ctx.problems.push(`${SOURCE}: ACK service role ${r.name} trusts a malformed service ${r.service}`);
		if (typeof r.requiredBeforeDeploy !== "boolean") ctx.problems.push(`${SOURCE}: ACK service role ${r.name} needs requiredBeforeDeploy`);
		if (seen.has(r.name)) ctx.problems.push(`${SOURCE}: ACK service role ${r.name} is listed twice`);
		seen.add(r.name);
	}
}

/** Validates the source's shape and RAM's limits. */
function validate(ctx, set) {
	if (typeof set.versionMarker !== "string" || !/^[a-z:-]+$/.test(set.versionMarker)) {
		ctx.problems.push(`${SOURCE}: versionMarker is missing or malformed`);
	}
	const docs = [...set.policies.map((p) => [p.key, provisionDocument(p)]), ["ServiceLinkedRoles", slrDocument(set)]];
	for (const [key, doc] of docs) {
		const size = JSON.stringify(doc).length;
		if (size > RAM_POLICY_LIMIT) ctx.problems.push(`${SOURCE}: policy ${key} is ${size} characters; RAM refuses over ${RAM_POLICY_LIMIT}. Split it.`);
		for (const s of doc.Statement) {
			for (const a of [].concat(s.Action)) {
				if (!/^[a-z0-9-]+:[A-Za-z0-9*]+$/.test(a)) ctx.problems.push(`${SOURCE}: ${key}: malformed action ${a}`);
			}
		}
	}
	for (const p of set.policies) {
		if (!/^[A-Za-z]+$/.test(p.key)) ctx.problems.push(`${SOURCE}: bad policy key ${p.key}`);
		if (new Set(p.actions).size !== p.actions.length) ctx.problems.push(`${SOURCE}: ${p.key} lists an action twice`);
	}
	for (const t of [set.roleDescription, set.policyDescription, set.serviceLinkedRoles.description]) {
		if (/[$"`\\']/.test(t)) ctx.problems.push(`${SOURCE}: a description may not contain $ " ' \` or \\`);
	}
}

/** Generates every Alibaba artifact; returns the context with its outputs and problems. */
export function generateAlibaba() {
	const ctx = makeContext(SOURCE);
	const set = JSON.parse(readFileSync(SOURCE, "utf8"));
	validate(ctx, set);
	validateAck(ctx, set);
	checkVersion(ctx, set, {
		roleDescription: set.roleDescription,
		policies: set.policies.map((p) => [p.key, p.actions]),
		serviceLinkedRoles: set.serviceLinkedRoles.statements,
	});
	ctx.region(SCRIPT, "alibaba-policies", renderScriptPolicies(set));
	ctx.region(SCRIPT, "alibaba-upserts", renderScriptUpserts(set));
	ctx.region(TOFU, "alibaba-version", renderTofuVersion(set));
	ctx.region(TOFU, "alibaba-policies", renderTofuPolicies(set));
	ctx.region(TOFU, "alibaba-slr-policy", renderTofuSlr(set));
	ctx.region(SCRIPT, "alibaba-ack-roles", renderScriptAckRoles(set));
	ctx.region(TOFU, "alibaba-ack-roles", renderTofuAckRoles(set));
	ctx.outputs.set(CONSOLE_TS, renderConsole(set));
	return { name: "Alibaba", version: set.version, ctx };
}
