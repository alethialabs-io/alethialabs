// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Connector-assets drift guard. The cloud-connector setup artifacts have ONE source of
// truth — `infra/connector/` — but the same bytes are served from three places:
//   1. the public S3 bucket (infra/connector-assets uploads them straight from infra/connector),
//   2. apps/console/public/ (the self-host fallback origin + the in-app download buttons),
//   3. the CLI embed (apps/cli/internal/connector — checked separately by the Go build).
// This guard keeps (1)↔(2) honest: the committed public copies must be byte-identical to the
// canonical infra/connector sources. Run: node scripts/check-connector-assets.mjs (exit 1 on drift).

import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";

// canonical source (infra/connector) → served copy (apps/console/public)
const PAIRS = [
	[
		"infra/connector/azure/alethia-azure-setup.sh",
		"apps/console/public/alethia-azure-setup.sh",
	],
	// The CLI's embedded copy (`alethia connector azure` runs it in Cloud Shell). It drifted to a
	// DNS-only role condition and a hardcoded eastus while this file moved on, so it is a pair now too.
	[
		"infra/connector/azure/alethia-azure-setup.sh",
		"apps/cli/internal/connector/azure-setup.sh",
	],
	[
		"infra/connector/alibaba/alethia-alibaba-setup.sh",
		"apps/console/public/alethia-alibaba-setup.sh",
	],
	// The CLI's embedded copy (`alethia connector alibaba` prints it). It had drifted to broad
	// Aliyun*FullAccess system policies and the old --Fingerprints re-run bug, so it is a pair now too.
	[
		"infra/connector/alibaba/alethia-alibaba-setup.sh",
		"apps/cli/internal/connector/alibaba-setup.sh",
	],
	[
		"infra/connector/gcp/alethia-gcp-setup.sh",
		"apps/console/public/alethia-gcp-setup.sh",
	],
	// The CLI's embedded copy (`alethia connector gcp` runs it in Cloud Shell). It had drifted to
	// six APIs and no least-privilege roles at all, so it never carried the versioned permission set.
	[
		"infra/connector/gcp/alethia-gcp-setup.sh",
		"apps/cli/internal/connector/gcp-setup.sh",
	],
	[
		"infra/connector/aws/alethia-bootstrap.yaml",
		"apps/console/public/alethia-bootstrap.yaml",
	],
	[
		"infra/connector/aws/alethia-aws-setup.sh",
		"apps/console/public/alethia-aws-setup.sh",
	],
	// The CLI's embedded AWS copies (`alethia connector aws` runs the script, or deploys the template
	// with the local aws CLI). Both had drifted: the template still attached AdministratorAccess and
	// the script granted service wildcards, so neither carried the versioned permission set.
	[
		"infra/connector/aws/alethia-aws-setup.sh",
		"apps/cli/internal/connector/aws-setup.sh",
	],
	[
		"infra/connector/aws/alethia-bootstrap.yaml",
		"apps/cli/internal/connector/aws-bootstrap.yaml",
	],
	[
		"infra/connector/aws/alethia-bootstrap.tf",
		"apps/console/public/connector-terraform/aws.tf",
	],
	[
		"infra/connector/gcp/main.tf",
		"apps/console/public/connector-terraform/gcp.tf",
	],
	[
		"infra/connector/azure/main.tf",
		"apps/console/public/connector-terraform/azure.tf",
	],
	[
		"infra/connector/alibaba/main.tf",
		"apps/console/public/connector-terraform/alibaba.tf",
	],
	// The CLI's embedded module (`alethia connector alibaba --terraform` writes it out). It had drifted
	// to the System *FullAccess policies, so it never carried the versioned permission set.
	[
		"infra/connector/alibaba/main.tf",
		"apps/cli/internal/connector/alibaba-connector.tf",
	],
];

/** sha256 of a file, or null if it doesn't exist. */
function sha256(path) {
	if (!existsSync(path)) return null;
	return createHash("sha256").update(readFileSync(path)).digest("hex");
}

/**
 * The sha256 of each setup script, in `sha256sum`/`shasum -a 256 -c` format, served beside the scripts
 * as /connector-setup.sha256 (and at https://get.alethialabs.io/connector-setup.sha256), so a person
 * can verify a download before running it. Computed from the canonical sources in infra/connector/.
 */
const CHECKSUMS = "apps/console/public/connector-setup.sha256";
function connectorChecksums() {
	// Every cloud directory under infra/connector that ships a setup script — derived, not listed.
	return readdirSync("infra/connector")
		.filter((cloud) => existsSync(`infra/connector/${cloud}/alethia-${cloud}-setup.sh`))
		.sort()
		.map((cloud) => {
			const file = `alethia-${cloud}-setup.sh`;
			const hex = createHash("sha256").update(readFileSync(`infra/connector/${cloud}/${file}`)).digest("hex");
			return `${hex}  ${file}\n`;
		})
		.join("");
}

const failures = [];
{
	let served = null;
	try {
		served = readFileSync(CHECKSUMS, "utf8");
	} catch {}
	if (served !== connectorChecksums()) failures.push(`${CHECKSUMS} does not list the current setup scripts' sha256`);
}
for (const [src, copy] of PAIRS) {
	const a = sha256(src);
	const b = sha256(copy);
	if (a === null) failures.push(`missing canonical source: ${src}`);
	else if (b === null) failures.push(`missing public copy: ${copy}`);
	else if (a !== b) failures.push(`${copy} is out of sync with ${src}`);
}

/**
 * The role-definition GUIDs one Azure connector setup grants its identity the right to assign. The two
 * setups (the Cloud Shell script and the Terraform module) are different files, so byte parity cannot
 * compare them; this compares what they ALLOW. Each set is read from the one place it is declared —
 * `ASSIGNABLE_ROLES="${A}, ${B}"` with `A="<guid>"` lines in the script, the
 * `provisioner_assignable_role_ids` list in main.tf — so a GUID mentioned anywhere else (a comment, a
 * different condition) is not counted.
 */
function azureAssignableRoles() {
	const GUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
	const sh = readFileSync("infra/connector/azure/alethia-azure-setup.sh", "utf8");
	const list = sh.match(/^ASSIGNABLE_ROLES="([^"]*)"$/m);
	const vars = new Map([...sh.matchAll(/^([A-Z_]+)="([0-9a-f-]{36})"$/gm)].map((m) => [m[1], m[2]]));
	const script = list ? [...list[1].matchAll(/\$\{([A-Z_]+)\}/g)].map((m) => vars.get(m[1]) ?? `unresolved:${m[1]}`) : [];
	const tf = readFileSync("infra/connector/azure/main.tf", "utf8");
	const block = tf.match(/provisioner_assignable_role_ids\s*=\s*join\([^[]*\[([\s\S]*?)\]\)/);
	const module = block ? block[1].split("\n").map((l) => l.replace(/#.*/, "")).join("\n").match(GUID) ?? [] : [];
	return { script: new Set(script), module: new Set(module), found: { script: list !== null, module: block !== null } };
}

/**
 * The custom role's permission lists as each Azure setup declares them: the script's role JSON
 * ("Actions", "DataActions", "NotDataActions") and main.tf's `azurerm_role_definition.alethia_provisioner`
 * permissions block (comments stripped). Returns null for a list that cannot be found.
 */
function azureRolePermissions() {
	const quoted = (text) => new Set([...text.matchAll(/"(Microsoft\.[^"]+)"/g)].map((m) => m[1]));
	const sh = readFileSync("infra/connector/azure/alethia-azure-setup.sh", "utf8");
	const shList = (key) => {
		const m = sh.match(new RegExp(`"${key}":\\s*\\[([\\s\\S]*?)\\]`));
		return m ? quoted(m[1]) : null;
	};
	const tf = readFileSync("infra/connector/azure/main.tf", "utf8");
	const role = tf.match(/resource "azurerm_role_definition" "alethia_provisioner"[\s\S]*?permissions\s*\{([\s\S]*?)\n {2}\}\n/);
	const body = role ? role[1].replace(/#.*/g, "") : "";
	const tfList = (key) => {
		const m = body.match(new RegExp(`(?:^|\\s)${key}\\s*=\\s*\\[([\\s\\S]*?)\\]`));
		return m ? quoted(m[1]) : null;
	};
	return [
		["Actions", shList("Actions"), tfList("actions")],
		["DataActions", shList("DataActions"), tfList("data_actions")],
		["NotDataActions", shList("NotDataActions") ?? new Set(), tfList("not_data_actions") ?? new Set()],
	];
}

for (const [name, script, module] of azureRolePermissions()) {
	if (script === null || module === null) {
		failures.push(`could not read the Azure role's ${name} from ${script === null ? "the setup script" : "main.tf"}`);
		continue;
	}
	for (const a of module) if (!script.has(a)) failures.push(`the Azure setup script's role lacks ${name} ${a}, which main.tf has`);
	for (const a of script) if (!module.has(a)) failures.push(`the Azure setup script's role has ${name} ${a}, which main.tf lacks`);
}

const roles = azureAssignableRoles();
if (!roles.found.script) failures.push("infra/connector/azure/alethia-azure-setup.sh: no ASSIGNABLE_ROLES line to read");
if (!roles.found.module) failures.push("infra/connector/azure/main.tf: no provisioner_assignable_role_ids list to read");
if (roles.found.script && roles.found.module) {
	for (const id of roles.module) if (!roles.script.has(id)) failures.push(`the Azure setup script may not assign ${id}, which main.tf allows`);
	for (const id of roles.script) if (!roles.module.has(id)) failures.push(`the Azure setup script allows ${id}, which main.tf does not`);
}

if (failures.length > 0) {
	console.error("✗ connector-assets out of sync (source of truth: infra/connector/):");
	for (const f of failures) console.error(`  • ${f}`);
	console.error(
		"\n  The public copies must be byte-identical to infra/connector/.\n" +
			"  Run `pnpm sync:connector-assets` and commit the result.\n",
	);
	process.exit(1);
}

console.log(
	`✓ connector-assets OK — ${PAIRS.length} artifacts byte-identical across infra/connector/ and apps/console/public/`,
);
