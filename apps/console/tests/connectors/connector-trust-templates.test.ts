// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// Every keyless connector setup — the shell scripts, the OpenTofu/Terraform modules and the
// CloudFormation template, in the canonical `infra/connector/` copy, the copy the console serves and
// the copy the CLI embeds — must pin the trust it writes to the ORGANIZATION's connector subject,
// supplied when it runs, and never to a literal subject that every organization would share. The
// console renders that subject into the command it shows (`connectorSetupCommand`'s `--org`,
// `connectorSubjectVar`); these tests pin the other end of that contract.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CONNECTOR_SUBJECT_PATTERN, connectorWorkloadSubject } from "@repo/workload-identity";
import { describe, expect, it } from "vitest";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "../../../..");

/** Reads a repository file. */
function read(path: string): string {
	return readFileSync(join(REPO, path), "utf8");
}

/**
 * The subject pattern the scripts, modules and template validate against: the issuer's own
 * (`CONNECTOR_SUBJECT_PATTERN`), unanchored. A setup that accepted a different shape would write a
 * trust the console's assertions could never satisfy, or one they were never meant to.
 */
const SUBJECT_PATTERN = CONNECTOR_SUBJECT_PATTERN.source.replace(/^\^/, "").replace(/\$$/, "");

describe("the subject pattern", () => {
	it("is the issuer's pattern, and accepts what the issuer mints", () => {
		expect(CONNECTOR_SUBJECT_PATTERN.source).toBe(`^${SUBJECT_PATTERN}$`);
		expect(new RegExp(`^${SUBJECT_PATTERN}$`).test(connectorWorkloadSubject("0b9f3c3e-6a39-4f7e-9d43-1c2b8e5f7a10"))).toBe(true);
	});
});

const SCRIPTS = [
	"infra/connector/aws/alethia-aws-setup.sh",
	"infra/connector/gcp/alethia-gcp-setup.sh",
	"infra/connector/azure/alethia-azure-setup.sh",
	"infra/connector/alibaba/alethia-alibaba-setup.sh",
	"apps/cli/internal/connector/aws-setup.sh",
	"apps/cli/internal/connector/gcp-setup.sh",
	"apps/cli/internal/connector/azure-setup.sh",
	"apps/cli/internal/connector/alibaba-setup.sh",
];

const MODULES = [
	"infra/connector/aws/alethia-bootstrap.tf",
	"infra/connector/gcp/main.tf",
	"infra/connector/azure/main.tf",
	"infra/connector/alibaba/main.tf",
	"apps/cli/internal/connector/alibaba-connector.tf",
];

const TEMPLATES = ["infra/connector/aws/alethia-bootstrap.yaml", "apps/cli/internal/connector/aws-bootstrap.yaml"];

describe("connector setup scripts", () => {
	it.each(SCRIPTS)("%s takes the subject from ALETHIA_CONNECTOR_SUBJECT and refuses a malformed one", (path) => {
		const script = read(path);
		expect(script).toContain('SUBJECT="${ALETHIA_CONNECTOR_SUBJECT:-}"');
		expect(script).toContain(`SUBJECT_RE='^${SUBJECT_PATTERN}$'`);
		expect(script).toMatch(/if \[\[ ! "\$\{SUBJECT\}" =~ \$\{SUBJECT_RE\} \]\]; then[\s\S]*?exit 1/);
		// No literal subject assignment survives.
		expect(script).not.toMatch(/^SUBJECT="[^$]/m);
	});
});

describe("connector modules", () => {
	it.each(MODULES)("%s requires alethia_connector_subject (no default) and pins the trust to it", (path) => {
		const tf = read(path);
		const block = /variable "alethia_connector_subject" \{[\s\S]*?\n\}/.exec(tf)?.[0] ?? "";
		expect(block).not.toBe("");
		expect(block).not.toMatch(/\bdefault\s*=/);
		expect(block).toContain(SUBJECT_PATTERN);
		expect(tf).toContain("var.alethia_connector_subject");
	});

	it("each cloud's module pins its trust's subject field to the variable", () => {
		expect(read("infra/connector/aws/alethia-bootstrap.tf")).toMatch(
			/variable = "\$\{local\.oidc_host\}:sub"\s*\n\s*values\s*= \[var\.alethia_connector_subject\]/,
		);
		expect(read("infra/connector/gcp/main.tf")).toContain(
			"/subject/${var.alethia_connector_subject}",
		);
		expect(read("infra/connector/azure/main.tf")).toMatch(/subject\s*= var\.alethia_connector_subject/);
		expect(read("infra/connector/alibaba/main.tf")).toContain('"oidc:sub" = var.alethia_connector_subject');
	});
});

describe("CloudFormation template", () => {
	it.each(TEMPLATES)("%s requires the WorkloadSubject parameter and validates its shape", (path) => {
		const yaml = read(path);
		const param = /\n {2}WorkloadSubject:\n([\s\S]*?)\n\n/.exec(yaml)?.[1] ?? "";
		expect(param).not.toBe("");
		expect(param).not.toMatch(/Default:/);
		expect(param).toContain(`AllowedPattern: '^${SUBJECT_PATTERN}$'`);
		expect(yaml).toContain('"${IssuerHost}:sub": "${WorkloadSubject}"');
	});
});
