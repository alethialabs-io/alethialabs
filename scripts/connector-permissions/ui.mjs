// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The terminal output the four connector setup scripts share (steps, spinner, ✓/!/✗, the failure
// report) has one source, infra/connector/lib/setup-ui.sh, written verbatim into each script's
// `generated:connector-ui` region. Each script stays one self-contained file a person can curl, read
// and run — the reason it is spliced in rather than sourced.
//
// The scripts are also written by the per-cloud permission renderers, so this splices into whatever
// those produced for the same file (one output per file, never two competing ones).

import { readFileSync } from "node:fs";
import { replaceRegion } from "./lib.mjs";

const SOURCE = "infra/connector/lib/setup-ui.sh";
const SCRIPTS = [
	"infra/connector/aws/alethia-aws-setup.sh",
	"infra/connector/azure/alethia-azure-setup.sh",
	"infra/connector/gcp/alethia-gcp-setup.sh",
	"infra/connector/alibaba/alethia-alibaba-setup.sh",
];

/** The library without its own SPDX header, which the script it lands in already carries. */
function libraryBody() {
	const text = readFileSync(SOURCE, "utf8");
	return text
		.split("\n")
		.filter((line) => !line.startsWith("# SPDX-"))
		.join("\n")
		.replace(/^#\n/, "")
		.trimEnd();
}

/**
 * Splices the shared UI into every setup script, into the output a permission renderer already holds
 * for that file when there is one. `results` are the per-cloud results; returns this generator's own.
 */
export function generateUi(results) {
	const problems = [];
	const outputs = new Map();
	const body = libraryBody();
	for (const file of SCRIPTS) {
		const owner = results.find((r) => r.ctx.outputs.has(file));
		const before = owner ? owner.ctx.outputs.get(file) : readFileSync(file, "utf8");
		const after = replaceRegion(before, file, "connector-ui", body, SOURCE, problems);
		if (owner) owner.ctx.outputs.set(file, after);
		else outputs.set(file, after);
	}
	return { name: "setup UI", version: 1, ctx: { source: SOURCE, outputs, problems } };
}
