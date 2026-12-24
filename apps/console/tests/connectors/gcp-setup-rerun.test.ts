// @vitest-environment node
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// A re-run of the GCP setup in a project that already has the pool and provider must bring the
// provider to the CURRENT issuer and audience. It used to update only the attribute condition, so a
// self-hosted console that moved to a new URL (or a re-run with --issuer) kept a provider trusting the
// old issuer, and the "run the setup again" fix the docs give did nothing. The script runs against a
// fake gcloud that answers every call with success, so every describe says "already there" and the
// update branch is the one taken.

import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { CONNECTOR_SUBJECT_PREFIX, providerAudience } from "@repo/workload-identity";

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "../../../../infra/connector/gcp/alethia-gcp-setup.sh");
const ORG = "11111111-2222-3333-4444-555555555555";
const ISSUER = "https://alethia.example.com/api/oidc";

const FAKE_GCLOUD = `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$GCLOUD_LOG"
case "$*" in
  *"projects describe"*) echo 123456789012 ;;
  *"create-cred-config"*) for a in "$@"; do case "$a" in --output-file=*) echo '{}' > "\${a#--output-file=}";; esac; done ;;
esac
exit 0
`;

let dir = "";
afterEach(() => {
	if (dir) rmSync(dir, { recursive: true, force: true });
	dir = "";
});

describe("alethia-gcp-setup.sh re-run", () => {
	it("updates an existing provider's issuer, audience, mapping and condition", () => {
		dir = mkdtempSync(join(tmpdir(), "gcp-setup-"));
		mkdirSync(join(dir, "bin"));
		writeFileSync(join(dir, "bin", "gcloud"), FAKE_GCLOUD);
		chmodSync(join(dir, "bin", "gcloud"), 0o755);
		const log = join(dir, "gcloud.log");

		const run = spawnSync("bash", [SCRIPT, "my-proj", "--org", ORG, "--issuer", ISSUER], {
			cwd: dir,
			encoding: "utf8",
			env: { ...process.env, PATH: `${join(dir, "bin")}:${process.env.PATH ?? ""}`, GCLOUD_LOG: log, NO_COLOR: "1", HOME: dir },
		});
		expect({ status: run.status, stderr: run.status === 0 ? "" : run.stderr }).toEqual({ status: 0, stderr: "" });

		const calls = readFileSync(log, "utf8").split("\n");
		const update = calls.find((c) => c.includes("providers update-oidc"));
		expect(update).toBeDefined();
		expect(update).toContain(`--issuer-uri=${ISSUER}`);
		// The audience and subject prefix are the console's one copy, so the script and the assertions the
		// console mints cannot drift apart unnoticed.
		expect(update).toContain(`--allowed-audiences=${providerAudience("gcp")}`);
		expect(update).toContain("--attribute-mapping=google.subject=assertion.sub");
		expect(update).toContain(`--attribute-condition=assertion.sub.startsWith('${CONNECTOR_SUBJECT_PREFIX}')`);
		expect(calls.some((c) => c.includes("providers create-oidc"))).toBe(false);
	});
});
