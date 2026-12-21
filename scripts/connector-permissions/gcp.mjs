// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// GCP: infra/connector/gcp/permissions.json → the Cloud Shell script, the OpenTofu module and the
// console's preflight constants. The permission set is the APIs enabled up front, the predefined roles
// granted to the provisioner service account and the custom roles (with their exact permissions). The
// version is stamped in the provisioner service account's description, as `<versionMarker>=<version>`.
//
// The two copies had drifted before this existed: the script granted neither roles/cloudkms.admin nor
// serviceusage.services.get, which the OpenTofu module did — so a script-made connection 403'd on the
// GKE Secrets-encryption key ring that every new cluster creates.

import { readFileSync } from "node:fs";
import { checkVersion, consoleHeader, makeContext, tsStringArray } from "./lib.mjs";

const SOURCE = "infra/connector/gcp/permissions.json";
const SCRIPT = "infra/connector/gcp/alethia-gcp-setup.sh";
const TOFU = "infra/connector/gcp/main.tf";
const CONSOLE_TS = "apps/console/lib/cloud-providers/generated/gcp-connector-permissions.ts";

/** The permissions the console checks: every predefined role's probes plus every provisioner custom permission. */
function requiredPermissions(set) {
	const out = new Set();
	for (const r of set.predefinedRoles) for (const p of r.probe) out.add(p);
	for (const r of set.customRoles) if (r.grantee === "provisioner") for (const p of r.permissions) out.add(p);
	return [...out].sort();
}

/** The custom roles granted to the provisioner, in source order. */
function provisionerCustom(set) {
	return set.customRoles.filter((r) => r.grantee === "provisioner");
}

/** Shell: the version the service account description carries. */
function renderScriptVersion(set) {
	return [
		`CONNECTOR_PERMISSIONS_VERSION="${set.version}"`,
		`CONNECTOR_VERSION_MARKER="${set.versionMarker}"`,
	].join("\n");
}

/** Shell: the one `gcloud services enable` command. */
function renderScriptApis(set) {
	return ["gcloud services enable \\", ...set.apis.map((a, i) => `  ${a}${i < set.apis.length - 1 ? " \\" : ""}`)].join("\n");
}

/** Shell: one `upsert_role` per custom role (create, else update to exactly this permission set). */
function renderScriptCustomRoles(set) {
	return set.customRoles
		.map((r) => `upsert_role ${r.id} ${JSON.stringify(r.title)} \\\n  "${r.permissions.join(",")}"`)
		.join("\n");
}

/** Shell: the roles bound to the provisioner, predefined then custom. */
function renderScriptProvisionerRoles(set) {
	const roles = [
		...set.predefinedRoles.map((r) => `  ${r.role}`),
		...provisionerCustom(set).map((r) => `  "projects/\${PROJECT_ID}/roles/${r.id}"`),
	];
	return ["PROVISIONER_ROLES=(", ...roles, ")"].join("\n");
}

/** OpenTofu: the version locals. */
function renderTofuVersion(set) {
	return [
		"locals {",
		`  connector_permissions_version = "${set.version}"`,
		`  connector_version_marker      = "${set.versionMarker}"`,
		"}",
	].join("\n");
}

/** OpenTofu: the APIs, enabled up front because the provisioner cannot enable one mid-apply. */
function renderTofuApis(set) {
	return [
		'resource "google_project_service" "apis" {',
		"  for_each = toset([",
		...set.apis.map((a) => `    "${a}",`),
		"  ])",
		"",
		"  service            = each.value",
		"  disable_on_destroy = false",
		"}",
	].join("\n");
}

/** OpenTofu: the predefined-role bindings. */
function renderTofuPredefined(set) {
	const width = Math.max(...set.predefinedRoles.map((r) => r.role.length)) + 3;
	return [
		'resource "google_project_iam_member" "alethia_provisioner" {',
		"  for_each = toset([",
		...set.predefinedRoles.map((r) => `    ${`"${r.role}",`.padEnd(width)} # ${r.purpose}`),
		"  ])",
		"  project = var.project_id",
		"  role    = each.value",
		'  member  = "serviceAccount:${google_service_account.alethia.email}"',
		"}",
	].join("\n");
}

/** OpenTofu: every custom role, with the exact permissions. */
function renderTofuCustomRoles(set) {
	const out = [];
	for (const r of set.customRoles) {
		if (out.length) out.push("");
		out.push(
			`resource "google_project_iam_custom_role" "${r.key}" {`,
			`  role_id     = "${r.id}"`,
			"  project     = var.project_id",
			`  title       = ${JSON.stringify(r.title)}`,
			`  description = ${JSON.stringify(r.description)}`,
			"  permissions = [",
			...r.permissions.map((p) => `    "${p}",`),
			"  ]",
			"}",
		);
	}
	return out.join("\n");
}

/**
 * OpenTofu: the custom-role bindings. The ids are CONSTRUCTED from var.project_id, not read off the
 * resources: a newly added role's `id` is unknown at plan, which would make the whole for_each set
 * unknown and break every existing customer's upgrade plan.
 */
function renderTofuProvisionerCustom(set) {
	const roles = provisionerCustom(set);
	return [
		'resource "google_project_iam_member" "alethia_provisioner_custom" {',
		"  for_each = toset([",
		...roles.map((r) => `    "projects/\${var.project_id}/roles/${r.id}",`),
		"  ])",
		"  project = var.project_id",
		"  role    = each.value",
		'  member  = "serviceAccount:${google_service_account.alethia.email}"',
		"",
		"  depends_on = [",
		...roles.map((r) => `    google_project_iam_custom_role.${r.key},`),
		"  ]",
		"}",
	].join("\n");
}

/** The console module the preflight imports. */
function renderConsole(set) {
	const perms = requiredPermissions(set);
	return `${consoleHeader(SOURCE, "the Cloud Shell setup script and the OpenTofu module")}
/** The GCP connector permission set the setup artifacts create. */
export const GCP_CONNECTOR_PERMISSIONS_VERSION = ${set.version};

/** Written into the provisioner service account's description as \`<marker>=<version>\`. */
export const GCP_CONNECTOR_VERSION_MARKER = ${JSON.stringify(set.versionMarker)};

/**
 * The permissions the preflight asks \`projects.testIamPermissions\` about, as the connected service
 * account (${perms.length}): a probe set for each predefined role, and every permission of each custom role.
 */
${tsStringArray("GCP_CONNECTOR_REQUIRED_PERMISSIONS", perms)}`;
}

/** Validates the source's shape. */
function validate(ctx, set) {
	if (typeof set.versionMarker !== "string" || !/^[a-z:-]+$/.test(set.versionMarker)) {
		ctx.problems.push(`${SOURCE}: versionMarker is missing or malformed`);
	}
	const keys = new Set();
	for (const r of set.customRoles) {
		if (keys.has(r.key) || keys.has(r.id)) ctx.problems.push(`${SOURCE}: duplicate custom role ${r.key}/${r.id}`);
		keys.add(r.key);
		keys.add(r.id);
		if (!/^[a-z_]+$/.test(r.key) || !/^[a-zA-Z]+$/.test(r.id)) ctx.problems.push(`${SOURCE}: bad key/id on ${r.key}`);
		if (!["provisioner", "external_dns"].includes(r.grantee)) ctx.problems.push(`${SOURCE}: ${r.id}: unknown grantee ${r.grantee}`);
		if (/[$"`\\]/.test(r.title + r.description)) ctx.problems.push(`${SOURCE}: ${r.id}: title/description may not contain $ " \` or \\`);
	}
	const perm = /^[a-z0-9]+\.[a-zA-Z0-9]+\.[a-zA-Z0-9]+$/;
	for (const r of set.customRoles) for (const p of r.permissions) if (!perm.test(p)) ctx.problems.push(`${SOURCE}: ${r.id}: malformed permission ${p}`);
	for (const r of set.predefinedRoles) {
		if (!/^roles\/[a-zA-Z.]+$/.test(r.role)) ctx.problems.push(`${SOURCE}: malformed predefined role ${r.role}`);
		if (!r.probe?.length) ctx.problems.push(`${SOURCE}: ${r.role} has no probe permissions — the preflight could not tell it is missing`);
		for (const p of r.probe ?? []) if (!perm.test(p)) ctx.problems.push(`${SOURCE}: ${r.role}: malformed permission ${p}`);
		if (/[$"`\\]/.test(r.purpose)) ctx.problems.push(`${SOURCE}: ${r.role}: purpose may not contain $ " \` or \\`);
	}
	for (const a of set.apis) if (!/^[a-z]+\.googleapis\.com$/.test(a)) ctx.problems.push(`${SOURCE}: malformed API ${a}`);
}

/** Generates every GCP artifact; returns the context with its outputs and problems. */
export function generateGcp() {
	const ctx = makeContext(SOURCE);
	const set = JSON.parse(readFileSync(SOURCE, "utf8"));
	validate(ctx, set);
	checkVersion(ctx, set, { apis: set.apis, predefinedRoles: set.predefinedRoles, customRoles: set.customRoles });
	ctx.region(SCRIPT, "gcp-version", renderScriptVersion(set));
	ctx.region(SCRIPT, "gcp-apis", renderScriptApis(set));
	ctx.region(SCRIPT, "gcp-custom-roles", renderScriptCustomRoles(set));
	ctx.region(SCRIPT, "gcp-provisioner-roles", renderScriptProvisionerRoles(set));
	ctx.region(TOFU, "gcp-version", renderTofuVersion(set));
	ctx.region(TOFU, "gcp-apis", renderTofuApis(set));
	ctx.region(TOFU, "gcp-provisioner-roles", renderTofuPredefined(set));
	ctx.region(TOFU, "gcp-custom-roles", renderTofuCustomRoles(set));
	ctx.region(TOFU, "gcp-provisioner-custom", renderTofuProvisionerCustom(set));
	ctx.outputs.set(CONSOLE_TS, renderConsole(set));
	return { name: "GCP", version: set.version, ctx };
}
