// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// `pnpm mcp:matrix --login` (#7995): sign in to a console as the matrix's own OAuth client and hand
// the access token back to the caller, in memory.
//
// THE CLIENT. The console publishes the matrix client's Client ID Metadata Document (CIMD) at
// `<origin>/api/oauth/clients/mcp-matrix.json` (apps/console/lib/agents/mcp-matrix-client.ts), so
// that URL is the client id. It is a public native client: no secret, one http loopback redirect
// URI registered without a port, which the authorization server lets vary (RFC 8252 §7.3). The
// constants below must agree with the console's; apps/console/tests/lib/agents/mcp-matrix-client.test.ts
// fails when they do not.
//
// THE FLOW. Authorization code with PKCE (S256), as the MCP authorization spec asks of a client:
//   1. discovery: the protected-resource document of `/api/mcp` (RFC 9728) names the authorization
//      server, whose RFC 8414 document names the authorize and token endpoints;
//   2. the client document is fetched and checked, so a console that does not serve it yet fails
//      here, with a reason, rather than on the consent screen;
//   3. a listener on 127.0.0.1 (an ephemeral port), and the system browser opened to the authorize
//      URL, which carries `state`, the S256 challenge and the RFC 8707 `resource`;
//   4. the callback's `state` is compared in constant time, and its `iss` (RFC 9207) checked;
//   5. the code is exchanged, with the verifier and the same `resource`.
//
// THE REFRESH (#9287). A client that asks for it (`client.refresh`, the agent-path run's) and whose
// document declares the `refresh_token` grant and the `offline_access` scope also asks for
// `offline_access`. The authorization server then issues a refresh token beside the access token,
// and `login` hands back a `refresh()` that trades it for a new access token without a browser.
// The server rotates the refresh token on every use and treats a second use of a rotated one as
// theft, revoking the whole family, so `refresh()` keeps only the newest one and runs one exchange
// at a time. It sends no `scope`, so the new token carries the grant's scopes and never more.
//
// THE TOKENS. The access token is returned to the caller and goes nowhere else: it is never
// printed, never written to a file, never put in an environment variable, and no error message
// carries it. The refresh token is not even returned: it lives inside `refresh()`. A token
// endpoint error is reported by its `error` and `error_description` fields only. The browser's
// callback page says nothing but whether to close the tab.
//
// No side effects on import: scripts/mcp-matrix.mjs and the console's tests both import this file.

import { spawn } from "node:child_process";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";

/** Where the console serves the matrix client's metadata document, relative to its origin. */
export const MATRIX_CLIENT_PATH = "/api/oauth/clients/mcp-matrix.json";
/** The redirect URI the document registers. `--login` uses it with the listener's port added. */
export const MATRIX_REDIRECT_URI = "http://127.0.0.1/callback";
/** The agent scopes `--login` asks for: read for the lists, plan and apply for `request_apply`. */
export const MATRIX_SCOPES = ["read", "plan", "apply"];
/**
 * The B3 agent-path run's client (scripts/e2e/agent/b3-agent-path.mjs, #9247): the same kind of
 * client as the matrix's, under its own document, with the scopes the whole golden path needs —
 * design to create the project, destroy to tear it down. apps/console/lib/agents/agent-path-client.ts
 * serves it; apps/console/tests/lib/agents/agent-path-client.test.ts fails when the two disagree.
 */
export const AGENT_PATH_CLIENT_PATH = "/api/oauth/clients/agent-path.json";
/** The agent scopes the agent-path run asks for. No scope approves: apply and destroy still wait for a person. */
export const AGENT_PATH_SCOPES = ["read", "design", "plan", "apply", "destroy"];
/** The OpenID Connect scope that asks the authorization server for a refresh token. */
export const OFFLINE_ACCESS_SCOPE = "offline_access";
/** How long `--login` waits for the person to answer in the browser, by default. */
export const DEFAULT_LOGIN_TIMEOUT_S = 300;

const REDIRECT_PATH = new URL(MATRIX_REDIRECT_URI).pathname;
const FETCH_TIMEOUT_MS = 15_000;

/** Bytes as unpadded base64url (RFC 4648 §5), the encoding PKCE and `state` use. */
export function base64url(bytes) {
	return Buffer.from(bytes).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** The S256 code challenge of `verifier`: base64url(SHA-256(ASCII verifier)), RFC 7636 §4.2. */
export function codeChallengeS256(verifier) {
	return base64url(createHash("sha256").update(verifier, "ascii").digest());
}

/**
 * A fresh PKCE pair. The verifier is 32 random bytes as base64url, 43 characters, all from the
 * RFC 7636 §4.1 unreserved set, which is the shortest length the RFC allows and 256 bits of entropy.
 */
export function createPkcePair() {
	const verifier = base64url(randomBytes(32));
	return { verifier, challenge: codeChallengeS256(verifier), method: "S256" };
}

/** A fresh `state`: 32 random bytes as base64url. */
export function createState() {
	return base64url(randomBytes(32));
}

/** True when `received` is exactly `expected`, compared in constant time; false for a non-string. */
export function stateMatches(expected, received) {
	if (typeof expected !== "string" || typeof received !== "string" || expected.length === 0) return false;
	const a = Buffer.from(expected, "utf8");
	const b = Buffer.from(received, "utf8");
	return a.length === b.length && timingSafeEqual(a, b);
}

/** The matrix client's id on the console at `origin`. */
export function matrixClientId(origin, clientPath = MATRIX_CLIENT_PATH) {
	return `${new URL(origin).origin}${clientPath}`;
}

/** The redirect URI `--login` sends: the registered one, with the listener's port. */
export function loopbackRedirectUri(port) {
	if (!Number.isInteger(port) || port < 1 || port > 65535) throw new TypeError(`not a port: ${port}`);
	const url = new URL(MATRIX_REDIRECT_URI);
	url.port = String(port);
	return url.toString();
}

/** True for `https:`, or `http:` on a loopback host. */
function isSecureOrLoopback(url) {
	if (url.protocol === "https:") return true;
	return url.protocol === "http:" && (url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "[::1]");
}

/** A login failure whose message is safe to print. */
export class LoginError extends Error {
	/** `message` is shown to the person as it is, so it must never carry a secret. */
	constructor(message) {
		super(message);
		this.name = "LoginError";
	}
}

/** GETs `url` as JSON, with a timeout; throws a LoginError naming `what` on any failure. */
async function getJson(fetchImpl, url, what) {
	let response;
	try {
		response = await fetchImpl(url, { headers: { accept: "application/json" }, redirect: "error", signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
	} catch (error) {
		throw new LoginError(`could not fetch ${what} (${url}): ${error instanceof Error ? error.message : String(error)}`);
	}
	if (!response.ok) throw new LoginError(`${what} (${url}) answered HTTP ${response.status}`);
	try {
		return await response.json();
	} catch {
		throw new LoginError(`${what} (${url}) is not JSON`);
	}
}

/** The `/.well-known/<name>` URL for `identifier`, in the path-appended form RFC 8414 §3 and RFC 9728 §3 use. */
function wellKnownFor(identifier, name) {
	const url = new URL(identifier);
	const path = url.pathname === "/" ? "" : url.pathname.replace(/\/$/, "");
	return `${url.origin}/.well-known/${name}${path}`;
}

/**
 * Discovers the authorization server of the MCP endpoint `resource` (the `/api/mcp` URL): the
 * protected-resource document, then the authorization server's metadata. Refuses a server that does
 * not support S256 or Client ID Metadata Documents, and endpoints that are not https.
 */
export async function discoverAuthorization(resource, fetchImpl = fetch) {
	const prm = await getJson(fetchImpl, wellKnownFor(resource, "oauth-protected-resource"), "the MCP endpoint's protected-resource metadata");
	if (prm.resource !== resource) throw new LoginError(`the protected-resource metadata names ${JSON.stringify(prm.resource)}, not ${resource}`);
	const issuer = Array.isArray(prm.authorization_servers) ? prm.authorization_servers[0] : undefined;
	if (typeof issuer !== "string") throw new LoginError("the protected-resource metadata names no authorization server");
	const asm = await getJson(fetchImpl, wellKnownFor(issuer, "oauth-authorization-server"), "the authorization server metadata");
	if (asm.issuer !== issuer) throw new LoginError(`the authorization server metadata names issuer ${JSON.stringify(asm.issuer)}, not ${issuer}`);
	if (!Array.isArray(asm.code_challenge_methods_supported) || !asm.code_challenge_methods_supported.includes("S256")) {
		throw new LoginError("the authorization server does not support PKCE S256");
	}
	if (asm.client_id_metadata_document_supported !== true) {
		throw new LoginError("the authorization server does not accept Client ID Metadata Documents");
	}
	for (const field of ["authorization_endpoint", "token_endpoint"]) {
		let url;
		try {
			url = new URL(asm[field]);
		} catch {
			throw new LoginError(`the authorization server metadata has no valid ${field}`);
		}
		if (!isSecureOrLoopback(url)) throw new LoginError(`the ${field} is not https: ${url}`);
	}
	return {
		resource,
		issuer,
		authorizationEndpoint: asm.authorization_endpoint,
		tokenEndpoint: asm.token_endpoint,
		issParameterSupported: asm.authorization_response_iss_parameter_supported === true,
	};
}

/**
 * Fetches the matrix client's document from the console and checks it is the one `--login` will
 * use: its `client_id` is its own URL, it registers {@link MATRIX_REDIRECT_URI}, and it is public.
 */
export async function checkClientDocument(clientId, fetchImpl = fetch) {
	const doc = await getJson(fetchImpl, clientId, "the matrix client's metadata document (is this console new enough to serve it?)");
	if (doc.client_id !== clientId) throw new LoginError(`the matrix client's document names client_id ${JSON.stringify(doc.client_id)}, not ${clientId}`);
	if (!Array.isArray(doc.redirect_uris) || !doc.redirect_uris.includes(MATRIX_REDIRECT_URI)) {
		throw new LoginError(`the matrix client's document does not register ${MATRIX_REDIRECT_URI}`);
	}
	if (doc.token_endpoint_auth_method !== "none") throw new LoginError("the matrix client's document is not a public client");
	return doc;
}

/**
 * True when a client document lets its client hold a refresh token: it declares the `refresh_token`
 * grant and the `offline_access` scope. The server refuses a scope the document does not list, so
 * asking for `offline_access` without it would fail the whole sign-in.
 */
export function documentOffersRefresh(doc) {
	const grants = Array.isArray(doc?.grant_types) ? doc.grant_types : [];
	const scopes = typeof doc?.scope === "string" ? doc.scope.split(" ") : [];
	return grants.includes("refresh_token") && scopes.includes(OFFLINE_ACCESS_SCOPE);
}

/**
 * The scopes one sign-in asks for: the client's agent scopes, plus `offline_access` when the client
 * wants a refresh token and its document offers one.
 */
export function scopesToRequest(scopes, wantRefresh, doc) {
	return wantRefresh && documentOffersRefresh(doc) ? [...scopes, OFFLINE_ACCESS_SCOPE] : [...scopes];
}

/** The authorize URL for one login attempt. */
export function buildAuthorizeUrl({ authorizationEndpoint, clientId, redirectUri, scopes, state, codeChallenge, resource }) {
	const url = new URL(authorizationEndpoint);
	url.searchParams.set("response_type", "code");
	url.searchParams.set("client_id", clientId);
	url.searchParams.set("redirect_uri", redirectUri);
	url.searchParams.set("scope", scopes.join(" "));
	url.searchParams.set("state", state);
	url.searchParams.set("code_challenge", codeChallenge);
	url.searchParams.set("code_challenge_method", "S256");
	url.searchParams.set("resource", resource);
	return url.toString();
}

/**
 * Reads one callback request's query. `{ kind: "foreign" }` is a request that does not carry this
 * attempt's `state` — ignored, never fatal, so a stray or forged request cannot end the login. A
 * request with the right `state` ends it: with the code, or with the server's error.
 */
export function readCallback(searchParams, { state, issuer, issParameterSupported }) {
	if (!stateMatches(state, searchParams.get("state"))) return { kind: "foreign" };
	const iss = searchParams.get("iss");
	if (iss !== null ? iss !== issuer : issParameterSupported) {
		return { kind: "error", message: `the callback's issuer ${JSON.stringify(iss)} is not ${issuer}` };
	}
	const error = searchParams.get("error");
	if (error !== null) {
		const description = searchParams.get("error_description");
		const why = error === "access_denied" ? "access was not allowed in the browser" : `the authorization server answered ${error}`;
		return { kind: "error", message: description ? `${why}: ${description.slice(0, 300)}` : why };
	}
	const code = searchParams.get("code");
	if (code === null || code.length === 0) return { kind: "error", message: "the callback carried neither a code nor an error" };
	return { kind: "code", code };
}

/**
 * Posts one form to the token endpoint and reads the answer. Returns the access token, the refresh
 * token when one was issued, the scope granted and the lifetime. `what` names the grant in an
 * error, which carries the endpoint's `error` and `error_description` and nothing else.
 */
async function requestToken(tokenEndpoint, body, what, fetchImpl) {
	let response;
	try {
		response = await fetchImpl(tokenEndpoint, {
			method: "POST",
			headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
			body,
			redirect: "error",
			signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
		});
	} catch (error) {
		throw new LoginError(`could not reach the token endpoint: ${error instanceof Error ? error.message : String(error)}`);
	}
	let parsed = null;
	try {
		parsed = await response.json();
	} catch {
		// Reported below by status.
	}
	if (!response.ok) {
		const error = typeof parsed?.error === "string" ? parsed.error : `HTTP ${response.status}`;
		const description = typeof parsed?.error_description === "string" ? `: ${parsed.error_description.slice(0, 300)}` : "";
		throw new LoginError(`the token endpoint refused the ${what}: ${error}${description}`);
	}
	const accessToken = parsed?.access_token;
	if (typeof accessToken !== "string" || accessToken.length === 0) throw new LoginError("the token endpoint answered without an access token");
	if (typeof parsed.token_type !== "string" || parsed.token_type.toLowerCase() !== "bearer") {
		throw new LoginError(`the token endpoint issued a ${JSON.stringify(parsed.token_type)} token, not a bearer token`);
	}
	return {
		accessToken,
		refreshToken: typeof parsed.refresh_token === "string" && parsed.refresh_token.length > 0 ? parsed.refresh_token : null,
		scope: typeof parsed.scope === "string" ? parsed.scope : null,
		expiresIn: typeof parsed.expires_in === "number" ? parsed.expires_in : null,
	};
}

/**
 * Exchanges `code` at the token endpoint. Returns the access token, the refresh token when one was
 * issued, and the scope granted. An error names the endpoint's `error` and `error_description` and
 * nothing else from the response.
 */
export async function exchangeCode({ tokenEndpoint, code, verifier, redirectUri, clientId, resource }, fetchImpl = fetch) {
	const body = new URLSearchParams({
		grant_type: "authorization_code",
		code,
		redirect_uri: redirectUri,
		client_id: clientId,
		code_verifier: verifier,
		resource,
	});
	return requestToken(tokenEndpoint, body, "code", fetchImpl);
}

/**
 * Trades `refreshToken` for a new access token (RFC 6749 §6) as the public client `clientId`. It
 * sends no `scope`, so the new token carries exactly the grant's scopes; the server refuses a
 * request for more. The answer's `refreshToken` is the rotated one, and the one sent is dead.
 */
export async function refreshAccessToken({ tokenEndpoint, refreshToken, clientId, resource }, fetchImpl = fetch) {
	const body = new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken, client_id: clientId, resource });
	return requestToken(tokenEndpoint, body, "refresh token", fetchImpl);
}

/**
 * A `refresh()` that holds a rotating refresh token: each call trades the newest one for a new
 * access token and keeps the refresh token that came back. Calls made while one is in flight share
 * its answer, so the same refresh token is never sent twice (the server would read that as theft
 * and revoke the family). A refusal is final: the token is forgotten and every later call fails.
 */
export function createRefresher({ tokenEndpoint, refreshToken, clientId, resource }, fetchImpl = fetch) {
	let current = refreshToken;
	let inFlight = null;
	return () => {
		if (inFlight) return inFlight;
		if (current === null) return Promise.reject(new LoginError("no refresh token left: sign in again"));
		inFlight = refreshAccessToken({ tokenEndpoint, refreshToken: current, clientId, resource }, fetchImpl)
			.then(
				(token) => {
					// RFC 6749 §6 lets a server keep the old refresh token; this one always rotates.
					if (token.refreshToken !== null) current = token.refreshToken;
					return token.accessToken;
				},
				(error) => {
					current = null;
					throw error;
				},
			)
			.finally(() => {
				inFlight = null;
			});
		return inFlight;
	};
}

/** Opens `url` in the system browser without a shell; resolves false when no opener could start. */
export function openInBrowser(url) {
	const [bin, args] =
		process.platform === "darwin" ? ["open", [url]] : process.platform === "win32" ? ["rundll32", ["url.dll,FileProtocolHandler", url]] : ["xdg-open", [url]];
	return new Promise((done) => {
		let child;
		try {
			child = spawn(bin, args, { stdio: "ignore", detached: true });
		} catch {
			done(false);
			return;
		}
		child.on("error", () => done(false));
		child.on("spawn", () => {
			child.unref();
			done(true);
		});
	});
}

/** `text` with the five HTML-significant characters escaped, safe in element content and attributes. */
export function escapeHtml(text) {
	return String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

/**
 * The `[ Alethia · LABS ]` lockup, inlined: the bracket paths, the dot and the two words of
 * `AlethiaLockup` (packages/brand/src/lockup.tsx), with `.ah-mark`'s geometry from
 * packages/brand/src/tokens.css restated in CALLBACK_CSS. The page loads nothing, so it cannot
 * import either; change the lockup there and change it here.
 */
const LOCKUP_HTML = [
	'<span class="ah-mark" role="img" aria-label="Alethia Labs">',
	'<svg class="ah-mark__br" viewBox="5 4.5 7.5 23" fill="none" aria-hidden="true"><path d="M11 6 H6.5 V26 H11" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/></svg>',
	'<span class="ah-mark__word ah-mark__alethia" aria-hidden="true">Alethia</span>',
	'<span class="ah-mark__dot" aria-hidden="true"></span>',
	'<span class="ah-mark__word ah-mark__labs" aria-hidden="true">LABS</span>',
	'<svg class="ah-mark__br" viewBox="19.5 4.5 7.5 23" fill="none" aria-hidden="true"><path d="M21 6 H25.5 V26 H21" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/></svg>',
	"</span>",
].join("");

/**
 * The page's styles: the brand's grayscale ramp (dark first, light under prefers-color-scheme),
 * the `.ah-mark` lockup geometry at a fixed 28px, and one centred panel. Fonts are the brand's
 * families when the machine has them installed, else the system's: the page fetches nothing.
 */
const CALLBACK_CSS = `
:root{color-scheme:dark light;--background:oklch(0.130 0 0);--surface:oklch(0.165 0 0);--border:oklch(1 0 0 / 0.10);--text-primary:oklch(0.985 0 0);--text-secondary:oklch(0.664 0 0);--sunken:oklch(0.108 0 0)}
@media (prefers-color-scheme: light){:root{--background:oklch(0.985 0 0);--surface:oklch(1 0 0);--border:oklch(0.928 0 0);--text-primary:oklch(0.165 0 0);--text-secondary:oklch(0.440 0 0);--sunken:oklch(0.967 0 0)}}
*{box-sizing:border-box}
html,body{margin:0;height:100%}
body{background:var(--background);color:var(--text-primary);font-family:"Geist","Geist Sans",system-ui,-apple-system,"Segoe UI",sans-serif;font-size:15px;line-height:1.55;display:flex;align-items:center;justify-content:center;padding:24px 16px}
main{width:100%;max-width:440px;background:var(--surface);border:1px solid var(--border);border-radius:12px;padding:32px}
.ah-mark{--mark-s:28px;display:inline-flex;align-items:center;height:var(--mark-s);white-space:nowrap;margin-bottom:28px}
.ah-mark__br{display:block;flex:none;width:calc(var(--mark-s) * 7.5 / 32);height:calc(var(--mark-s) * 23 / 32)}
.ah-mark__word{display:inline-block;white-space:nowrap;line-height:1}
.ah-mark__alethia{font-family:"Space Grotesk","Geist",system-ui,sans-serif;font-weight:600;font-size:calc(var(--mark-s) * .625);letter-spacing:-0.02em;margin-left:calc(var(--mark-s) * .3)}
.ah-mark__labs{font-family:"Geist Mono",ui-monospace,SFMono-Regular,Menlo,monospace;font-weight:500;font-size:calc(var(--mark-s) * .3125);letter-spacing:.26em;color:color-mix(in oklch, currentColor 55%, transparent);margin-right:calc(var(--mark-s) * .2);padding-top:1px}
.ah-mark__dot{flex:none;width:calc(var(--mark-s) * 5.8 / 32);height:calc(var(--mark-s) * 5.8 / 32);border-radius:50%;background:currentColor;margin:0 calc(var(--mark-s) * .3)}
h1{font-family:"Space Grotesk","Geist",system-ui,sans-serif;font-weight:600;font-size:22px;line-height:1.25;letter-spacing:-0.015em;margin:0 0 8px}
p{margin:0;color:var(--text-secondary)}
.reason{margin-top:16px;padding:12px 14px;background:var(--sunken);border:1px solid var(--border);border-radius:8px;font-family:"Geist Mono",ui-monospace,SFMono-Regular,Menlo,monospace;font-size:13px;color:var(--text-primary);overflow-wrap:anywhere}
.reason-label{display:block;font-size:11px;letter-spacing:.08em;text-transform:uppercase;color:var(--text-secondary);margin-bottom:4px}
`.trim();

/**
 * The page the browser shows after the redirect: a self-contained HTML page in the Alethia design
 * system, the success state or, when `ok` is false, the error state with `message` HTML-escaped.
 * It carries no code and no token, and loads nothing from the network.
 */
export function callbackPage(ok, message) {
	const headline = ok ? "You're signed in" : "Sign-in didn't finish";
	const body = ok
		? "<p>Return to your terminal; the matrix is running. You can close this tab.</p>"
		: `<p>Return to your terminal and run the sign-in again.</p><div class="reason"><span class="reason-label">Reason</span>${escapeHtml(message)}</div>`;
	return [
		"<!doctype html>",
		'<html lang="en">',
		"<head>",
		'<meta charset="utf-8">',
		'<meta name="viewport" content="width=device-width, initial-scale=1">',
		'<meta name="referrer" content="no-referrer">',
		`<title>${escapeHtml(headline)} · Alethia</title>`,
		`<style>${CALLBACK_CSS}</style>`,
		"</head>",
		"<body>",
		`<main>${LOCKUP_HTML}<h1>${escapeHtml(headline)}</h1>${body}</main>`,
		"</body>",
		"</html>",
	].join("\n");
}

/**
 * Starts the loopback listener and resolves with its port and a `result` promise. `result` settles
 * on the first callback that carries `state`: with the code, or with a LoginError. Requests for any
 * other path, or without this attempt's state, are answered and ignored.
 */
export async function startCallbackListener(expect) {
	let settle;
	const result = new Promise((ok, fail) => {
		settle = { ok, fail };
	});
	let settled = false;
	const server = createServer((req, res) => {
		const url = new URL(req.url ?? "/", "http://127.0.0.1");
		if (req.method !== "GET" || url.pathname !== REDIRECT_PATH) {
			res.writeHead(404, { "content-type": "text/plain" }).end("not found");
			return;
		}
		const headers = { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer" };
		if (settled) {
			res.writeHead(409, headers).end(callbackPage(false, "this sign-in already finished"));
			return;
		}
		const read = readCallback(url.searchParams, expect);
		if (read.kind === "foreign") {
			res.writeHead(400, headers).end(callbackPage(false, "this request does not belong to the running sign-in"));
			return;
		}
		settled = true;
		if (read.kind === "error") {
			res.writeHead(400, headers).end(callbackPage(false, read.message));
			settle.fail(new LoginError(read.message));
			return;
		}
		res.writeHead(200, headers).end(callbackPage(true, ""));
		settle.ok(read.code);
	});
	await new Promise((ok, fail) => {
		server.once("error", fail);
		server.listen(0, "127.0.0.1", ok);
	});
	const address = server.address();
	const port = typeof address === "object" && address !== null ? address.port : 0;
	return {
		port,
		result,
		close: () => new Promise((ok) => {
			server.closeAllConnections?.();
			server.close(() => ok());
		}),
	};
}

/**
 * The whole login against the MCP endpoint `resource`. Resolves with `{ accessToken, scope }`;
 * rejects with a LoginError whose message is safe to print. A real console needs an https
 * `resource`, because a CIMD client id must be https; scripts/mcp-matrix.mjs refuses anything else
 * before calling this, which accepts loopback http only so the self-test can drive it against a
 * fake server. `openBrowser(url)` defaults to the system browser; `log(line)` gets progress lines,
 * none of which carry a secret. `client` names the published client to sign in as (its document's
 * path, the scopes to ask for, the name to log, and `refresh: true` to ask for a refresh token);
 * the matrix's by default. Resolves with `refresh` too: a function that returns a new access token
 * without a browser, or null when no refresh token was issued.
 */
export async function login({
	resource,
	timeoutMs = DEFAULT_LOGIN_TIMEOUT_S * 1000,
	openBrowser = openInBrowser,
	log = () => {},
	fetchImpl = fetch,
	client = { path: MATRIX_CLIENT_PATH, scopes: MATRIX_SCOPES, name: "Alethia MCP matrix" },
}) {
	const discovered = await discoverAuthorization(resource, fetchImpl);
	const clientId = matrixClientId(resource, client.path);
	const doc = await checkClientDocument(clientId, fetchImpl);
	const scopes = scopesToRequest(client.scopes, client.refresh === true, doc);

	const pkce = createPkcePair();
	const state = createState();
	const listener = await startCallbackListener({ state, issuer: discovered.issuer, issParameterSupported: discovered.issParameterSupported });
	let timer;
	try {
		const redirectUri = loopbackRedirectUri(listener.port);
		const authorizeUrl = buildAuthorizeUrl({
			authorizationEndpoint: discovered.authorizationEndpoint,
			clientId,
			redirectUri,
			scopes,
			state,
			codeChallenge: pkce.challenge,
			resource: discovered.resource,
		});
		log(`signing in as the ${client.name} client (scopes: ${scopes.join(" ")}).`);
		log(`if no browser opens, open this URL yourself:\n  ${authorizeUrl}`);
		if (!(await openBrowser(authorizeUrl))) log("could not open a browser; use the URL above.");
		log(`waiting up to ${Math.round(timeoutMs / 1000)}s for you to answer in the browser…`);
		const timeout = new Promise((_, fail) => {
			timer = setTimeout(() => fail(new LoginError(`no answer from the browser within ${Math.round(timeoutMs / 1000)}s`)), timeoutMs);
		});
		const code = await Promise.race([listener.result, timeout]);
		const token = await exchangeCode({ tokenEndpoint: discovered.tokenEndpoint, code, verifier: pkce.verifier, redirectUri, clientId, resource: discovered.resource }, fetchImpl);
		const granted = token.scope === null ? null : token.scope.split(" ").filter(Boolean);
		const missing = granted === null ? [] : client.scopes.filter((s) => !granted.includes(s));
		log(`signed in${granted ? `; granted: ${granted.join(" ")}` : ""}.${missing.length > 0 ? ` Not granted: ${missing.join(" ")}, so the steps that need it will be refused.` : ""}`);
		if (client.refresh === true && token.refreshToken === null) log("no refresh token was issued: when the access token expires, sign in again.");
		const refresh =
			token.refreshToken === null
				? null
				: createRefresher({ tokenEndpoint: discovered.tokenEndpoint, refreshToken: token.refreshToken, clientId, resource: discovered.resource }, fetchImpl);
		return { accessToken: token.accessToken, scope: token.scope, expiresIn: token.expiresIn, refresh };
	} finally {
		clearTimeout(timer);
		// A rejected `result` that lost the race to the timeout must not surface as unhandled.
		listener.result.catch(() => {});
		await listener.close();
	}
}
