#!/usr/bin/env node
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Each keyless connector's permission set has ONE source of truth, infra/connector/<cloud>/permissions.json,
// written by this script into every artifact that creates the connector principal and into the console's
// preflight (apps/console/lib/cloud-providers/generated/<cloud>-connector-permissions.ts). The per-cloud
// renderers live in scripts/connector-permissions/<cloud>.mjs.
//
// Measured reason (2026-12-21, prod): an AWS role made by an older script lacked iam:TagPolicy; the
// console said "Connection verified", the plan passed, and the deploy hung 40 minutes on AccessDenied.
// The CloudFormation template had drifted further still, and the GCP script lacked two grants its
// OpenTofu twin had (roles/cloudkms.admin, serviceusage.services.get).
//
// Versioning: `version` is stamped on the connector principal. `digests` records the sha256 of the set
// each version shipped, so changing a permission without bumping `version` is refused here.
//
// Run: node scripts/gen-connector-permissions.mjs           (rewrite the regions, record the digest)
//      node scripts/gen-connector-permissions.mjs --check   (exit 1 on any drift; CI)
// After writing, run `pnpm sync:connector-assets` so the served copies follow.

import { readFileSync, writeFileSync } from "node:fs";
import { generateAlibaba } from "./connector-permissions/alibaba.mjs";
import { generateAws } from "./connector-permissions/aws.mjs";
import { generateAzure } from "./connector-permissions/azure.mjs";
import { generateGcp } from "./connector-permissions/gcp.mjs";
import { generateUi } from "./connector-permissions/ui.mjs";

const check = process.argv.includes("--check");
const results = [generateAws(), generateGcp(), generateAzure(), generateAlibaba()];
// The setup scripts' shared terminal output (infra/connector/lib/setup-ui.sh), spliced into the same
// outputs the permission renderers produced for those files.
results.push(generateUi(results));

const problems = results.flatMap((r) => r.ctx.problems);
if (problems.length) {
	console.error(`✗ connector permissions:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
	process.exit(1);
}

const stale = [];
for (const r of results) {
	for (const [file, next] of r.ctx.outputs) {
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
}
if (check && stale.length) {
	console.error(
		`✗ connector permission sets out of date (sources of truth: infra/connector/<cloud>/permissions.json):\n${stale.map((f) => `  - ${f}`).join("\n")}\n  Run \`pnpm gen:connector-permissions\`, then \`pnpm sync:connector-assets\`, and commit the result.`,
	);
	process.exit(1);
}
const summary = results.map((r) => `${r.name} v${r.version}`).join(", ");
console.log(
	check
		? `✓ connector permission sets (${summary}) match every setup artifact and the console`
		: `✓ connector permission sets (${summary}) written`,
);
