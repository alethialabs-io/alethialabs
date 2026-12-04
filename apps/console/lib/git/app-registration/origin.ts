// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The address GitHub will call this console at, and whether the App can be built on it (GIT-G8).
//
// WHICH SETTING. The routes an App is registered with — the webhook, the install callback, the
// registration callback — are the CONSOLE's routes, so the origin is the console's public URL,
// `NEXT_PUBLIC_APP_URL`, read at runtime (`next-runtime-env`, so a prebuilt self-host image uses its
// operator's value; lib/org-url.ts reads the same). `BETTER_AUTH_URL` is the fallback, as billing's
// `appUrl` falls back to it, for an instance that set only the auth server's base. The design canvas
// drew `BETTER_AUTH_URL`; the build confirmed the console's own setting is `NEXT_PUBLIC_APP_URL`
// and names that one in the fix it shows.

import { env } from "next-runtime-env";
import {
	buildGitHubAppManifest,
	type GitHubAppManifest,
	type GitHubAppManifestRefusal,
} from "@/lib/git/github-app/manifest";

/** The setting a self-hosting operator sets to fix an unusable address. */
export const CONSOLE_ORIGIN_ENV = "NEXT_PUBLIC_APP_URL";

/** A function that reads one configuration value; `next-runtime-env`'s `env` in production. */
export type ReadEnv = (key: string) => string | undefined;

/** The configured console URL, or "" when neither setting is set. */
export function configuredConsoleUrl(read: ReadEnv = env): string {
	return (read(CONSOLE_ORIGIN_ENV) || read("BETTER_AUTH_URL") || "").trim();
}

/**
 * The self-hosted App's manifest on this console's address, or why the address cannot carry one.
 * `name` is the App name the admin chose. A trailing slash on the configured URL is tolerated: an
 * operator writing `https://alethia.acme.com/` means the origin.
 */
export function selfHostedManifest(
	name: string | undefined,
	read: ReadEnv = env,
): { ok: true; manifest: GitHubAppManifest; origin: string } | { ok: false; reason: GitHubAppManifestRefusal; address: string } {
	const address = configuredConsoleUrl(read);
	const built = buildGitHubAppManifest({ consoleUrl: address, audience: "self_hosted", name });
	if (!built.ok) return { ok: false, reason: built.reason, address };
	return { ok: true, manifest: built.manifest, origin: built.manifest.url };
}
