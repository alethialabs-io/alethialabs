// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// #9241: a fleet pool on a release channel boots `ghcr.io/alethialabs-io/runner-<cloud>:<tag>`,
// and the channel resolves to the newest release's commit SHA (`latestReleaseImageTag`). That only
// pulls if the release pipeline pushes every per-cloud image under the commit SHA. This test reads
// deploy-console.yml, which is what pushes them, and fails if a per-cloud image stops being tagged
// `:${{ github.sha }}`, or if one of them is no longer published at all.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { renderCloudInit } from "@/lib/fleet/hcloud";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");
const DEPLOY = readFileSync(join(ROOT, ".github/workflows/deploy-console.yml"), "utf8");

/** The per-cloud image matrix of the job that stitches the multi-arch manifests. */
function manifestImages(): string[] {
	const m = DEPLOY.match(/image:\s*\[(runner-[^\]]+)\]/);
	return m === null ? [] : m[1].split(",").map((s) => s.trim());
}

describe("a release channel boots a tag the release pipeline pushes (#9241)", () => {
	it("publishes a manifest for every per-cloud runner image", () => {
		expect(manifestImages()).toEqual(
			expect.arrayContaining(["runner-aws", "runner-gcp", "runner-azure", "runner-alibaba", "runner-hetzner"]),
		);
	});

	it("tags each per-cloud manifest with the commit SHA, the tag a channel resolves to", () => {
		// The manifest step loops over the tags it creates for ${{ matrix.image }}.
		expect(DEPLOY).toMatch(/for tag in latest "\$\{\{ github\.sha \}\}"/);
	});

	it("builds each per-cloud image with VERSION set to the commit SHA, so its runners report it", () => {
		// The rollout compares each runner's reported version with the target; both must be the SHA.
		expect(DEPLOY).toMatch(/VERSION=\$\{\{ github\.sha \}\}/);
	});

	it("boots runner-<cloud>:<sha> when the channel resolves to a commit SHA", () => {
		// What the controller hands the launcher once a channel resolves (latestReleaseImageTag).
		const sha = "9241".padEnd(40, "c");
		const out = renderCloudInit(
			{
				token: "t",
				serverTypes: ["cax21"],
				fallbackLocations: [],
				image: "ubuntu-24.04",
				sshKeys: [],
				defaultImageTag: "latest",
				webOrigin: "https://app.test",
				slots: 1,
				sandboxContainer: false,
				sandboxEgressEnforced: false,
				sandboxEnforceManaged: false,
				egressExtraDomains: [],
				egressProxyImage: "ubuntu/squid:latest",
			},
			"hetzner",
			sha,
			"boot-tok",
		);
		expect(out).toContain(`ghcr.io/alethialabs-io/runner-hetzner:${sha}`);
	});
});
