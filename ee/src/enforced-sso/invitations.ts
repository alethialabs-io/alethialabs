// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: LicenseRef-Alethia-Commercial

// While an organization enforces single sign-on, it may invite only addresses in its verified
// domains (editions identity spec §6.1). An address elsewhere could never sign in through the
// organization's identity provider, so the invitation would admit someone only the owners' email-code
// route could reach.
//
// The rule runs in front of better-auth's `/organization/invite-member`, the one endpoint that
// creates an invitation, as a before-hook: a request that skips the console's form is refused too. The
// organization is the one the endpoint itself resolves — the body's `organizationId`, else the
// caller's active organization — so the hook judges the invitation the endpoint would write.
//
// A domain matches exactly (case-insensitive), not by suffix: `eu.acme.com` is not `acme.com`. A
// provider row's `domain` may list several domains separated by commas, as @better-auth/sso reads it.

import { APIError, createAuthMiddleware, getSessionFromCtx } from "better-auth/api";
import { sql } from "drizzle-orm";
import type { EnterpriseAuthPlugin } from "../feature";
import type { ScopeQueryRunner } from "../scope";
import { readOrgSignInPolicy } from "../sign-in-policy";

/** The plugin id, for its place in better-auth's plugin order. */
export const ENFORCED_SSO_INVITATIONS_PLUGIN_ID = "alethia-enforced-sso-invitations";

/** The endpoint the rule guards. */
export const INVITE_MEMBER_PATH = "/organization/invite-member";

/** The machine-readable code of the refusal. */
export const INVITATION_OUTSIDE_DOMAINS_CODE = "SSO_ENFORCED_DOMAIN";

/** The sentence a refused invitation answers with. */
export const INVITATION_OUTSIDE_DOMAINS_MESSAGE =
  "This organization requires single sign-on, so it can only invite addresses in its verified domains.";

/** A string field of a request body, or null. */
function bodyField(body: unknown, field: string): string | null {
  if (typeof body !== "object" || body === null) return null;
  const value: unknown = Reflect.get(body, field);
  return typeof value === "string" && value !== "" ? value : null;
}

/** The domain of an email address, lowercased, or null when it has none. */
export function emailDomain(email: string): string | null {
  const at = email.lastIndexOf("@");
  if (at < 0 || at === email.length - 1) return null;
  return email.slice(at + 1).trim().toLowerCase();
}

/** The verified domains of organization `organizationId`'s providers, lowercased. */
export async function verifiedDomains(db: ScopeQueryRunner, organizationId: string): Promise<string[]> {
  const rows = await db.execute(sql`
    select domain from sso_provider where organization_id = ${organizationId}::uuid and domain_verified
  `);
  const domains: string[] = [];
  for (const row of rows) {
    const value: unknown = typeof row === "object" && row !== null ? Reflect.get(row, "domain") : undefined;
    if (typeof value !== "string") continue;
    for (const part of value.split(",")) {
      const domain = part.trim().toLowerCase();
      if (domain) domains.push(domain);
    }
  }
  return domains;
}

/**
 * Why an invitation of `email` into organization `organizationId` must be refused, or null when it
 * may go ahead: always null while the organization does not enforce single sign-on.
 */
export async function invitationRefusal(
  db: ScopeQueryRunner,
  organizationId: string,
  email: string,
): Promise<string | null> {
  const policy = await readOrgSignInPolicy(db, organizationId);
  if (!policy.ssoEnforced) return null;
  const domain = emailDomain(email);
  if (domain === null) return INVITATION_OUTSIDE_DOMAINS_MESSAGE;
  const allowed = await verifiedDomains(db, organizationId);
  return allowed.includes(domain) ? null : INVITATION_OUTSIDE_DOMAINS_MESSAGE;
}

/** The organization the invite endpoint will write for: the body's, else the caller's active one. */
async function invitationOrganization(ctx: Parameters<typeof getSessionFromCtx>[0]): Promise<string | null> {
  const named = bodyField(ctx.body, "organizationId");
  if (named) return named;
  const session = await getSessionFromCtx(ctx);
  const active: unknown = session ? Reflect.get(session.session, "activeOrganizationId") : undefined;
  return typeof active === "string" && active !== "" ? active : null;
}

/**
 * The Better Auth plugin that refuses an invitation outside the verified domains while single
 * sign-on is enforced. A request naming no email or no organization is left to the endpoint, which
 * refuses it itself.
 *
 * @param db a tagged-SQL runner over the service connection
 */
export function enforcedSsoInvitationsPlugin(db: ScopeQueryRunner): EnterpriseAuthPlugin {
  return {
    id: ENFORCED_SSO_INVITATIONS_PLUGIN_ID,
    hooks: {
      before: [
        {
          matcher: (context: { path?: string }) => context.path === INVITE_MEMBER_PATH,
          handler: createAuthMiddleware(async (ctx) => {
            const email = bodyField(ctx.body, "email");
            if (!email) return;
            const organizationId = await invitationOrganization(ctx);
            if (!organizationId) return;
            const refusal = await invitationRefusal(db, organizationId, email);
            if (refusal) {
              throw new APIError("FORBIDDEN", { code: INVITATION_OUTSIDE_DOMAINS_CODE, message: refusal });
            }
          }),
        },
      ],
    },
  };
}
