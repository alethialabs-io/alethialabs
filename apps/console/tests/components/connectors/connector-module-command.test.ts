// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The OpenTofu/Terraform command a connect sheet shows must name THIS instance's issuer. Each module
// defaults its issuer variable to the hosted service's, so the Azure and GCP sheets — which left the
// variable out — had a self-hosted console's customer trust the hosted issuer, and the connection
// then failed to verify. The issuer variable is read from the module files themselves, so a module
// that renames it fails here rather than in a customer's account.

import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";

vi.mock("next-runtime-env", () => ({ env: () => undefined }));

import {
	CONNECTOR_MODULE_ISSUER_VAR,
	type ConnectorSetupCloud,
	connectorModuleCommand,
} from "@/components/connectors/connector-assets";

const CONSOLE = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const MODULES = join(CONSOLE, "public/connector-terraform/");
const COMPONENTS = join(CONSOLE, "components/connectors/");
const HOSTED_ISSUER = "https://alethialabs.io/api/oidc";
const SELF_HOSTED_ISSUER = "https://alethia.example.com/api/oidc";
const SUBJECT = "alethia:connector:org:11111111-2222-3333-4444-555555555555";
const CLOUDS: ConnectorSetupCloud[] = ["aws", "azure", "gcp", "alibaba"];

/** The variables of a module whose default is the hosted issuer. */
function hostedIssuerVariables(cloud: ConnectorSetupCloud): string[] {
	const tf = readFileSync(`${MODULES}${cloud}.tf`, "utf8");
	const names: string[] = [];
	for (const m of tf.matchAll(/variable\s+"([^"]+)"\s*\{([\s\S]*?)\n\}/g)) {
		if (new RegExp(`default\\s*=\\s*"${HOSTED_ISSUER}"`).test(m[2] ?? "")) names.push(m[1] ?? "");
	}
	return names;
}

describe("connectorModuleCommand", () => {
	it.each(CLOUDS)("%s: names the module's own issuer variable with this instance's issuer", (cloud) => {
		const vars = hostedIssuerVariables(cloud);
		expect(vars).toEqual([CONNECTOR_MODULE_ISSUER_VAR[cloud]]);
		const cmd = connectorModuleCommand(cloud, SUBJECT, SELF_HOSTED_ISSUER);
		expect(cmd).toContain(`-var "${vars[0]}=${SELF_HOSTED_ISSUER}"`);
		expect(cmd).toContain(`-var "alethia_connector_subject=${SUBJECT}"`);
		expect(cmd.startsWith("tofu init && tofu apply ")).toBe(true);
	});

	it("keeps the cloud-specific variables after the shared ones", () => {
		const cmd = connectorModuleCommand("gcp", SUBJECT, SELF_HOSTED_ISSUER, ['-var "project_id=p-1"']);
		expect(cmd.endsWith('-var "project_id=p-1"')).toBe(true);
	});

	it("every module the sheets offer is covered", () => {
		const modules = readdirSync(MODULES)
			.filter((f) => f.endsWith(".tf"))
			.map((f) => f.replace(/\.tf$/, ""))
			.sort();
		expect(modules).toEqual([...CLOUDS].sort());
	});

	it("no connect sheet builds a module command by hand", () => {
		for (const file of readdirSync(COMPONENTS).filter((f) => f.endsWith("-connection.tsx"))) {
			const src = readFileSync(`${COMPONENTS}${file}`, "utf8");
			const handBuilt = /(terraform|tofu) apply \$\{/.test(src) ? file : null;
			expect(handBuilt).toBeNull();
		}
	});

	it("says OpenTofu, and names Terraform once, in the note under the command", () => {
		// The engine is OpenTofu, so the command is `tofu …` and the tab, steps and help say OpenTofu.
		// Terraform applies the same HCL, which each sheet says exactly once, under its command.
		const sheets = readdirSync(COMPONENTS)
			.filter((f) => f.endsWith("-connection.tsx"))
			.map((f) => [f, readFileSync(`${COMPONENTS}${f}`, "utf8")] as const)
			.filter(([, src]) => src.includes("connectorModuleCommand("));
		expect(sheets.map(([f]) => f).sort()).toEqual([
			"aws-connection.tsx",
			"azure-connection.tsx",
			"extra-cloud-connection.tsx",
			"gcp-connection.tsx",
		]);
		for (const [file, src] of sheets) {
			const notes = src.split("<TofuOrTerraformNote />").length - 1;
			const otherTerraform = src.split("TofuOrTerraformNote").join("").match(/Terraform/g)?.length ?? 0;
			expect({ file, notes, otherTerraform }).toEqual({ file, notes: 1, otherTerraform: 0 });
		}
		expect(connectorModuleCommand("aws", SUBJECT, HOSTED_ISSUER).startsWith("tofu init && tofu apply ")).toBe(true);
	});
});
