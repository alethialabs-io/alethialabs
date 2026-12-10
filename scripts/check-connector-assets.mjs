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
import { existsSync, readFileSync } from "node:fs";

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
	[
		"infra/connector/gcp/alethia-gcp-setup.sh",
		"apps/console/public/alethia-gcp-setup.sh",
	],
	[
		"infra/connector/aws/alethia-bootstrap.yaml",
		"apps/console/public/alethia-bootstrap.yaml",
	],
	[
		"infra/connector/aws/alethia-aws-setup.sh",
		"apps/console/public/alethia-aws-setup.sh",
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
];

/** sha256 of a file, or null if it doesn't exist. */
function sha256(path) {
	if (!existsSync(path)) return null;
	return createHash("sha256").update(readFileSync(path)).digest("hex");
}

const failures = [];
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
