// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { env } from "next-runtime-env";

/**
 * The origin that serves the email lockup (`/brand/email/alethia-lockup.png`): the console's own
 * URL, resolved the way its auth config resolves it, so a self-hosted console's mail points at
 * itself. Falls back to alethialabs.io, where Alethia's console and site serve it.
 */
export function emailAssetOrigin(): string {
	const base = env("BETTER_AUTH_URL") || env("NEXT_PUBLIC_APP_URL") || "https://alethialabs.io";
	return base.replace(/\/+$/, "");
}
