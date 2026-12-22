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
		// The scope-dependent parts are shell variables the script sets from the scope it was run with
		// (renderScriptScope): the subscription mode expands to exactly what it wrote before.
		'  "NotActions": [${ROLE_NOT_ACTIONS}],',
		`  "NotDataActions": [${q(set.notDataActions)}],`,
		'  "AssignableScopes": ["${ROLE_SCOPE}"]',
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
		// Name and scope come from the scope the module is applied with (locals beside the role); the
		// subscription mode resolves to the subscription and the plain role name, as before.
		"  name        = local.provisioner_role_name",
		"  scope       = local.provisioner_role_scope",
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
		"    # The resource-group scope subtracts what would reach the customer's group itself or the",
		"    # subscription (local.resource_group_scope_not_actions); the subscription mode adds nothing.",
		`    not_actions = concat([${set.notActions.map((a) => `"${a}"`).join(", ")}], local.resource_group_scoped ? local.resource_group_scope_not_actions : [])`,
		...wrapComment(set.notDataActionsNote ?? "", "    # "),
		...list("not_data_actions", set.notDataActions, "    "),
		"  }",
		"",
		"  assignable_scopes = [local.provisioner_role_scope]",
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
		`  provisioner_base_role_name = ${JSON.stringify(set.roleName)}`,
		"  resource_group_scope_not_actions = [",
		...rg(set).notActions.map((a) => `    "${a}",`),
		"  ]",
		"  required_resource_providers = [",
		...rg(set).resourceProviders.map((n) => `    "${n}",`),
		"  ]",
		`  catalog_reader_base_name   = ${JSON.stringify(rg(set).catalogReaderName)}`,
		`  catalog_reader_description = ${JSON.stringify(rg(set).catalogReaderDescription)}`,
		"  catalog_reader_actions = [",
		// Padded the way `tofu fmt` aligns trailing comments, so the generated block is fmt-clean.
		...rg(set).catalogReads.map((c) => {
			const width = Math.max(...rg(set).catalogReads.map((x) => x.action.length));
			return `    ${`"${c.action}",`.padEnd(width + 3)} # ${c.reason}`;
		}),
		"  ]",
		"}",
	].join("\n");
}

/** The resource-group-scope section of the source. */
function rg(set) {
	return set.resourceGroupScope;
}

/**
 * Shell: the resource-group-scope lists. The role heredoc reads ROLE_NOT_ACTIONS and ROLE_SCOPE, which
 * the script sets from these once it knows the scope; the catalog reader and the provider check read
 * the other two.
 */
function renderScriptScope(set) {
	const q = (xs) => xs.map((x) => JSON.stringify(x)).join(",");
	return [
		`SUBSCRIPTION_NOT_ACTIONS='${q(set.notActions)}'`,
		`RESOURCE_GROUP_NOT_ACTIONS='${q([...set.notActions, ...rg(set).notActions])}'`,
		`REQUIRED_RESOURCE_PROVIDERS=(${rg(set).resourceProviders.join(" ")})`,
		`CATALOG_READER_BASE_NAME="${rg(set).catalogReaderName}"`,
		`CATALOG_READER_DESCRIPTION="${rg(set).catalogReaderDescription}"`,
		...rg(set).catalogReads.map((c) => `# ${c.action}: ${c.reason}`),
		`CATALOG_READER_ACTIONS='${q(rg(set).catalogReads.map((c) => c.action))}'`,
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
/**
 * Subtracted from the role when it is assigned on one resource group (the resource-group scope): they
 * would reach the customer's group itself or the subscription, and the templates do not use them there.
 */
${tsStringArray("AZURE_CONNECTOR_RESOURCE_GROUP_NOT_ACTIONS", rg(set).notActions)}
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
	const scope = set.resourceGroupScope;
	if (!scope || !Array.isArray(scope.notActions) || !Array.isArray(scope.resourceProviders) || !Array.isArray(scope.catalogReads)) {
		ctx.problems.push(`${SOURCE}: resourceGroupScope must carry notActions, resourceProviders and catalogReads`);
		return;
	}
	const granted = new Set(allActions(set));
	for (const a of scope.notActions) {
		if (!action.test(a)) ctx.problems.push(`${SOURCE}: malformed resource-group notAction ${a}`);
		// Subtracting an action the role never grants is a no-op that reads as a control.
		if (!granted.has(a)) ctx.problems.push(`${SOURCE}: resourceGroupScope.notActions subtracts ${a}, which the role does not grant`);
	}
	for (const n of scope.resourceProviders) {
		if (!/^Microsoft\.[A-Za-z]+$/.test(n)) ctx.problems.push(`${SOURCE}: malformed resource provider ${n}`);
	}
	for (const c of scope.catalogReads) {
		if (!action.test(c.action) || !c.action.endsWith("/read")) ctx.problems.push(`${SOURCE}: catalog read ${c.action} must be a read action`);
		if (/['$"`\\]/.test(c.reason)) ctx.problems.push(`${SOURCE}: ${c.action}: reason may not contain ' $ " \` or \\`);
	}
	if (/[$"`\\]/.test(scope.catalogReaderName + scope.catalogReaderDescription)) {
		ctx.problems.push(`${SOURCE}: catalogReaderName/Description may not contain $ " \` or \\`);
	}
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
	if (ctx.problems.length > 0) return { name: "Azure", version: set.version, ctx };
	ctx.region(SCRIPT, "azure-scope", renderScriptScope(set));
	ctx.region(SCRIPT, "azure-role", renderScriptRole(set));
	ctx.region(SCRIPT, "azure-assignable-roles", renderScriptAssignable(set));
	ctx.region(TOFU, "azure-role", renderTofuRole(set));
	ctx.region(TOFU, "azure-locals", renderTofuLocals(set));
	ctx.outputs.set(CONSOLE_TS, renderConsole(set));
	return { name: "Azure", version: set.version, ctx };
}
