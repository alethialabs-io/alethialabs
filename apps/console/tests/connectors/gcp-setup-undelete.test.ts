// @vitest-environment node
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// A workload identity pool or provider deleted in the last 30 days is soft-deleted: `describe` still
// finds it, in state DELETED, and `create` fails because the id stays taken until Google purges it.
// The GCP setup used to read "describe succeeded" as "it is there" and go on to update a provider in a
// deleted pool, so a person who deleted the connector and set it up again was stuck for a month. The
// setup now undeletes a DELETED pool and provider before updating them, and does nothing extra when
// they are ACTIVE. The script runs against a fake gcloud whose pool and provider report the state the
// test chooses until an undelete flips it to ACTIVE.

import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { CONNECTOR_SUBJECT_PREFIX } from "@repo/workload-identity";

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "../../../../infra/connector/gcp/alethia-gcp-setup.sh");
const ORG = "11111111-2222-3333-4444-555555555555";

// State lives in files under $STATE_DIR: `pool` and `provider` hold DELETED or ACTIVE; an undelete
// rewrites its file to ACTIVE, the way the real API would.
const FAKE_GCLOUD = `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$GCLOUD_LOG"
case "$*" in
  *"workload-identity-pools providers describe"*) cat "$STATE_DIR/provider" ;;
  *"workload-identity-pools providers undelete"*) echo ACTIVE > "$STATE_DIR/provider" ;;
  *"workload-identity-pools describe"*) cat "$STATE_DIR/pool" ;;
  *"workload-identity-pools undelete"*) echo ACTIVE > "$STATE_DIR/pool" ;;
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

/** Runs the setup against the fake gcloud with the given pool and provider states; returns gcloud's call log. */
function runSetup(pool: string, provider: string): string[] {
	dir = mkdtempSync(join(tmpdir(), "gcp-setup-"));
	mkdirSync(join(dir, "bin"));
	writeFileSync(join(dir, "bin", "gcloud"), FAKE_GCLOUD);
	chmodSync(join(dir, "bin", "gcloud"), 0o755);
	// A restored pool is treated as new, so the setup waits 10s for IAM; a no-op sleep keeps the test fast.
	writeFileSync(join(dir, "bin", "sleep"), "#!/usr/bin/env bash\nexit 0\n");
	chmodSync(join(dir, "bin", "sleep"), 0o755);
	writeFileSync(join(dir, "pool"), `${pool}\n`);
	writeFileSync(join(dir, "provider"), `${provider}\n`);
	const log = join(dir, "gcloud.log");

	const run = spawnSync("bash", [SCRIPT, "my-proj", "--org", ORG], {
		cwd: dir,
		encoding: "utf8",
		env: {
			...process.env,
			PATH: `${join(dir, "bin")}:${process.env.PATH ?? ""}`,
			GCLOUD_LOG: log,
			STATE_DIR: dir,
			NO_COLOR: "1",
			HOME: dir,
		},
	});
	expect({ status: run.status, stderr: run.status === 0 ? "" : run.stderr }).toEqual({ status: 0, stderr: "" });
	return readFileSync(log, "utf8").split("\n");
}

/** Index of the first call containing `needle`, or -1. */
function indexOf(calls: string[], needle: string): number {
	return calls.findIndex((c) => c.includes(needle));
}

describe("alethia-gcp-setup.sh with a soft-deleted pool", () => {
	it("undeletes a DELETED pool and provider, then updates the provider instead of creating either", () => {
		const calls = runSetup("DELETED", "DELETED");

		const poolUndelete = indexOf(calls, "workload-identity-pools undelete alethia-pool");
		const providerUndelete = indexOf(calls, "providers undelete alethia-oidc-provider");
		const update = indexOf(calls, "providers update-oidc");
		expect(poolUndelete).toBeGreaterThanOrEqual(0);
		expect(providerUndelete).toBeGreaterThan(poolUndelete);
		expect(update).toBeGreaterThan(providerUndelete);
		// The restored provider is brought back to the subject prefix the console's assertions carry.
		expect(calls[update]).toContain(`assertion.sub.startsWith('${CONNECTOR_SUBJECT_PREFIX}')`);
		expect(calls.some((c) => c.includes("workload-identity-pools create "))).toBe(false);
		expect(calls.some((c) => c.includes("providers create-oidc"))).toBe(false);
	});

	it("undeletes only the provider when the pool is ACTIVE", () => {
		const calls = runSetup("ACTIVE", "DELETED");

		expect(indexOf(calls, "workload-identity-pools undelete")).toBe(-1);
		expect(indexOf(calls, "providers undelete alethia-oidc-provider")).toBeGreaterThanOrEqual(0);
		expect(indexOf(calls, "providers update-oidc")).toBeGreaterThan(indexOf(calls, "providers undelete"));
	});

	it("undeletes nothing when both are ACTIVE (a plain re-run)", () => {
		const calls = runSetup("ACTIVE", "ACTIVE");

		expect(calls.some((c) => c.includes("undelete"))).toBe(false);
		expect(indexOf(calls, "providers update-oidc")).toBeGreaterThanOrEqual(0);
	});
});
