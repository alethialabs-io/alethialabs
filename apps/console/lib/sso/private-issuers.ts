// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// THE OPERATOR ALLOWLIST FOR OIDC ISSUERS ON A PRIVATE NETWORK (#9008, founder ruling 2026-12-08 on
// #6938). By default the console accepts an OIDC issuer only at a public https address: discovery runs
// through the outbound guard (lib/net/ssrf-guard.ts), which refuses every private, loopback and
// link-local address. A self-managed instance whose IdP lives on an internal network (Keycloak on a
// private subnet, an on-premises ADFS) was therefore refused, with no way out short of widening
// better-auth's `trustedOrigins`, which by the 2026-12-01 ruling is never widened: that list also
// decides which redirect and callback URLs the authentication server honours.
//
// `ALETHIA_SSO_PRIVATE_ISSUERS` is the way out, and it is deliberately narrow:
//
//   · OFF BY DEFAULT. Unset or empty, nothing changes anywhere.
//   · SELF-MANAGED ONLY. On a hosted deployment (`ALETHIA_DEPLOYMENT_MODE=hosted`) it is ignored, and
//     the console logs a warning at startup if it is set: Alethia's own network is not the customer's,
//     and no tenant of a shared control plane may point its server at addresses inside it.
//   · EXACT ORIGINS. A comma-separated list of `https://host[:port]` origins. An entry with a path, a
//     query, a fragment, credentials or a `*` is refused, and so is an `http://` one. Matching is by
//     exact origin (scheme, host and port), never by suffix or pattern, so `https://idp.corp.example`
//     admits that host on port 443 and nothing else.
//   · ONLY THE PUBLIC-ADDRESS CHECK IS RELAXED. For a listed origin the outbound guard still requires
//     https, still pins the socket to the addresses it resolved, still re-checks every redirect hop,
//     and still refuses the addresses no IdP lives at (link-local, which holds the cloud metadata
//     service, unspecified and multicast). Every other OIDC check — the issuer's shape, the discovery
//     document's `issuer` matching character for character, the size cap and deadline — is unchanged.
//   · `trustedOrigins` IS UNTOUCHED. At sign-in, the SSO plugin checks and fetches the token, userinfo
//     and JWKS endpoints itself and refuses a private host its trust predicate does not accept. The
//     plugin in ./private-issuer-plugin.ts extends that predicate with the listed origins on the three
//     OIDC sign-in routes only, for that request only, and only for IdP-endpoint questions: a listed
//     origin never becomes a trusted redirect target.
//
// A MALFORMED VALUE REFUSES TO START a self-managed console (instrumentation.ts), naming the entry, the
// way a typo in ALETHIA_REQUIRE_HOSTED_MODULE does: an entry silently dropped would leave the operator
// debugging a refusal that their configuration appears to answer.

import { log } from "@/lib/observability/log";

/** The environment this module reads: a plain name → value map (process.env in production). */
export type EnvMap = Readonly<Record<string, string | undefined>>;

/** The environment variable that holds the allowlist. */
export const PRIVATE_ISSUERS_ENV = "ALETHIA_SSO_PRIVATE_ISSUERS";

/** What an administrator is told when an issuer on a private network is refused on a self-managed instance. */
export const PRIVATE_ISSUER_HINT = `An operator can allow an IdP on a private network by adding its https origin to ${PRIVATE_ISSUERS_ENV}.`;

/** Thrown for a value of {@link PRIVATE_ISSUERS_ENV} that is not a list of exact https origins. */
export class PrivateIssuersConfigError extends Error {
	/** @param message which entry is wrong, and why */
	constructor(message: string) {
		super(message);
		this.name = "PrivateIssuersConfigError";
	}
}

/**
 * Whether `env` is a hosted deployment: the rule `deploymentMode()` (lib/billing/config.ts) applies,
 * read here from the given environment so this module stays free of billing's imports and testable
 * with a plain map.
 */
function isHosted(env: EnvMap): boolean {
	return env.ALETHIA_DEPLOYMENT_MODE === "hosted";
}

/** The empty allowlist: the default, and every hosted deployment. */
const NONE: ReadonlySet<string> = new Set<string>();

/**
 * Why one entry of the list is not an exact https origin, or null when it is. An entry is quoted back
 * in the refusal: it is operator configuration, not a secret.
 */
function entryRefusal(entry: string): string | null {
	if (entry.includes("*")) return `"${entry}" has a wildcard. List each origin exactly.`;
	let url: URL;
	try {
		url = new URL(entry);
	} catch {
		return `"${entry}" is not a URL. Write it as https://host or https://host:port.`;
	}
	if (url.protocol !== "https:") return `"${entry}" is not https. Only https origins can be listed.`;
	if (url.username || url.password) return `"${entry}" carries credentials. List the origin only.`;
	if (url.pathname !== "/" || url.search || url.hash || entry.includes("?") || entry.includes("#")) {
		return `"${entry}" has a path, a query or a fragment. List the origin only (https://host[:port]).`;
	}
	return null;
}

/**
 * Parses a value of {@link PRIVATE_ISSUERS_ENV} into the exact origins it lists (normalised the way
 * `URL.origin` writes them: lower-case host, default port dropped). Empty or unset is the empty set.
 *
 * @param raw the variable's value
 * @throws {PrivateIssuersConfigError} naming the first entry that is not an exact https origin
 */
export function parsePrivateIssuerOrigins(raw: string | undefined): ReadonlySet<string> {
	const entries = (raw ?? "")
		.split(",")
		.map((entry) => entry.trim())
		.filter((entry) => entry.length > 0);
	if (entries.length === 0) return NONE;
	const origins = new Set<string>();
	for (const entry of entries) {
		const refusal = entryRefusal(entry);
		if (refusal) throw new PrivateIssuersConfigError(`${PRIVATE_ISSUERS_ENV}: ${refusal}`);
		origins.add(new URL(entry).origin);
	}
	return origins;
}

/** What this process does with the allowlist, decided once at boot. */
export type PrivateIssuersDecision =
	| { kind: "off" }
	| { kind: "ignored-on-hosted" }
	| { kind: "on"; origins: ReadonlySet<string> };

/**
 * Decides the allowlist for a process: off when unset, ignored on a hosted deployment, else the
 * parsed origins. Pure; {@link decidePrivateIssuersAtBoot} logs and is what instrumentation calls.
 *
 * @param raw the variable's value
 * @param hosted whether this is a hosted deployment
 * @throws {PrivateIssuersConfigError} for a malformed value on a self-managed deployment
 */
export function decidePrivateIssuers(raw: string | undefined, hosted: boolean): PrivateIssuersDecision {
	if (!raw || raw.trim() === "") return { kind: "off" };
	if (hosted) return { kind: "ignored-on-hosted" };
	return { kind: "on", origins: parsePrivateIssuerOrigins(raw) };
}

/**
 * The boot-time decision, logged: a warning when the variable is set on a hosted deployment, an info
 * line naming the origins when it is on. Throws for a malformed value, so the caller refuses to start.
 */
export function decidePrivateIssuersAtBoot(env: EnvMap = process.env): PrivateIssuersDecision {
	const decision = decidePrivateIssuers(env[PRIVATE_ISSUERS_ENV], isHosted(env));
	if (decision.kind === "ignored-on-hosted") {
		log.warn(`[sso] ${PRIVATE_ISSUERS_ENV} is set on a hosted deployment and is ignored`, { component: "sso" });
	} else if (decision.kind === "on") {
		log.info(`[sso] OIDC issuers on a private network are allowed for: ${[...decision.origins].join(", ")}`, {
			component: "sso",
		});
	}
	return decision;
}

/**
 * The origins this process allows, for the request paths that ask. Empty on a hosted deployment and
 * when the variable is unset. A malformed value answers the empty set (fail closed): boot has already
 * refused to start on one, so this is reached only if the environment changed under a running process.
 */
export function privateIssuerOrigins(env: EnvMap = process.env): ReadonlySet<string> {
	try {
		const decision = decidePrivateIssuers(env[PRIVATE_ISSUERS_ENV], isHosted(env));
		return decision.kind === "on" ? decision.origins : NONE;
	} catch (error) {
		log.error(`[sso] ${PRIVATE_ISSUERS_ENV} is malformed; no private issuer is allowed`, { err: error });
		return NONE;
	}
}

/**
 * Whether `url` is an https URL whose exact origin is in `origins`. Anything that does not parse, or is
 * not https, is not.
 *
 * @param url an absolute URL
 * @param origins the allowlist, as {@link parsePrivateIssuerOrigins} returns it
 */
export function isPrivateIssuerUrl(url: string, origins: ReadonlySet<string>): boolean {
	if (origins.size === 0) return false;
	try {
		const parsed = new URL(url);
		return parsed.protocol === "https:" && origins.has(parsed.origin);
	} catch {
		return false;
	}
}

/** Whether this is a self-managed deployment, where {@link PRIVATE_ISSUER_HINT} is worth saying. */
export function isSelfManaged(env: EnvMap = process.env): boolean {
	return !isHosted(env);
}
