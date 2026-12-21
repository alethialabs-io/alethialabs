// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Azure: infra/connector/azure/permissions.json → the Cloud Shell script, the OpenTofu module and the
// console's preflight constants. The permission set is the "Alethia Provisioner" custom role (actions,
// data actions and their subtractions) plus the built-in roles the ABAC condition on its assignment lets
// the provisioner assign. The version is stamped in the custom role's description, as
// `<description> (<versionMarker>=<version>)`.
//
// scripts/check-connector-assets.mjs reads both artifacts' role lists and assignable GUIDs back out and
// compares them; the generated shapes below keep those readers working (`VAR="<guid>"` lines and one
// `ASSIGNABLE_ROLES=` line in the script, `provisioner_assignable_role_ids = join(", ", [...])` in the module).

import { readFileSync } from "node:fs";
import { checkVersion, consoleHeader, makeContext, tsStringArray, wrapComment } from "./lib.mjs";

const SOURCE = "infra/connector/azure/permissions.json";
const SCRIPT = "infra/connector/azure/alethia-azure-setup.sh";
const TOFU = "infra/connector/azure/main.tf";
const CONSOLE_TS = "apps/console/lib/cloud-providers/generated/azure-connector-permissions.ts";

/** Every action of the custom role, flattened in source order. */
function allActions(set) {
	return set.actions.flatMap((g) => g.actions);
}

/** The role description with the version stamped in, exactly as both artifacts write it. */
function stampedDescription(set) {
	return `${set.description} (${set.versionMarker}=${set.version})`;
}

/** Shell: the role definition JSON (unquoted heredoc — ${ROLE_NAME} and ${SUBSCRIPTION_ID} expand). */
function renderScriptRole(set) {
	const q = (xs) => xs.map((x) => JSON.stringify(x)).join(",");
	return [
		'cat > "${ROLE_JSON}" <<JSON',
		"{",
		'  "Name": "${ROLE_NAME}",',
		`  "Description": ${JSON.stringify(stampedDescription(set))},`,
		'  "Actions": [',
		set.actions.map((g) => `    ${q(g.actions)}`).join(",\n"),
		"  ],",
		`  "DataActions": [${q(set.dataActions)}],`,
		`  "NotActions": [${q(set.notActions)}],`,
		`  "NotDataActions": [${q(set.notDataActions)}],`,
		'  "AssignableScopes": ["/subscriptions/${SUBSCRIPTION_ID}"]',
		"}",
		"JSON",
	].join("\n");
}

/** Shell: the built-in roles the ABAC condition lets the provisioner assign. */
function renderScriptAssignable(set) {
	return [
		...set.assignableRoles.flatMap((r) => [`# ${r.name}`, `${r.var}="${r.id}"`]),
		`ASSIGNABLE_ROLES="${set.assignableRoles.map((r) => `\${${r.var}}`).join(", ")}"`,
	].join("\n");
}

/** OpenTofu: the custom role, with every list and its reason. */
function renderTofuRole(set) {
	const list = (name, xs, indent) =>
		xs.length === 0
			? [`${indent}${name} = []`]
			: [`${indent}${name} = [`, ...xs.map((x) => `${indent}  "${x}",`), `${indent}]`];
	const out = [
		'resource "azurerm_role_definition" "alethia_provisioner" {',
		`  name        = "${set.roleName}"`,
		"  scope       = data.azurerm_subscription.current.id",
		"  description = local.connector_role_description",
		"",
		"  permissions {",
		"    actions = [",
	];
	for (const g of set.actions) {
		if (g.note) out.push(...wrapComment(g.note, "      # "));
		out.push(...g.actions.map((a) => `      "${a}",`));
	}
	out.push(
		"    ]",
		...wrapComment(set.dataActionsNote ?? "", "    # "),
		...list("data_actions", set.dataActions, "    "),
		...list("not_actions", set.notActions, "    "),
		...wrapComment(set.notDataActionsNote ?? "", "    # "),
		...list("not_data_actions", set.notDataActions, "    "),
		"  }",
		"",
		"  assignable_scopes = [data.azurerm_subscription.current.id]",
		"}",
	);
	return out.join("\n");
}

/** OpenTofu: the version locals and the assignable role ids the ABAC condition reads. */
function renderTofuLocals(set) {
	return [
		"locals {",
		`  connector_permissions_version = "${set.version}"`,
		`  connector_role_description    = ${JSON.stringify(stampedDescription(set))}`,
		'  provisioner_assignable_role_ids = join(", ", [',
		...set.assignableRoles.map((r) => `    "${r.id}", # ${r.name}`),
		"  ])",
		"}",
	].join("\n");
}

/** The console module the preflight imports. */
function renderConsole(set) {
	return `${consoleHeader(SOURCE, "the Cloud Shell setup script and the OpenTofu module")}
/** The Azure connector permission set the setup artifacts create. */
export const AZURE_CONNECTOR_PERMISSIONS_VERSION = ${set.version};

/** Written into the custom role's description as \`<marker>=<version>\`. */
export const AZURE_CONNECTOR_VERSION_MARKER = ${JSON.stringify(set.versionMarker)};

/** The custom role's name, as both setups create it. */
export const AZURE_CONNECTOR_ROLE_NAME = ${JSON.stringify(set.roleName)};

/** The control-plane actions (patterns) the provisioner must hold. */
${tsStringArray("AZURE_CONNECTOR_REQUIRED_ACTIONS", allActions(set))}
/** The data-plane actions (patterns) the provisioner must hold. */
${tsStringArray("AZURE_CONNECTOR_REQUIRED_DATA_ACTIONS", set.dataActions)}
/** The built-in roles the assignment's ABAC condition must let the provisioner assign. */
export const AZURE_CONNECTOR_ASSIGNABLE_ROLES: readonly { id: string; name: string }[] = [
${set.assignableRoles.map((r) => `\t{ id: ${JSON.stringify(r.id)}, name: ${JSON.stringify(r.name)} },`).join("\n")}
];
`;
}

/** Validates the source's shape. */
function validate(ctx, set) {
	if (typeof set.versionMarker !== "string" || !/^[a-z:-]+$/.test(set.versionMarker)) {
		ctx.problems.push(`${SOURCE}: versionMarker is missing or malformed`);
	}
	const action = /^(\*|Microsoft\.[A-Za-z]+)(\/[A-Za-z*]+)+$/;
	for (const a of [...allActions(set), ...set.dataActions, ...set.notActions, ...set.notDataActions]) {
		if (!action.test(a)) ctx.problems.push(`${SOURCE}: malformed action ${a}`);
	}
	const seen = new Set();
	for (const r of set.assignableRoles) {
		if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(r.id)) ctx.problems.push(`${SOURCE}: malformed role id ${r.id}`);
		if (!/^[A-Z_]+$/.test(r.var) || seen.has(r.var)) ctx.problems.push(`${SOURCE}: bad or duplicate var ${r.var}`);
		seen.add(r.var);
		if (/[$"`\\#]/.test(r.name)) ctx.problems.push(`${SOURCE}: ${r.id}: name may not contain $ " \` \\ or #`);
	}
	if (/[$"`\\]/.test(set.description + set.roleName)) ctx.problems.push(`${SOURCE}: description/roleName may not contain $ " \` or \\`);
}

/** Generates every Azure artifact; returns the context with its outputs and problems. */
export function generateAzure() {
	const ctx = makeContext(SOURCE);
	const set = JSON.parse(readFileSync(SOURCE, "utf8"));
	validate(ctx, set);
	checkVersion(ctx, set, {
		roleName: set.roleName,
		actions: allActions(set),
		dataActions: set.dataActions,
		notActions: set.notActions,
		notDataActions: set.notDataActions,
		assignable: set.assignableRoles.map((r) => r.id),
	});
	ctx.region(SCRIPT, "azure-role", renderScriptRole(set));
	ctx.region(SCRIPT, "azure-assignable-roles", renderScriptAssignable(set));
	ctx.region(TOFU, "azure-role", renderTofuRole(set));
	ctx.region(TOFU, "azure-locals", renderTofuLocals(set));
	ctx.outputs.set(CONSOLE_TS, renderConsole(set));
	return { name: "Azure", version: set.version, ctx };
}
