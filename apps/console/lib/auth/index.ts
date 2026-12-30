// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { nextCookies } from "better-auth/next-js";
import { emailOTP, genericOAuth, jwt } from "better-auth/plugins";
import { cimd } from "@better-auth/cimd";
import { fetchClientMetadataResource } from "@better-auth/cimd/node";
import { mcp } from "@better-auth/mcp";
import { APIError, createAuthMiddleware } from "better-auth/api";
import type {
	BetterAuthOptions,
	BetterAuthPlugin,
	SocialProviders,
} from "better-auth";
import { getAuthConfig, getAuthRateLimit, getGitlabBaseUrl } from "@/lib/config/auth";
import { getAuthPlugins } from "@/lib/auth/plugins";
import { mcpResourceFromBaseUrl } from "@/lib/auth/mcp-resource";
import { withEncryptedOAuthTokens } from "@/lib/auth/oauth-token-crypto";
import { MCP_PROVIDER_SCOPES } from "@/lib/auth/mcp-scopes";
import { dynamicRegistrationPolicy } from "@/lib/auth/dcr-policy";
import { agentConsentAlignment } from "@/lib/auth/agent-consent-alignment";
import { githubSignInProvider } from "@/lib/auth/github-provider";
import { genericOAuthRedirectURI } from "@/lib/auth/generic-oauth-callback";
import { ensureMemberGrant } from "@/lib/authz/grants";
import { provisionPrimaryOrg } from "@/lib/auth/onboarding";
import { assertNewAccountAllowed, signupChallengePlugins } from "@/lib/auth/signup-guard";
import { chargeNewCode, emailStepGuard, markNewCode, SIGN_IN_CODE_ATTEMPTS } from "@/lib/auth/email-step-guard";
import { getServiceDb } from "@/lib/db";
import {
	account,
	invitation,
	member,
	jwks,
	oauthAccessToken,
	oauthClient,
	oauthClientAssertion,
	oauthClientResource,
	oauthConsent,
	oauthRefreshToken,
	oauthResource,
	organization,
	passkey,
	rateLimit,
	scimConnectionBinding,
	scimGroup,
	scimGroupMember,
	scimIdentityTombstone,
	scimManagedConnection,
	scimManagedConnectionEvent,
	scimManagedCredential,
	scimProjectionGrant,
	scimSubject,
	scimUser,
	session,
	ssoProvider,
	team,
	teamMember,
	user,
	verification,
} from "@/lib/db/schema";
import { profiles, type SessionSignInMethod } from "@/lib/db/schema";
import { eq } from "drizzle-orm";
import { sendSignInCodeEmail } from "@/lib/email/auth-email";
import { sendWelcomeEmail } from "@/lib/email/notify-email";
import { log } from "@/lib/observability/log";
import { bitbucketAccountSubject, getBitbucketUserInfo } from "@/lib/auth/bitbucket-user-info";
import { subscribeAccountByDefault, subscribeOnSignIn } from "@/lib/release-emails/auto-subscribe";

const cfg = getAuthConfig();

// Native social providers (registered only when credentials are present).
const socialProviders: SocialProviders = {};
if (cfg.providers.github) {
	// Identity scopes only; repository access comes from the GitHub App (#7011).
	socialProviders.github = githubSignInProvider(cfg.providers.github);
}
if (cfg.providers.google) {
	socialProviders.google = {
		clientId: cfg.providers.google.clientId,
		clientSecret: cfg.providers.google.clientSecret,
	};
}

// Self-hosted GitLab + Bitbucket via the generic OAuth plugin (registered only
// when configured). Scopes mirror the git provider link scopes.
//
// `redirectURI` keeps the callback at the address the OAuth apps are REGISTERED with,
// `/api/auth/oauth2/callback/<id>`: Better Auth 1.7 would otherwise send its core `/callback/<id>`,
// which GitLab and Bitbucket refuse (2026-12-25). Better Auth sends this one on the authorize request
// AND the token exchange; app/api/auth/oauth2/callback/[providerId]/route.ts serves it. See
// lib/auth/generic-oauth-callback.ts.
const genericOAuthConfigs = [];
if (cfg.providers.gitlab) {
	genericOAuthConfigs.push({
		providerId: "gitlab",
		clientId: cfg.providers.gitlab.clientId,
		clientSecret: cfg.providers.gitlab.clientSecret,
		redirectURI: genericOAuthRedirectURI(cfg.baseURL, "gitlab"),
		authorizationUrl: `${getGitlabBaseUrl()}/oauth/authorize`,
		tokenUrl: `${getGitlabBaseUrl()}/oauth/token`,
		userInfoUrl: `${getGitlabBaseUrl()}/api/v4/user`,
		scopes: [
			"read_api",
			"read_user",
			"read_repository",
			"read_registry",
			"openid",
			"profile",
			"email",
		],
		// GitLab returns `username` → seeds the org slug. Return type carries an
		// (unset) `name` so it isn't a "weak type" mismatch against Partial<User>;
		// `username` is persisted at runtime (the column is registered).
		mapProfileToUser: (
			profile: Record<string, unknown>,
		): { name?: string; username?: string } => ({
			username: typeof profile.username === "string" ? profile.username : undefined,
		}),
	});
}
if (cfg.providers.bitbucket) {
	genericOAuthConfigs.push({
		providerId: "bitbucket",
		clientId: cfg.providers.bitbucket.clientId,
		clientSecret: cfg.providers.bitbucket.clientSecret,
		redirectURI: genericOAuthRedirectURI(cfg.baseURL, "bitbucket"),
		authorizationUrl: "https://bitbucket.org/site/oauth2/authorize",
		tokenUrl: "https://bitbucket.org/site/oauth2/access_token",
		userInfoUrl: "https://api.bitbucket.org/2.0/user",
		// The consumer's permissions, not this list, decide what the token may do: Bitbucket
		// refuses a `scope` that names one the consumer was not granted. So `email` is NOT asked
		// for here. `/2.0/user/emails` is read with whatever the consumer grants, and a token that
		// cannot read it still links (lib/auth/bitbucket-user-info.ts).
		scopes: ["account", "repository"],
		// `/2.0/user` has no `id`, which is what the plugin keys a plain OAuth account on, so the
		// default fetch made every Bitbucket link fail with `unable_to_get_user_info`. The account
		// is keyed on Bitbucket's `uuid`, and the address comes from `/2.0/user/emails`.
		getUserInfo: (tokens: { accessToken?: string }) => getBitbucketUserInfo(tokens.accessToken),
		accountSubject: ({ profile }: { profile: unknown }) => bitbucketAccountSubject(profile),
		// Bitbucket returns `username` (legacy `nickname`) → seeds the org slug.
		mapProfileToUser: (
			profile: Record<string, unknown>,
		): { name?: string; username?: string } => {
			const handle = profile.username ?? profile.nickname;
			return { username: typeof handle === "string" ? handle : undefined };
		},
	});
}

/**
 * The machine-readable code a failed sign-in code send answers with. The sign-in form
 * (components/auth/auth-form.tsx) matches on the same literal — it is a client component
 * and cannot import this server module — to say "we couldn't send the code" instead of
 * advancing to the code step. Both tests in tests/lib/auth/sign-in-code-send-failure*.ts
 * pin the literal, one per side.
 */
const SIGN_IN_CODE_SEND_FAILED = "SIGN_IN_CODE_SEND_FAILED";

/**
 * Requests whose sign-in code email failed to send, keyed on that request's AuthContext.
 *
 * Why a side channel at all: Better Auth (1.7.x, plugins/email-otp/routes.mjs) hands our
 * sender's promise to `ctx.context.runInBackgroundOrAwait`, which AWAITS it but wraps the
 * await in a try/catch that only logs — so a send that throws still answers
 * `{ success: true }` and the form says "We sent a 6-digit code" (#6109). Nothing we throw
 * from the sender can reach the client. So the sender records the failure here and the
 * after-hook below turns it into an error response.
 *
 * The key is the per-request copy of the AuthContext that dispatchAuthEndpoint builds
 * (api/dispatch.mjs) and passes to both the handler and the after-hooks — never the shared
 * instance-wide one, so one request's failure cannot leak into another's answer. A WeakSet,
 * so a request that is never looked at again is not retained. This relies on the send being
 * AWAITED: setting `advanced.backgroundTasks.handler` would make it fire-and-forget, the
 * after-hook would run first, and this would go silently back to "code sent". The test in
 * tests/lib/auth/sign-in-code-send-failure.test.ts runs the real Better Auth pipeline and
 * fails if that happens.
 */
const failedSignInCodeSends = new WeakSet<object>();

/**
 * Turns a recorded sign-in code send failure into a 503 the client sees as an error.
 * Registered for the one route the sign-in form calls; every other route that sends an
 * OTP (password reset, email change) keeps Better Auth's own behaviour.
 */
const signInCodeSendFailure = {
	id: "sign-in-code-send-failure",
	hooks: {
		after: [
			{
				matcher: (ctx: { path?: string }) =>
					ctx.path === "/email-otp/send-verification-otp",
				handler: createAuthMiddleware(async (ctx) => {
					if (!failedSignInCodeSends.has(ctx.context)) return;
					throw new APIError("SERVICE_UNAVAILABLE", {
						code: SIGN_IN_CODE_SEND_FAILED,
						message: "Couldn't send the code. Try again.",
					});
				}),
			},
		],
	},
} satisfies BetterAuthPlugin;

const plugins: BetterAuthOptions["plugins"] = [
	emailOTP({
		otpLength: 6,
		expiresIn: 600, // 10 minutes — matches the email template copy.
		// A request while a code is still valid (and not used up) re-sends that same code and extends
		// it, rather than replacing it: a request made elsewhere for the address then cannot void the
		// code its owner is typing. Code checks are answered only for the networks that asked for one
		// (lib/auth/email-step-guard.ts), so the code's three attempts belong to them.
		resendStrategy: "reuse",
		// The guard reads the same number to tell a live code from a used-up one.
		allowedAttempts: SIGN_IN_CODE_ATTEMPTS,
		// Called only when a NEW code is minted (never on a re-send): marks the request so the sender
		// below charges it to the new-code budget. Returns undefined, so Better Auth makes the code.
		generateOTP: ({ type }, ctx) => markNewCode(type, ctx),
		async sendVerificationOTP({ email, otp, type }, ctx) {
			// A new code over budget is voided here, before it is emailed; the guard's after-hook
			// answers the request 429.
			if (type === "sign-in" && !(await chargeNewCode(email, ctx))) return;
			try {
				await sendSignInCodeEmail(email, otp);
			} catch (e) {
				// The one report of this failure. Deliberately not rethrown: Better Auth would
				// log it a second time and still answer 200 (see failedSignInCodeSends).
				log.error(`[auth] ${type} code email failed`, { type, err: e });
				// Only "sign-in" is surfaced. It is the only type the form sends, and the only
				// one Better Auth sends for an unknown address too (disableSignUp is off) — so a
				// failure looks the same whether or not the address has an account. The other
				// types skip the send for unknown addresses, so surfacing THEIR failures would
				// tell a caller which addresses are registered.
				if (type === "sign-in" && ctx) failedSignInCodeSends.add(ctx.context);
			}
		},
	}),
	signInCodeSendFailure,
	// The sign-up challenge on code issuance (REL-L10) — none when it is not configured.
	...signupChallengePlugins(),
	// Per-address limits and the sign-in-only type rule on the two code routes (lib/auth/email-step-guard.ts).
	emailStepGuard,
	// REQUIRED by mcp(): it supplies the stable signing key for ID/access tokens and
	// exposes /jwks for resource servers to verify them. Without it mcp() has nothing
	// to sign with.
	jwt(),
];

/**
 * The canonical MCP resource identifier, or null when this deployment cannot form one.
 *
 * 1.7 makes `resource` mandatory and validates it at plugin construction: it must be an absolute
 * URL with no query, fragment or credentials (http only on loopback). That validation runs while
 * `betterAuth()` is being built, so a malformed baseURL would throw at MODULE LOAD and take the
 * whole auth surface down — sign-in included — over a feature most deployments never touch.
 *
 * So it is computed defensively and MCP is registered only when it succeeds, the same way the
 * social providers above are registered only when configured. A self-host with a missing or
 * relative NEXT_PUBLIC_APP_URL loses the MCP connector and keeps its login page.
 *
 * EXPORTED because it is the audience three separate things must agree on — see
 * lib/auth/mcp-resource.ts. The route that verifies MCP access tokens
 * (app/api/mcp/route.ts) and the route that serves the resource's RFC 9728 metadata
 * (app/api/oauth-protected-resource) both read this value rather than re-deriving one.
 */
export const mcpResourceUrl: string | null = mcpResourceFromBaseUrl(cfg.baseURL);

/**
 * Better Auth endpoints the console does not serve over HTTP (see `disabledPaths` below).
 *
 * Four groups. The consent update and delete endpoints, because an agent's consent changes only
 * through the console (see the comment on `disabledPaths`). And the OAuth provider's
 * session-authenticated client-management endpoints, because MCP clients register themselves — by
 * Client ID Metadata Document (the cimd() plugin below) or by Dynamic Client Registration
 * (`/oauth2/register`, under lib/auth/dcr-policy.ts) — and the console creates, reads, edits and
 * rotates no OAuth client through these; nothing else in the repository calls them. The
 * registration endpoint and the public client lookups the consent flow can use
 * (`/oauth2/public-client`, `/oauth2/public-client-prelogin`) stay served.
 *
 * And the email-code routes other than sending and using a sign-in code. Accounts have no password,
 * the address is changed through the console, and no form calls them, so serving them would only
 * add ways to email a code that the email step's limits (lib/auth/email-step-guard.ts) do not see.
 *
 * And the organization plugin's team writes that have their own write path: a team's roster
 * (lib/authz/team-membership.ts) and deleting a team (lib/authz/team-delete.ts), which applies the
 * access rules to the grants the team carries and revokes them with it. The auth route answers these
 * with a 410 before the handler runs (app/api/auth/[...all]/route.ts); disabling them here also
 * closes them to every other caller of the handler. Server code does not call them through `auth.api`.
 */
const DISABLED_AUTH_PATHS = [
	"/oauth2/update-consent",
	"/oauth2/delete-consent",
	"/oauth2/create-client",
	"/oauth2/get-client",
	"/oauth2/get-clients",
	"/oauth2/update-client",
	"/oauth2/delete-client",
	"/oauth2/client/rotate-secret",
	"/oauth2/client/rotate-keys",
	"/email-otp/check-verification-otp",
	"/email-otp/request-password-reset",
	"/forget-password/email-otp",
	"/email-otp/reset-password",
	"/email-otp/request-email-change",
	"/email-otp/change-email",
	"/organization/add-team-member",
	"/organization/remove-team-member",
	"/organization/remove-team",
];

// OAuth 2.1 authorization server for the MCP endpoint (B7): lets remote MCP clients (Claude /
// claude.ai connectors) obtain an access token that the /api/mcp route resolves into a PDP-scoped
// actor. No new authority — the token's user drives getActiveScope() like any other caller.
//
// 1.7 moved this plugin into @better-auth/mcp, flattened the old `oidcConfig` nesting, and made
// `resource` mandatory: tokens are audience-bound to it (RFC 8707) and the RFC 9728
// protected-resource metadata is published for it. Its endpoints moved from /mcp/* to /oauth2/*.
const resource = mcpResourceUrl;
if (resource !== null) {
	// mcp() IS the OAuth provider — never also register oauthProvider() here.
	plugins.push(
		mcp({
			loginPage: "/login",
			// The consent screen (it records the consent AND the grant: org, scopes, projects). The
			// provider answers with a code WITHOUT it only when the client is marked `skip_consent` —
			// settable only through the server-only admin endpoints, never at registration, and no
			// client is marked so by the console — or when this person's recorded consent for this
			// client already covers every requested scope, claim and resource. That consent record is
			// first narrowed to the person's LIVE grant (agentConsentAlignment below), so a scope the
			// grant lacks, or a disconnected client, lands here too. A first-time client, a new scope
			// or `prompt=consent` always lands here; `prompt=none` then gets `consent_required`. No
			// trusted-client list and no consent reference are configured, so a consent is per
			// (person, client); the org comes from the grant, not the request.
			// Pinned by tests/lib/auth/oauth-consent-policy.test.ts against the real pipeline.
			consentPage: "/auth/oauth/consent",
			resource,
			// The agent scopes (read, design, plan, apply, destroy) beside the OpenID Connect ones.
			// An access token's `scope` claim is read into the caller's ceiling by
			// lib/auth/mcp-scopes.ts; a token with no agent scope, or an undeclared one, is refused.
			scopes: MCP_PROVIDER_SCOPES,
			// Dynamic Client Registration (RFC 7591), open to callers who are not signed in (#8777).
			// claude.ai's custom connectors, ChatGPT and other MCP clients register this way when
			// they do not use a Client ID Metadata Document; without it they cannot connect at all.
			// It advertises `registration_endpoint` in both authorization-server documents. What a
			// client may register — public clients only, https or loopback redirects, the two grants
			// a person-backed agent needs — is lib/auth/dcr-policy.ts, which runs before the
			// provider's own checks. Rate-limited per IP by getAuthRateLimit().
			allowDynamicClientRegistration: true,
			allowUnauthenticatedClientRegistration: true,
			// A client that omits `application_type` is treated as native when a redirect URI is
			// on loopback, so a native client's `http://127.0.0.1` callback registers while web
			// clients keep the https-only rule.
			clientRegistrationDefaultApplicationType: "infer",
		}),
		// Client ID Metadata Documents: a client identifies itself by the https URL of a document
		// it publishes, and discovery advertises `client_id_metadata_document_supported` only
		// when this plugin is loaded. The MCP spec (2025-11-25) prefers this over Dynamic Client
		// Registration, and clients that support it use it first; it is unaffected by the
		// registration policy above.
		cimd({ fetchClientMetadataResource, metadataProfile: "mcp-2026-07-28" }),
		dynamicRegistrationPolicy,
		// Before every authorize step, the person's consent record for the client is narrowed to
		// what their live grant still holds (lib/auth/agent-consent-alignment.ts).
		agentConsentAlignment,
	);
}
if (genericOAuthConfigs.length > 0) {
	plugins.push(genericOAuth({ config: genericOAuthConfigs }));
}
// Enterprise plugins (organization, SSO) via the getAuthPlugins() seam — [] in the
// community build (lib/auth/plugins.ts).
plugins.push(...getAuthPlugins());
// nextCookies MUST be last so it can set cookies on the outgoing response.
plugins.push(nextCookies());

export const auth = betterAuth({
	secret: cfg.secret,
	baseURL: cfg.baseURL,
	trustedOrigins: [cfg.baseURL],
	// The OAuth provider's own consent-management and client-management endpoints answer 404
	// (DISABLED_AUTH_PATHS above). An agent's consent record is paired with its grant
	// (lib/agents/consent.ts) and changes only through the console: the consent screen writes both, and disconnecting (lib/agents/grants.ts) revokes the grant, deletes the
	// client's tokens and empties the consent together. Changing or deleting the consent alone would
	// leave the grant and the issued tokens out of step with it. Reading consents stays available.
	// Paths are matched after the /api/auth base path is removed; in-process auth.api calls are not
	// affected, and the console makes none to these. tests/lib/auth/index.test.ts drives the real
	// plugin over HTTP to pin that each one answers 404 and the authorization flow does not.
	disabledPaths: DISABLED_AUTH_PATHS,
	// Linked accounts' OAuth tokens are encrypted at rest with the credential keyring; the wrapper
	// seals them on write and opens them on read, so Better Auth only handles plaintext
	// (lib/auth/oauth-token-crypto.ts).
	database: withEncryptedOAuthTokens(
		drizzleAdapter(getServiceDb(), {
			provider: "pg",
			// Real database transactions for the flows Better Auth runs in one (sign-up, accepting an
			// invitation, removing a member, …). `@better-auth/scim` refuses to run without them
			// (every SCIM route answers 501), because its writes must commit or roll back together.
			// Database `after` hooks are queued until the transaction commits, so the hooks below
			// still see committed rows.
			transaction: true,
			// organization/member/invitation + ssoProvider are mapped for the enterprise
			// organization + SSO plugins (getAuthPlugins); inert in community (the plugins
			// aren't loaded).
			schema: {
				user,
				session,
				account,
				verification,
				organization,
				member,
				invitation,
				team,
				teamMember,
				ssoProvider,
				// `@better-auth/passkey`, mounted by the enterprise session-policy module (EDN-E9); inert
				// in community, where no passkey plugin is loaded.
				passkey,
				// MCP OAuth authorization-server tables. 1.7's mcp() IS oauthProvider(), whose schema
				// is registered UNCONDITIONALLY — every model must appear here even for features we
				// never use, or the adapter throws "the model \"x\" was not found in the schema
				// object" the first time the plugin touches it. `jwks` belongs to jwt(), which
				// oauth-provider requires.
				oauthClient,
				oauthResource,
				oauthClientResource,
				oauthRefreshToken,
				oauthAccessToken,
				oauthConsent,
				oauthClientAssertion,
				jwks,
				// Built-in rate limiter's backing store (rateLimit: storage "database").
				rateLimit,
				// `@better-auth/scim` (EDN-E7, ee/src/scim/): every model its schema declares, the
				// three managed-catalogue ones included. Inert in community (no scim plugin).
				scimConnectionBinding,
				scimGroup,
				scimGroupMember,
				scimIdentityTombstone,
				scimManagedConnection,
				scimManagedConnectionEvent,
				scimManagedCredential,
				scimProjectionGrant,
				scimSubject,
				scimUser,
			},
		}),
	),
	// DB-backed brute-force throttle for /api/auth/* (sign-in / email-OTP). Replica-
	// consistent; Better Auth's own store, separate from lib/rate-limit.ts. See getAuthRateLimit().
	rateLimit: getAuthRateLimit(),
	// UUID ids so user.id populates every `user_id uuid` column + the RLS
	// backstop (current_setting('app.current_owner')::uuid).
	advanced: {
		database: { generateId: "uuid" },
		// Trust exactly the single-value header the deployment's edge overwrites. The hosted default is
		// cf-connecting-ip; a self-host may name its proxy's equivalent. The catch-all route refuses
		// production auth when the header is absent or malformed, before Better Auth can collapse every
		// user into its shared `no-trusted-ip` rate-limit bucket.
		ipAddress: { ipAddressHeaders: [cfg.trustedIpHeader] },
	},
	emailAndPassword: { enabled: false },
	socialProviders,
	// `username` is populated server-side from the OAuth profile (mapProfileToUser),
	// never from client input — it seeds the auto-created org slug.
	user: {
		additionalFields: {
			username: { type: "string", required: false, input: false },
			// Server-managed (input:false) — set when the user finishes /onboarding.
			onboardingCompletedAt: { type: "date", required: false, input: false },
			// Server-managed (input:false) — set the first time the account starts its
			// single Pro trial (one-per-account, see startProTrial / getProOffer).
			proTrialConsumedAt: { type: "date", required: false, input: false },
		},
	},
	// How each session signed in (editions identity spec §3.2), stamped by the session create hook
	// below. Declared so the adapter writes them: it keeps only the fields the auth schema names.
	// Server-managed (input:false), so no request body can set them.
	session: {
		additionalFields: {
			signInMethod: { type: "string", required: false, input: false },
			signInProvider: { type: "string", required: false, input: false },
			ssoProviderId: { type: "string", required: false, input: false },
		},
	},
	account: {
		accountLinking: {
			enabled: true,
			trustedProviders: ["github", "google", "gitlab", "bitbucket"],
			// The git providers are connected FOR THEIR REPOS, so the linked account's email
			// routinely differs from the console login email (e.g. a Google/email-OTP login
			// linking a GitHub account under a different address). Without this, Better Auth
			// rejects the link on an email mismatch and redirects back with an error — which is
			// exactly the "login works but Connect GitHub/GitLab/Bitbucket doesn't" symptom on
			// prod. Safe because every provider here is in `trustedProviders` (OAuth-verified).
			allowDifferentEmails: true,
		},
	},
	databaseHooks: {
		user: {
			create: {
				// Sign-up controls (REL-L10): a temporary-inbox address or a network over today's
				// ceiling is refused here, before the row exists. Throws the error the client sees.
				// Every path that creates a user passes through this hook; signing in to an existing
				// account never does (lib/auth/signup-guard/guard.ts).
				before: async (u, ctx) => {
					await assertNewAccountAllowed(u.email, ctx);
				},
				after: async (u, ctx) => {
					await upsertProfile(u);
					// Owner of the personal scope (org_id == user.id) — grant + FGA tuple.
					// Best-effort: this mirrors into OpenFGA, so an unreachable PDP used to
					// throw straight out of the hook and abort the rest of it — including the
					// org provisioning below, which is what actually gets the user into the app.
					await ensureMemberGrant(u.id, u.id, "owner").catch((e) =>
						log.error("[onboarding] personal-scope grant failed", { err: e }),
					);
					// Auto-create a real, named org (slug = username) and make it primary.
					//
					// A failure here used to be logged and forgotten, which left a user row with
					// NO membership and a NULL `onboarding_completed_at`. That pair is not a
					// cosmetic gap: /dashboard sends such a user to /onboarding and /onboarding
					// sent them back, so they were signed in and looping forever, never landing in
					// the app. The loop is now broken on the read side too (both pages), and
					// /onboarding repairs a missing org in place — but keep this loud, because a
					// repeated failure here means the PDP or the DB is unhealthy, not that one
					// signup was unlucky.
					//
					// NOT for an account an organization's identity provider creates through SCIM
					// (EDN-E7): like an Enterprise Managed User, that account exists to be a member of
					// the provisioning organization, which SCIM gives it right after; an organization of
					// its own would be a second tenant nobody asked for.
					//
					// Nor for an account SSO just-in-time provisioning creates (#8978): the SSO plugin
					// makes that person a member of the provider's organization in the same request, and
					// /dashboard opens the earliest membership, so an organization of their own would be
					// where they landed instead of the identity provider's. Should that membership not be
					// written (a provider with no organization, or JIT withdrawn for an organization that
					// requires SCIM), the person has no organization and /onboarding repairs that in place.
					if (!isScimProvisioning(ctx) && !isSsoSignUp(ctx)) {
						await provisionPrimaryOrg({
							id: u.id,
							email: u.email,
							name: u.name ?? null,
							username: readUsername(u),
						}).catch((e) => log.error("[onboarding] org provision failed", { err: e }));
					}
					// Best-effort welcome (general stream); never block signup on email.
					void sendWelcomeEmail(u.email).catch((e) =>
						log.error("[email] welcome send failed", { err: e }),
					);
					// Release emails are on by default for account holders (lib/release-emails/
					// auto-subscribe.ts): a verified address with no SES contact yet gets one. Fire and
					// forget; it never throws and never blocks the sign-up.
					void subscribeAccountByDefault({ id: u.id, email: u.email, emailVerified: u.emailVerified });
				},
			},
			update: {
				after: async (u) => {
					await upsertProfile(u);
				},
			},
		},
		session: {
			create: {
				// Every sign-in records how it signed in, for the sign-in policy gate (lib/auth/step-up.ts).
				// A path this does not recognise records nothing, and a NULL method complies with no
				// policy, so an unrecognised path can only be stepped up, never let through. A failed
				// lookup never fails the sign-in itself.
				before: async (_s, ctx) => {
					const record = await sessionSignInRecord(ctx).catch((err: unknown) => {
						log.error("[auth] could not record how a session signed in", { err });
						return null;
					});
					return record ? { data: { ...record } } : undefined;
				},
				// Every sign-in: apply the release-email default to accounts created before it existed
				// (and to an address verified after sign-up). Fire and forget, memoised per process;
				// it never throws and never blocks the sign-in.
				after: async (s) => {
					void subscribeOnSignIn(s.userId);
				},
			},
		},
	},
	plugins,
});

/**
 * Mirrors the Better Auth user into the legacy `profiles` table (id == user.id)
 * so CLI auth + display + the cli_logins.profile_id FK keep working unchanged.
 */
async function upsertProfile(u: {
	id: string;
	email: string;
	name?: string | null;
	image?: string | null;
}): Promise<void> {
	await getServiceDb()
		.insert(profiles)
		.values({
			id: u.id,
			email: u.email,
			full_name: u.name ?? null,
			avatar_url: u.image ?? null,
		})
		.onConflictDoUpdate({
			target: profiles.id,
			set: { email: u.email, full_name: u.name ?? null, avatar_url: u.image ?? null },
		});
}

/**
 * Whether a database hook runs inside a SCIM request (`@better-auth/scim`'s routes, which the
 * enterprise module mounts under `/scim/v2`): the account is being created by an identity provider.
 */
function isScimProvisioning(ctx: { path?: string } | null | undefined): boolean {
	return ctx?.path?.startsWith("/scim/v2/") === true;
}

/**
 * Whether a database hook runs inside a sign-in through an organization's identity provider (the
 * `@better-auth/sso` OIDC callbacks and SAML assertion consumer, as {@link signInPathOf} names them):
 * a user created here is created by SSO just-in-time provisioning.
 */
function isSsoSignUp(ctx: SignInEndpoint | null | undefined): boolean {
	return signInPathOf(ctx)?.method === "sso";
}

/** Reads the optional `username` additional field off the created user, if present. */
function readUsername(u: object): string | null {
	if ("username" in u && typeof u.username === "string") return u.username;
	return null;
}

/** What a new session records about how it signed in (editions identity spec §3.2). */
export interface SessionSignInRecord {
	signInMethod: SessionSignInMethod;
	/** The social provider id (`github`, `google`, `gitlab`, `bitbucket`) for `social`, else null. */
	signInProvider: string | null;
	/** The `sso_provider.id` row for `sso`, or null when it could not be named. */
	ssoProviderId: string | null;
}

/** The parts of a Better Auth endpoint context the record is read from. */
export interface SignInEndpoint {
	/** The endpoint's route pattern, as Better Auth matches hooks against it (`/callback/:id`). */
	path?: string;
	params?: unknown;
	body?: unknown;
}

/** How a sign-in endpoint signs in, read before any lookup: the method and the raw provider key. */
interface SignInPath {
	method: SessionSignInMethod;
	/** `social`: the provider id. `sso`: the provider's public `provider_id`. Else null. */
	provider: string | null;
}

/** A string member of an unknown record, or null. */
function stringMember(value: unknown, key: string): string | null {
	if (typeof value !== "object" || value === null) return null;
	const member: unknown = Reflect.get(value, key);
	return typeof member === "string" && member !== "" ? member : null;
}

/**
 * How the endpoint at `endpoint.path` signs a person in, or null when it is not a sign-in path this
 * instance serves. The paths are Better Auth 1.7's route patterns:
 *
 * - `/sign-in/email-otp`, and `/email-otp/verify-email` when it signs in after verifying: email code.
 * - `/callback/:id`: every OAuth provider, the native ones and the generic OAuth ones (GitLab,
 *   Bitbucket) alike, which 1.7 serves from the one core callback. The generic ones' registered
 *   address, `/api/auth/oauth2/callback/<id>`, is handed to this endpoint in-process
 *   (app/api/auth/oauth2/callback/[providerId]/route.ts), so it is matched here as `/callback/:id`. `/sign-in/social` creates a
 *   session only for an ID token posted to it, and names the provider in its body.
 * - `/passkey/verify-authentication`: a passkey (the `@better-auth/passkey` plugin).
 * - `/sso/callback/:providerId` (OIDC) and `/sso/saml2/sp/acs/:providerId` (SAML): single sign-on
 *   through the named provider. The shared `/sso/callback` carries its provider in the OAuth state,
 *   not the path; this instance does not configure it, so a session from it records `sso` with no
 *   provider, which complies with no organization's enforcement.
 */
export function signInPathOf(endpoint: SignInEndpoint | null | undefined): SignInPath | null {
	switch (endpoint?.path) {
		case "/sign-in/email-otp":
		case "/email-otp/verify-email":
			return { method: "email_otp", provider: null };
		case "/callback/:id":
			return { method: "social", provider: stringMember(endpoint.params, "id") };
		case "/sign-in/social":
			return { method: "social", provider: stringMember(endpoint.body, "provider") };
		case "/passkey/verify-authentication":
			return { method: "passkey", provider: null };
		case "/sso/callback/:providerId":
		case "/sso/saml2/sp/acs/:providerId":
			return { method: "sso", provider: stringMember(endpoint.params, "providerId") };
		case "/sso/callback":
			return { method: "sso", provider: null };
		default:
			return null;
	}
}

/**
 * The record a session created by `endpoint` carries, or null when the endpoint is not a sign-in
 * path (see {@link signInPathOf}). For `sso` the provider's public id is resolved to its row id,
 * which is what an organization's enforcement compares against; a provider with no row records null.
 */
export async function sessionSignInRecord(
	endpoint: SignInEndpoint | null | undefined,
): Promise<SessionSignInRecord | null> {
	const signIn = signInPathOf(endpoint);
	if (!signIn) return null;
	if (signIn.method !== "sso") {
		return {
			signInMethod: signIn.method,
			signInProvider: signIn.method === "social" ? signIn.provider : null,
			ssoProviderId: null,
		};
	}
	if (signIn.provider === null) {
		return { signInMethod: "sso", signInProvider: null, ssoProviderId: null };
	}
	const [row] = await getServiceDb()
		.select({ id: ssoProvider.id })
		.from(ssoProvider)
		.where(eq(ssoProvider.providerId, signIn.provider))
		.limit(1);
	return { signInMethod: "sso", signInProvider: null, ssoProviderId: row?.id ?? null };
}
