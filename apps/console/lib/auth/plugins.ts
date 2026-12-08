// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import type { BetterAuthOptions } from "better-auth";
import { getEnterprise } from "@/lib/enterprise";
import { privateIssuerSignInPlugin } from "@/lib/sso/private-issuer-plugin";
import { privateIssuerOrigins } from "@/lib/sso/private-issuers";

/**
 * Extra Better Auth plugins contributed by the enterprise build (project 07 Part F,
 * seam 3) — `organization()` + SSO. Community returns `[]`. The core community
 * plugins (emailOTP, genericOAuth, nextCookies) stay in lib/auth/index.ts; this
 * only appends the enterprise ones.
 *
 * When the enterprise build mounts SSO and the operator lists OIDC issuers on a private
 * network (ALETHIA_SSO_PRIVATE_ISSUERS, self-managed only — lib/sso/private-issuers.ts),
 * the plugin that lets the OIDC callback reach those issuers is appended after them
 * (lib/sso/private-issuer-plugin.ts). Off, it is not mounted at all.
 *
 * NOTE: Better Auth needs plugins synchronously at init, so the enterprise module
 * must be registered before lib/auth/index.ts evaluates — wired in sub-phase 4.5.
 */
export function getAuthPlugins(): NonNullable<BetterAuthOptions["plugins"]> {
	const enterprise = getEnterprise()?.authPlugins ?? [];
	if (enterprise.length === 0) return enterprise;
	const origins = privateIssuerOrigins();
	return origins.size > 0 ? [...enterprise, privateIssuerSignInPlugin(origins)] : enterprise;
}
