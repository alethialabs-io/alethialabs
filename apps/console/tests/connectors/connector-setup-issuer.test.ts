// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// Every connector setup script trusts the OIDC issuer it is given (`--issuer`, ALETHIA_ISSUER_URL or
// the positional form) and posts the one-time `--pair` code to it. A plain-http issuer would hand both
// to anyone on the path, so `ui_issuer_check` (infra/connector/lib/setup-ui.sh, spliced into each
// script) refuses anything that is not https:// BEFORE the first cloud CLI call or request. These tests
// RUN each script with stub cloud CLIs and curl that record their calls, and pin both halves: a bad
// issuer stops with no call made, and the hosted https issuer gets past the guard to the cloud CLI.

import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import type { ConnectorSetupCloud } from "@/components/connectors/connector-assets";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "../../../..");
const ORG = "0b9f3c3e-6a39-4f7e-9d43-1c2b8e5f7a10";
const PAIR = `alethia_pair_${"a".repeat(32)}`;

// One setup script per cloud the console offers a keyless setup for: `satisfies` makes a cloud
// added to ConnectorSetupCloud a type error here until its script is listed.
const SETUP_SCRIPTS = {
	aws: "infra/connector/aws/alethia-aws-setup.sh",
	azure: "infra/connector/azure/alethia-azure-setup.sh",
	gcp: "infra/connector/gcp/alethia-gcp-setup.sh",
	alibaba: "infra/connector/alibaba/alethia-alibaba-setup.sh",
} satisfies Record<ConnectorSetupCloud, string>;
const SCRIPTS = Object.values(SETUP_SCRIPTS);

const STUBS = mkdtempSync(join(tmpdir(), "alethia-issuer-"));
for (const bin of ["aws", "az", "gcloud", "aliyun", "curl", "openssl"]) {
	const path = join(STUBS, bin);
	writeFileSync(path, `#!/bin/sh\necho "${bin} $*" >> "$STUB_LOG"\nexit 1\n`);
	chmodSync(path, 0o755);
}

afterAll(() => {
	rmSync(STUBS, { recursive: true, force: true });
});

/** Runs one setup script against the stub CLIs; returns its exit code, stderr and the calls it made. */
function runSetup(script: string, args: string[], env: Record<string, string> = {}) {
	const log = join(STUBS, `calls-${Math.random().toString(36).slice(2)}.log`);
	const result = spawnSync("bash", [join(REPO, script), "--org", ORG, "--pair", PAIR, ...args, "target-123"], {
		// A minimal env on purpose (no inherited PATH, so only the stubs answer). NODE_ENV is there
		// because the console's ProcessEnv declares it required.
		env: { NODE_ENV: "test", PATH: `${STUBS}:/usr/bin:/bin`, STUB_LOG: log, ...env },
		encoding: "utf8",
		input: "",
		timeout: 30_000,
	});
	const calls = existsSync(log) ? readFileSync(log, "utf8") : "";
	return { status: result.status, stderr: result.stderr, calls };
}

const BAD_ISSUERS = [
	"http://alethialabs.io/api/oidc",
	"HTTP://alethialabs.io/api/oidc",
	"ftp://alethialabs.io/api/oidc",
	"alethialabs.io/api/oidc",
	"https://",
	"https://user@alethialabs.io/api/oidc",
	"https://alethialabs.io/api/oidc?x=1",
	"https://alethialabs.io/api/oidc#x",
	"https://alethialabs.io /api/oidc",
];

describe("connector setup scripts refuse a non-https issuer", () => {
	it.each(SCRIPTS.flatMap((s) => BAD_ISSUERS.map((i) => [s, i])))(
		"%s refuses --issuer %s before any cloud call or request",
		(script, issuer) => {
			const run = runSetup(script, ["--issuer", issuer]);
			expect(run.status).toBe(1);
			expect(run.stderr).toContain("The issuer must be an https:// URL");
			expect(run.calls).toBe("");
		},
	);

	it.each(SCRIPTS)("%s refuses a plain-http ALETHIA_ISSUER_URL too", (script) => {
		const run = runSetup(script, [], { ALETHIA_ISSUER_URL: "http://alethialabs.io/api/oidc" });
		expect(run.status).toBe(1);
		expect(run.stderr).toContain("The issuer must be an https:// URL");
		expect(run.calls).toBe("");
	});

	it.each(SCRIPTS)("%s lets the hosted https issuer through to the cloud CLI", (script) => {
		const run = runSetup(script, ["--issuer", "https://alethialabs.io/api/oidc"]);
		expect(run.stderr).not.toContain("The issuer must be an https:// URL");
		expect(run.calls).not.toBe("");
	});
});
