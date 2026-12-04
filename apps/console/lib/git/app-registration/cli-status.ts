// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// `alethia github app status`'s answer, from the setup status (GIT-G8, #6882; canvas "CLI and
// agents"). Read-only on purpose: GitHub's manifest flow ends with a person clicking Create GitHub
// App on github.com, so no CLI or MCP command creates the App — the CLI says where things stand and
// prints the console link where an instance admin finishes it.

import type { z } from "zod";
import type { githubAppStatusWire } from "@/lib/validations/cli-contract";
import type { GitHubAppSetupStatus } from "./wire";

/** The CLI's wire shape. */
export type GitHubAppCliStatus = z.infer<typeof githubAppStatusWire>;

/**
 * The GitHub connector's sheet on this instance for `orgSlug`, or null when the instance has no public
 * address set (the CLI then names no link rather than a wrong one).
 */
export function githubConnectorUrl(origin: string, orgSlug: string | null): string | null {
	const base = origin.trim().replace(/\/+$/, "");
	if (!/^https?:\/\/[^/]+$/.test(base)) return null;
	return orgSlug ? `${base}/${encodeURIComponent(orgSlug)}/~/connectors?connect=github` : `${base}/dashboard`;
}

/** Maps the setup status onto the CLI's shape. Pure. */
export function toCliStatus(status: GitHubAppSetupStatus, manageUrl: string | null): GitHubAppCliStatus {
	const registration = status.registration;
	const webhook = registration?.webhook ?? null;
	return {
		deployment: status.deployment,
		registered: registration !== null,
		name: registration?.name ?? null,
		owner: registration?.ownerLogin ?? null,
		app_id: registration?.appId ?? null,
		webhook: webhook
			? {
					state: webhook.state,
					checked_at: webhook.state === "verified" || webhook.state === "failed" ? webhook.checkedAt : null,
				}
			: null,
		manage_url: manageUrl,
	};
}
