// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Fix-it for check-connector-assets.mjs: copy the canonical connector setup artifacts from
// `infra/connector/` (the single source of truth) into `apps/console/public/` so the served
// copies stay byte-identical. The S3 bucket (infra/connector-assets) uploads from the same
// sources, so syncing here keeps all serving paths in lock-step.
// Run: node scripts/sync-connector-assets.mjs

import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";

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

let synced = 0;
for (const [src, copy] of PAIRS) {
	const before = (() => {
		try {
			return readFileSync(copy, "utf8");
		} catch {
			return null;
		}
	})();
	const next = readFileSync(src, "utf8");
	if (before !== next) {
		writeFileSync(copy, next);
		console.log(`  synced ${copy}`);
		synced++;
	}
}

{
	const next = connectorChecksums();
	let before = null;
	try {
		before = readFileSync(CHECKSUMS, "utf8");
	} catch {}
	if (before !== next) {
		writeFileSync(CHECKSUMS, next);
		console.log(`  wrote ${CHECKSUMS}`);
		synced++;
	}
}

console.log(
	synced === 0
		? "✓ connector-assets already in sync — nothing to do"
		: `✓ synced ${synced} connector artifact(s) from infra/connector/ → apps/console/public/`,
);
