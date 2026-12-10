// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Keeps the OAuth provider's consent record in step with the person's live grant, at the one moment
// it matters: just before the authorize step decides whether to show the consent screen.
//
// Better Auth's provider answers an authorization request with a code, WITHOUT the consent screen,
// when the person's `oauth_consent` row for the client covers every requested scope. That row is the
// provider's; the grant (`agent_oauth_grants`: org, agent scopes, projects) is ours, written by the
// consent screen and revoked by Disconnect. Every console path writes the two together
// (lib/agents/consent.ts, lib/agents/grants.ts), but the provider never looks at the grant, so a
// consent row that says more than the live grant — a disconnect that emptied a different row, a
// grant revoked elsewhere, a row the provider wrote that no grant was ever recorded for — would be
// answered from directly.
//
// So before every authorize step this narrows each of the person's consent rows for the client to
// what its live grant still holds: the agent scopes of that grant, plus the sign-in (OpenID Connect)
// scopes the row already had. A row with no live grant is emptied. The provider's own rule then does
// the rest: a scope the grant lacks goes to the consent screen, and `prompt=none` gets
// `consent_required`. It only ever REMOVES scopes, and only the signed-in person's own rows.
//
// One authorize step is left alone: the one the consent endpoint runs itself, right after recording
// the person's answer. The grant for that answer is written by the consent action only once the
// endpoint returns (app/server/actions/agents/consent.ts), so aligning there would undo the answer
// the person just gave. That step is recognised by the request it runs inside: POST /oauth2/consent.
//
// Pinned by tests/lib/auth/oauth-consent-policy.test.ts against the real provider.

import type { BetterAuthPlugin } from "better-auth";
import { createAuthMiddleware, getSessionFromCtx } from "better-auth/api";
import { z } from "zod";
import type { AgentScope } from "@/lib/approvals/types";
import { liveGrantScopesByConsent } from "@/lib/agents/live-grant-scopes";
import { OIDC_SCOPES } from "@/lib/auth/mcp-scopes";
import { isEnumMember } from "@/lib/coerce";

/** The provider's authorize endpoint, as hooks see its path. */
const AUTHORIZE_PATH = "/oauth2/authorize";
/** The provider's consent endpoint, which runs an authorize step itself after recording an answer. */
const CONSENT_PATH = "/oauth2/consent";

/** The fields of an `oauthConsent` row this reads, as Better Auth's adapter returns it. */
const consentRow = z.object({ id: z.string(), scopes: z.array(z.string()) });

/**
 * The scopes a consent row may keep: its sign-in scopes, plus its agent scopes that the live grant
 * `granted` still holds. No live grant (`undefined`) keeps nothing.
 */
function alignedConsentScopes(consented: readonly string[], granted: readonly AgentScope[] | undefined): string[] {
	if (granted === undefined) return [];
	return consented.filter((s) => isEnumMember(s, OIDC_SCOPES) || granted.some((g) => g === s));
}

/** Whether this authorize step is the one the consent endpoint runs after recording an answer. */
function isConsentFollowUp(request: Request | undefined): boolean {
	if (!request) return false;
	try {
		return new URL(request.url).pathname.endsWith(CONSENT_PATH);
	} catch {
		return false;
	}
}

/** Narrows the person's consent rows for the requested client to their live grants (see the header). */
export const agentConsentAlignment = {
	id: "agent-consent-alignment",
	hooks: {
		before: [
			{
				matcher: (ctx: { path?: string }) => ctx.path === AUTHORIZE_PATH,
				handler: createAuthMiddleware(async (ctx) => {
					if (isConsentFollowUp(ctx.request)) return;
					const clientId: unknown = ctx.query?.client_id;
					if (typeof clientId !== "string" || clientId === "") return;
					const session = await getSessionFromCtx(ctx);
					if (!session) return;
					const rows = z.array(consentRow).parse(
						await ctx.context.adapter.findMany({
							model: "oauthConsent",
							where: [
								{ field: "clientId", value: clientId },
								{ field: "userId", value: session.user.id },
							],
						}),
					);
					if (rows.length === 0) return;
					const granted = await liveGrantScopesByConsent(rows.map((r) => r.id));
					for (const row of rows) {
						const scopes = alignedConsentScopes(row.scopes, granted.get(row.id));
						if (scopes.length === row.scopes.length) continue;
						await ctx.context.adapter.update({
							model: "oauthConsent",
							where: [{ field: "id", value: row.id }],
							update: { scopes, updatedAt: new Date() },
						});
					}
				}),
			},
		],
	},
} satisfies BetterAuthPlugin;
