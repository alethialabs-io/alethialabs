// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// `alethia github app status`'s answer (lib/git/app-registration/cli-status.ts): the setup status in
// the CLI contract's shape, with no secret and the console link an instance admin finishes at.

import { describe, expect, it } from "vitest";
import { githubConnectorUrl, toCliStatus } from "@/lib/git/app-registration/cli-status";
import type { GitHubAppSetupStatus } from "@/lib/git/app-registration/wire";
import { githubAppStatusWire } from "@/lib/validations/cli-contract";

const NONE: GitHubAppSetupStatus = {
	deployment: "self_hosted",
	viewerIsAdmin: false,
	instanceAdmins: ["dana@acme.com"],
	address: null,
	registration: null,
	pending: null,
};

describe("toCliStatus", () => {
	it("says there is no App, and where to create it", () => {
		const out = toCliStatus(NONE, "https://alethia.acme.com/acme/~/connectors?connect=github");
		expect(githubAppStatusWire.parse(out)).toEqual({
			deployment: "self_hosted",
			registered: false,
			name: null,
			owner: null,
			app_id: null,
			webhook: null,
			manage_url: "https://alethia.acme.com/acme/~/connectors?connect=github",
		});
	});

	it("carries the App and, for an admin, the webhook with when it was checked", () => {
		const out = toCliStatus(
			{
				...NONE,
				viewerIsAdmin: true,
				registration: {
					name: "Alethia acme",
					slug: "alethia-acme",
					appId: "1043218",
					ownerLogin: "acme",
					ownerType: "organization",
					createdAt: "2026-12-04T11:00:00Z",
					createdBy: { id: "u", label: "@dana" },
					settingsUrl: "https://github.com/organizations/acme/settings/apps/alethia-acme",
					webhook: { state: "verified", checkedAt: "2026-12-04T11:04:00Z" },
				},
			},
			null,
		);
		expect(out).toMatchObject({ registered: true, name: "Alethia acme", owner: "acme", app_id: "1043218" });
		expect(out.webhook).toEqual({ state: "verified", checked_at: "2026-12-04T11:04:00Z" });
	});
});

describe("githubConnectorUrl", () => {
	it("is the GitHub connector on the org, or nothing without a usable origin", () => {
		expect(githubConnectorUrl("https://alethia.acme.com/", "acme")).toBe("https://alethia.acme.com/acme/~/connectors?connect=github");
		expect(githubConnectorUrl("https://alethia.acme.com", null)).toBe("https://alethia.acme.com/dashboard");
		expect(githubConnectorUrl("", "acme")).toBeNull();
		expect(githubConnectorUrl("https://acme.com/alethia", "acme")).toBeNull();
	});
});
