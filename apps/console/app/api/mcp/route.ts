// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { requireMcpAuth } from "@better-auth/mcp";
// The SDK directly, not mcp-handler. mcp-handler v2 is a thin wrapper that hardcodes
// `legacy: "stateless"` and exposes no way to override it, so routing through it would
// make the per-request choice below (stateless for 2025, reject for 2024) unreachable.
// better-auth's own MCP docs and demo call the SDK the same way.
import { createMcpHandler, DEFAULT_MAX_REQUEST_BODY_SIZE, readRequestBody } from "@modelcontextprotocol/server";
import { type McpActorRefusal, resolveMcpActor } from "@/lib/ai/mcp/actor";
import { recordUnlistedToolCalls } from "@/lib/ai/mcp/call-log";
import { governsIdentity } from "@/lib/ai/mcp/domains/core/identity-governance";
import { buildMcpServer } from "@/lib/ai/mcp/server";
import { parseSurfaceQuery } from "@/lib/ai/mcp/surface";
import { AGENT_SCOPES } from "@/lib/approvals/types";
import { auth, mcpResourceUrl } from "@/lib/auth";
import { SIGN_IN_POLICY_REFUSAL_CODE } from "@/lib/auth/cli-device-code";
import { PROTECTED_RESOURCE_METADATA_PREFIX } from "@/lib/auth/mcp-resource";
import { type SignInPolicyStepUpDecision, signInPolicyDecision } from "@/lib/auth/step-up";
import { runWithActor } from "@/lib/authz/actor-context";
import { isAiSurfaceEnabled } from "@/lib/billing/ai-guard";

// Node runtime: the actor seam uses AsyncLocalStorage + the tools reach postgres-js.
export const runtime = "nodejs";

/*
 * Remote MCP endpoint (B7, agent surface §4.5) over Streamable HTTP. Auth is OAuth 2.1 via Better
 * Auth's mcp() plugin (discovery + token endpoints live under /api/auth + /oauth2); requireMcpAuth
 * validates the access token and yields its claims. `resolveMcpActor` turns those into the actor the
 * request runs as — the person, bound as `agent_oauth`, held to the token's scopes, the consent
 * grant's organization and projects, and the URL's `?project=` pin, and refused while the
 * organization's agent access is off — and runWithActor binds it, so every tool enforces the
 * person's grants under that ceiling with no new authority. The grant is read on every request, so
 * disconnecting it answers the next request 401 although the JWT itself would still verify.
 *
 * The server (lib/ai/mcp/server.ts) declares 49 external tools: 29 core and 20 access
 * (lib/ai/mcp/surface.ts). A connection is listed the ones its scopes, `?readonly` and `?features=`
 * allow; with no `?features=`, the default list leaves out six rarely needed core tools and, for an
 * organization with no SSO and no SCIM, the access tools, so it stays at 30 or fewer (A-20). That list
 * is only what `tools/list` answers: with no `?features=`, every tool the scopes allow is still served
 * by name, and `list_more_tools` names the ones left out. The writes
 * include `apply_design_patch`, `create_project`, `open_change_pull_request`, `decide_proposal_change`,
 * `scan_repo`, `plan`, `request_apply`, `request_destroy` and `cancel_job`. An apply or a destroy is
 * queued only after a person approved it in the console, and only for the plan that was approved
 * (lib/ai/mcp/handlers.ts).
 *
 * BOTH PROTOCOL GENERATIONS ARE SERVED (#7982). 2026-07-28 (the per-request `_meta` envelope) is
 * served by the SDK's modern path. The 2025-era revisions 2025-11-25, 2025-06-18 and 2025-03-26 are
 * served by the SDK's `legacy: "stateless"` fallback: each POST is answered by a fresh server over a
 * session-less Streamable HTTP transport, so `initialize` agrees on the client's revision and every
 * later POST (tools/list, tools/call) is served on its own. Clients in use today speak 2025
 * revisions (Codex CLI 0.154 negotiated 2025-06-18), and the local `alethia mcp` serves the same
 * three. Both legs run behind the same token, actor, scope and plan checks below: the posture
 * is chosen only after `withActorFromToken` has resolved who is asking and checked the plan.
 *
 * The 2024 revisions keep the modern-only answer (`400`, `-32022`). The stateless fallback would
 * agree on them too, because the SDK still lists them, so `refusesLegacyRevision` sends a request
 * naming one to a `legacy: "reject"` handler instead. POST-only below is complementary: the
 * fallback answers a GET or DELETE with 405, but no such handler is exported at all.
 */

/**
 * The 2024 revisions this endpoint refuses. The SDK's own list still names them, so without this
 * the stateless fallback would serve them. Written out, not derived, because it is a decision.
 */
const REFUSED_LEGACY_REVISIONS: ReadonlySet<string> = new Set(["2024-11-05", "2024-10-07"]);

/** The revision an `initialize` message in a parsed JSON-RPC body asks for, if there is one. */
function initializeRevisionOf(message: unknown): string | undefined {
	if (typeof message !== "object" || message === null || !("method" in message) || message.method !== "initialize") {
		return undefined;
	}
	if (!("params" in message) || typeof message.params !== "object" || message.params === null) return undefined;
	const { params } = message;
	return "protocolVersion" in params && typeof params.protocolVersion === "string" ? params.protocolVersion : undefined;
}

/**
 * The JSON-RPC messages in this request's body (one, or a batch). Reads a clone under the SDK's own
 * body-size bound, so the request stays readable for the handler. A body it cannot read or parse holds
 * none; the handler then gives the SDK's own answer.
 */
async function jsonRpcMessagesOf(req: Request): Promise<unknown[]> {
	let parsed: unknown;
	try {
		const read = await readRequestBody(req.clone(), DEFAULT_MAX_REQUEST_BODY_SIZE);
		if (read.tooLarge) return [];
		parsed = JSON.parse(read.text);
	} catch {
		return [];
	}
	return Array.isArray(parsed) ? parsed : [parsed];
}

/**
 * Whether this request names one of the {@link REFUSED_LEGACY_REVISIONS}: in its
 * `MCP-Protocol-Version` header, or as the revision an `initialize` among its `messages` asks for.
 */
function refusesLegacyRevision(req: Request, messages: readonly unknown[]): boolean {
	const header = req.headers.get("mcp-protocol-version");
	if (header !== null && REFUSED_LEGACY_REVISIONS.has(header)) return true;
	return messages.some((message) => {
		const revision = initializeRevisionOf(message);
		return revision !== undefined && REFUSED_LEGACY_REVISIONS.has(revision);
	});
}

/** A JSON error response with `status`. */
function jsonError(status: number, error: string, headers: Record<string, string> = {}): Response {
	return new Response(JSON.stringify({ error }), {
		status,
		headers: { "content-type": "application/json", ...headers },
	});
}

/**
 * What a token with no agent scope is told: typically a connection made before the agent scopes
 * existed, holding only OIDC scopes. Names the fix and every scope there is to grant.
 */
const INSUFFICIENT_SCOPE_MESSAGE = `This connection was authorized without any Alethia agent scope, so it can use no tools. Disconnect this MCP server in your client, then connect it again and approve the agent scopes it asks for: ${AGENT_SCOPES.join(", ")}. Approve at least read; each scope only narrows what your role allows.`;

/**
 * The RFC 6750 §3.1 `invalid_token` challenge for a token that verified but no longer binds to a
 * consent, with the RFC 9728 metadata pointer the library's own 401 carries, so a client restarts
 * authorization instead of retrying the same token.
 */
function invalidTokenChallenge(resource: string): Record<string, string> {
	const url = new URL(resource);
	const metadata = `${url.origin}${PROTECTED_RESOURCE_METADATA_PREFIX}${url.pathname.replace(/\/$/, "")}`;
	return { "www-authenticate": `Bearer error="invalid_token", resource_metadata="${metadata}"` };
}

/** The response for a token that resolved into no actor; `resource` is the MCP resource URL. */
function refusalResponse(reason: McpActorRefusal, resource: string): Response {
	switch (reason) {
		case "no_subject":
			return jsonError(401, "Access token carries no subject.");
		case "no_client":
			return jsonError(401, "Access token names no client.", invalidTokenChallenge(resource));
		case "grant_revoked":
			// A disconnect binds the next request, whatever lifetime the access token has left.
			return jsonError(
				401,
				"This connection was disconnected. Connect this MCP server again in your client.",
				invalidTokenChallenge(resource),
			);
		case "grant_missing":
			// No consent is left that grants anything (a consent without a grant is released with the
			// refusal), so connecting again shows the consent screen.
			return jsonError(
				401,
				"This connection has no permissions recorded. Connect this MCP server again in your client.",
				invalidTokenChallenge(resource),
			);
		case "insufficient_scope":
			// RFC 6750 §3.1: a client may step up by asking for the scope again. Connections made before
			// the agent scopes existed hold only OIDC scopes, so the body names the fix for a person.
			return jsonError(403, INSUFFICIENT_SCOPE_MESSAGE, {
				"www-authenticate": `Bearer error="insufficient_scope", scope="${AGENT_SCOPES.join(" ")}"`,
			});
		case "org_not_permitted":
			return jsonError(403, "The organization this connection was granted in is not one you are an active member of. Reconnect.");
		case "project_not_permitted":
			return jsonError(403, "This connection was not granted the project the URL names, or any project.");
		case "agent_access_disabled":
			return jsonError(
				403,
				"Agent access is turned off for this organization. An owner can turn it back on in the organization's agent settings.",
			);
	}
}

/**
 * The session that approved this token's authorization: the access token's `sid` claim. The OAuth
 * provider stamps it from the browser session signed in at the authorization endpoint, where the
 * consent (and its grant) was given, and a refreshed token carries the refresh token's recorded
 * session, which is cleared when that session is deleted. Null when the claim is absent: a token
 * with no approving session has no sign-in facts, so a policy that asks anything refuses it.
 */
function approvingSessionIdOfClaims(claims: object): string | null {
	if (!("sid" in claims)) return null;
	return typeof claims.sid === "string" && claims.sid.length > 0 ? claims.sid : null;
}

/**
 * The 403 for a token whose approving session the organization's sign-in policy does not admit:
 * `{ error, code: "sign_in_policy", step_up }`, the CLI's shape, naming the fix for an MCP client.
 */
function signInPolicyRefusal(decision: SignInPolicyStepUpDecision): Response {
	return new Response(
		JSON.stringify({
			error: `${decision.message} Connect this MCP server again, and approve it from a browser session that meets this organization's sign-in policy.`,
			code: SIGN_IN_POLICY_REFUSAL_CODE,
			step_up: decision.kind,
		}),
		{ status: 403, headers: { "content-type": "application/json" } },
	);
}

/** The console origin approval links are built on: the MCP resource's own origin. */
function appOriginOf(resource: string): string {
	return new URL(resource).origin;
}

// 1.7's requireMcpAuth is NOT a rename of withMcpAuth: the second argument is now the
// verified access-token CLAIMS (a JWTPayload), not a session object. The subject claim is
// the user id. It is typed optional, so fail closed rather than coercing — an actor
// resolved from an absent subject would be an actor with no user behind it.
//
// THE THIRD ARGUMENT IS NOT OPTIONAL IN PRACTICE (#3318). Left off, `requireMcpAuth` defaults
// `resource` to the auth BASE URL — `https://<host>/api/auth` — and uses it for two things at
// once: the RFC 9728 `resource_metadata` pointer in the 401 challenge, and the `aud` it demands
// of the access token. `mcp()` binds issued tokens (RFC 8707) to `https://<host>/api/mcp`, so the
// default made the 401 advertise metadata for a resource nobody serves AND made every correctly
// issued token fail audience verification — MCP could not authenticate at all, not just fail to
// be discovered. Same constant as the plugin's; see lib/auth/mcp-resource.ts.
//
// Deleting that argument leaves types, lint and the whole suite green while remote MCP auth is
// dead, which is why tests/app/api/mcp-route-audience.test.ts asserts the value that reaches the
// library rather than trusting the wiring to stay put (#3511).
/** Resolves a verified access token into the actor the request runs as, and answers the request. */
const withActorFromToken: Parameters<typeof requireMcpAuth>[1] = async (req, accessTokenClaims) => {
	const surface = parseSurfaceQuery(new URL(req.url).searchParams);
	if (!surface.ok) return jsonError(400, surface.error);

	const resource = mcpResourceUrl ?? req.url;
	const resolved = await resolveMcpActor(accessTokenClaims, surface.query.projectId);
	if (!resolved.ok) return refusalResponse(resolved.reason, resource);
	const { actor } = resolved;

	// The organization's sign-in policy, asked on every request about the session that approved
	// this token (lib/auth/step-up.ts), so a policy switched on binds the next request.
	const policy = await signInPolicyDecision({
		userId: actor.userId,
		organizationId: actor.orgId,
		sessionId: approvingSessionIdOfClaims(accessTokenClaims),
	});
	if (policy.kind !== "ok") return signInPolicyRefusal(policy);

	// The connector is a paid/ee surface; self-host (no Stripe) is always enabled.
	if (!(await isAiSurfaceEnabled(actor.orgId))) {
		return jsonError(403, "AI features require an active plan. Upgrade to use the connector.");
	}

	const appOrigin = appOriginOf(resource);
	// The access tools are in the default list only where there is identity governance to read.
	const query = { ...surface.query, identityGovernance: await governsIdentity(actor.orgId) };
	const messages = await jsonRpcMessagesOf(req);
	// A call to a tool this connection is not listed is answered "not found" by the SDK before the
	// server's code runs, so the activity log records it here (lib/ai/mcp/call-log.ts).
	await recordUnlistedToolCalls({
		actor,
		query,
		messages,
	});
	// One server per request: what it lists depends on this request's token and URL.
	// The 2025 revisions are served stateless; a 2024 revision gets the modern-only refusal.
	const legacy = refusesLegacyRevision(req, messages) ? "reject" : "stateless";
	const handler = createMcpHandler(() => buildMcpServer({ actor, query, appOrigin }), { legacy });
	// Bind the token-derived actor for the whole request so currentActor()/
	// requireOwner() inside the tools resolve to it instead of a (absent) session.
	return runWithActor(actor, () => handler.fetch(req));
};

/**
 * The deployment cannot form an MCP resource (no absolute, https base URL), so `mcp()` was never
 * registered and there is no OAuth provider behind this route.
 *
 * 503 rather than the library's default 401 (#3511). That default advertises
 * `resource_metadata=…/.well-known/oauth-protected-resource/api/auth` — a document this
 * deployment deliberately 404s, since it describes the authorization server rather than the
 * resource. Pointing a client at a document we answer 404 to is a worse answer than saying the
 * feature is not configured.
 */
function notConfigured(): Response {
	return new Response(
		JSON.stringify({
			jsonrpc: "2.0",
			error: {
				code: -32000,
				message:
					"MCP is not configured on this deployment: NEXT_PUBLIC_APP_URL must be an absolute https URL.",
			},
			id: null,
		}),
		{ status: 503, headers: { "content-type": "application/json" } },
	);
}

// The ternary is what keeps `requireMcpAuth` off the unconfigured path entirely: it validates
// `opts.resource` EAGERLY, so calling it with a null resource would throw at module load and take
// the route down instead of answering 503.
const handler =
	mcpResourceUrl === null
		? notConfigured
		: requireMcpAuth(auth, withActorFromToken, { resource: mcpResourceUrl });

// POST only. 1.7's upgrade guide requires dropping the MCP-route GET and DELETE exports. The
// 2025-era serving above is stateless, so it needs no GET (SSE stream) or DELETE (session end).
export { handler as POST };
