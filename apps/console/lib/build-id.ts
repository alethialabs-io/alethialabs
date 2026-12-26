// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { env } from "next-runtime-env";

/**
 * The build this code is running as, or null when it is not known: the sandbox's
 * NEXT_PUBLIC_ALETHIA_BUILD_ID, else the image's NEXT_PUBLIC_APP_VERSION (the deploy commit), the same
 * read `/api/health` reports as `build`.
 *
 * Read on the SERVER it is the running server's build. Read in the BROWSER it is the build that
 * rendered this page: `env()` reads `window.__ENV`, written into the page by the server that served
 * it, so a page opened before a deploy keeps answering the old build. The realtime handshake carries
 * the server's; comparing the two is how a tab learns Alethia was updated (feedback system, #10094),
 * without polling.
 */
export function currentBuildId(): string | null {
	return process.env.NEXT_PUBLIC_ALETHIA_BUILD_ID || env("NEXT_PUBLIC_APP_VERSION") || null;
}

/**
 * True when the server is known to run a different build from this page. An unknown build on either
 * side is never a skew: a console with no build id configured must not tell everyone to reload.
 */
export function isBuildSkew(pageBuild: string | null, serverBuild: string | null | undefined): boolean {
	return pageBuild !== null && typeof serverBuild === "string" && serverBuild !== "" && serverBuild !== pageBuild;
}
