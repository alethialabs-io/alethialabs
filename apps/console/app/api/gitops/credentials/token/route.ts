// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The in-cluster ArgoCD git credential refresher's token endpoint (#9423).
//
// A GitHub App installation token lives one hour, and the deploy writes it into ArgoCD's repository
// Secret once. The `git-repo-token` refresher (runner image, rendered into the cluster by the deploy)
// calls here before each token expires, presenting its projected ServiceAccount token as a bearer. The
// console verifies that JWT against the issuer and public keys the deploy recorded for the binding
// (lib/gitops/sa-jwt.ts), checks the repo is one the binding names, and mints a fresh `contents: read`
// token for that ONE repo with the same helper the runner's git-token route uses
// (lib/git/runtime-token.ts). The App's private key never leaves the console, and nothing long-lived is
// stored in the cluster.
//
// A GitLab or Bitbucket repo (#9434) is served from the org's bot credential instead
// (lib/git/bot-token/mint.ts): a GitLab group or project access token the console rotates, or a
// two-hour token minted from a Bitbucket workspace OAuth consumer. Never a person's OAuth token.
//
// Answers, each with a typed `code` the refresher acts on (`retryable` says whether to back off and
// retry soon or to slow down to the terminal interval):
//   200 { token, expires_at, username }
//   400 invalid_request · 401 unauthorized · 403 repo_not_bound | repo_not_installed |
//   installation_refused | bot_not_connected | bot_credential_revoked | bot_scope_refused |
//   bot_credential_refused · 429 rate_limited · 502 mint_failed · 503 mint_unavailable
//
// Until the caller has proved it holds the binding's ServiceAccount token, every refusal is the SAME
// answer — 401 `unauthorized`, retryable after UNAUTHORIZED_RETRY_AFTER_SECONDS — whether the binding
// id is unknown, deleted, not yet holding the cluster's keys, or the token does not verify. An id that
// names no usable binding is still put through a verification against a decoy key set, so the work done
// (and so the time taken) does not depend on the binding's state either. The specific reason is logged
// server-side only.
//
// Nothing here logs the token or the JWT.

import { and, eq, sql } from "drizzle-orm";
import { applyRefreshOutcome } from "@/lib/alerts/gitops-credential-alerts";
import { NextResponse } from "next/server";
import { z } from "zod";
import { getServiceDb } from "@/lib/db";
import { gitopsCredentialBindings } from "@/lib/db/schema";
import { botProviderFor, botReadTokenForOrg } from "@/lib/git/bot-token/mint";
import { githubReadTokenForOrg } from "@/lib/git/runtime-token";
import { GITHUB_TOKEN_USERNAME } from "@/lib/gitops/credential-binding";
import {
	type IssuerJwksFetcher,
	JWKS_REREAD_WINDOW_MS,
	type SaJwtBinding,
	readIssuerJwks,
	verifyServiceAccountJwt,
} from "@/lib/gitops/sa-jwt";
import { log } from "@/lib/observability/log";
import { checkRateLimit } from "@/lib/rate-limit";

/** Mints one binding may ask for per window: a startup burst over every repo, then ~2 per repo per hour. */
const MINTS_PER_WINDOW = 120;
/** The rate-limit window. */
const WINDOW_MS = 60 * 60 * 1000;
/** Seconds a refresher waits after a retryable answer that names no wait of its own. */
const DEFAULT_RETRY_AFTER_SECONDS = 60;
/**
 * Seconds a refresher waits after `unauthorized`. Long enough that a deleted binding's leftover
 * refresher costs little; short enough that one started before the deploy recorded the cluster's keys
 * renews well inside its token's hour.
 */
const UNAUTHORIZED_RETRY_AFTER_SECONDS = 300;

/**
 * A binding no token verifies against: a public key whose private half was discarded, under an issuer
 * outside the discovery allowlist (so it is never re-read). Used to give an unusable binding id the
 * same verification work as a real one.
 */
const DECOY_BINDING: SaJwtBinding = {
	issuer: "https://decoy.invalid/gitops",
	audience: "https://decoy.invalid/api/gitops",
	subject: "system:serviceaccount:decoy:decoy",
	jwks: {
		keys: [
			{
				kty: "RSA",
				kid: "decoy",
				alg: "RS256",
				use: "sig",
				n: "x4ehU6tnqGllAtX6wokXumHPKNYwQBj4P0guIlJ4LczbDX2RX0mMOHSt5Ctc_kakrWwlz78xxLOGK69oh4AwN3w9RIgd_5KtBZzuVEYHoBE1r18w0PxwiZ_eCcTvwK8FZLYBhoFKj5bomG9BMe_Oej2119E_Objj2O5wEf3QUPDr9hSnoR6T4jD1XjQwSLc-e6no5XGwrnkCaEVAPW35l1DwBfsA1sod2tUbWxegDsRC1cJ9suvvpD8Nam8vSXhfKh4fHBigyN506YCGBi4NiiYJtN21WL_fPvb-x7A432ZzryFj9LpHkFnQ_fm-8DZKfoH-EuuLaP79YPqAlmSSnQ",
				e: "AQAB",
			},
		],
	},
};

/** The one answer for every refusal before the caller is authenticated. See the file header. */
function unauthorized(): NextResponse {
	return refuse(401, "unauthorized", true, UNAUTHORIZED_RETRY_AFTER_SECONDS);
}

/** Never re-reads keys: the decoy's verification must not reach the network. */
const noJwksFetch: IssuerJwksFetcher = async () => null;

/** The request body. */
const tokenRequestSchema = z.object({
	binding_id: z.uuid(),
	repo: z.string().trim().min(1).max(2048),
});

/** A refusal: a typed `code`, whether retrying soon can help, and an optional wait. */
function refuse(
	status: number,
	code: string,
	retryable: boolean,
	retryAfterSeconds?: number,
): NextResponse {
	const body: { code: string; retryable: boolean; retry_after?: number } = { code, retryable };
	const headers = new Headers();
	if (retryAfterSeconds !== undefined) {
		body.retry_after = retryAfterSeconds;
		headers.set("Retry-After", String(retryAfterSeconds));
	}
	return NextResponse.json(body, { status, headers });
}

/** The bearer token of `req`, or null when there is none. */
function bearer(req: Request): string | null {
	const header = req.headers.get("authorization") ?? "";
	const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
	return match?.[1] ?? null;
}

/**
 * Records the outcome of a refresh on the binding: success clears the error, a refusal records it.
 * "GitOps credential needs attention" follows the record (lib/alerts/gitops-credential-alerts.ts): a
 * success resolves it, and a refusal raises it only when it CHANGES the recorded error — the write is
 * conditional on that, so a refresher repeating one refusal every few minutes raises once.
 */
async function recordRefresh(bindingId: string, error: string | null): Promise<void> {
	const changed = await getServiceDb()
		.update(gitopsCredentialBindings)
		.set(
			error === null
				? { last_refresh_at: sql`now()`, last_refresh_error: null }
				: { last_refresh_error: error },
		)
		.where(
			error === null
				? eq(gitopsCredentialBindings.id, bindingId)
				: and(
						eq(gitopsCredentialBindings.id, bindingId),
						sql`${gitopsCredentialBindings.last_refresh_error} IS DISTINCT FROM ${error}`,
					),
		)
		.returning({ org_id: gitopsCredentialBindings.org_id, environment_id: gitopsCredentialBindings.environment_id });
	for (const row of changed) applyRefreshOutcome({ orgId: row.org_id, environmentId: row.environment_id, error });
}

/**
 * Answers a GitLab or Bitbucket repo from the org's bot credential (#9434), recording the outcome on the
 * binding as the GitHub path does.
 */
async function answerBotMint(bindingId: string, orgId: string, repo: string): Promise<NextResponse> {
	const minted = await botReadTokenForOrg(orgId, repo);
	if (minted.kind === "token") {
		await recordRefresh(bindingId, null);
		return NextResponse.json({
			token: minted.token,
			expires_at: minted.expiresAt.toISOString(),
			username: minted.username,
		});
	}
	if (minted.kind === "not_connected") {
		await recordRefresh(bindingId, "bot_not_connected");
		return refuse(403, "bot_not_connected", false);
	}
	log.warn("gitops-token: the bot credential minted no token", { binding_id: bindingId, reason: minted.reason });
	switch (minted.reason) {
		case "unavailable":
			await recordRefresh(bindingId, "mint_unavailable");
			return refuse(503, "mint_unavailable", true, DEFAULT_RETRY_AFTER_SECONDS);
		case "revoked":
			await recordRefresh(bindingId, "bot_credential_revoked");
			return refuse(403, "bot_credential_revoked", false);
		case "scope_refused":
			await recordRefresh(bindingId, "bot_scope_refused");
			return refuse(403, "bot_scope_refused", false);
		case "refused":
			await recordRefresh(bindingId, "bot_credential_refused");
			return refuse(403, "bot_credential_refused", false);
		default:
			await recordRefresh(bindingId, "mint_failed");
			return refuse(502, "mint_failed", false);
	}
}

/** Mints a fresh read-only token for one bound repo. See the file header. */
export async function POST(req: Request) {
	const jwt = bearer(req);
	if (jwt === null) return unauthorized();

	let raw: unknown;
	try {
		raw = await req.json();
	} catch {
		return refuse(400, "invalid_request", false);
	}
	const parsed = tokenRequestSchema.safeParse(raw);
	if (!parsed.success) return refuse(400, "invalid_request", false);
	const { binding_id: bindingId, repo } = parsed.data;

	try {
		const db = getServiceDb();
		const [binding] = await db
			.select({
				id: gitopsCredentialBindings.id,
				org_id: gitopsCredentialBindings.org_id,
				issuer: gitopsCredentialBindings.issuer,
				subject: gitopsCredentialBindings.subject,
				audience: gitopsCredentialBindings.audience,
				jwks: gitopsCredentialBindings.jwks,
				repos: gitopsCredentialBindings.repos,
			})
			.from(gitopsCredentialBindings)
			.where(eq(gitopsCredentialBindings.id, bindingId))
			.limit(1);
		// Unknown (or deleted with its environment), or registered but the deploy has not reported the
		// cluster's keys yet: indistinguishable from a token that does not verify (see the file header).
		if (!binding || binding.issuer === null || binding.jwks === null) {
			await verifyServiceAccountJwt(jwt, DECOY_BINDING, noJwksFetch);
			// Logged server-side only (the caller still gets the one answer), and only the binding id the
			// request named — a UUID — so the next refusal of this kind says which it was.
			log.warn("gitops-token: refused a refresher token", {
				binding_id: bindingId,
				code: binding ? "keys_not_recorded" : "binding_unknown",
			});
			return unauthorized();
		}

		// A discovery re-read is an outbound request an unauthenticated caller can trigger (a token with an
		// unknown `kid`), so it is limited per binding independently of whether the re-read succeeds. The
		// limit is the ONLY thing that holds a re-read back (#10045): a binding whose recorded keys miss
		// the token's `kid` — whenever and however they were recorded — re-reads on the next call the limit
		// admits. Each outcome is logged with the binding id only, so a refusal that keeps recurring says
		// which step it is stuck at.
		const fetchJwks: IssuerJwksFetcher = async (issuer) => {
			const allowed = await checkRateLimit(`gitops-jwks:${binding.id}`, 1, JWKS_REREAD_WINDOW_MS);
			if (!allowed.ok) {
				log.info("gitops-token: an issuer re-read was held back by the per-binding limit", { binding_id: binding.id });
				return null;
			}
			const read = await readIssuerJwks(issuer);
			if (!read.ok) {
				log.warn("gitops-token: the issuer's keys could not be re-read", {
					binding_id: binding.id,
					reason: read.reason,
					status: read.status,
				});
				return null;
			}
			return read.jwks;
		};
		const verdict = await verifyServiceAccountJwt(
			jwt,
			{
				issuer: binding.issuer,
				audience: binding.audience,
				subject: binding.subject,
				jwks: binding.jwks,
			},
			fetchJwks,
		);
		// The deploy's keys unchanged and the issuer's set replaced whole by the one just read: a key the
		// issuer no longer publishes stops verifying, and no deploy key is ever removed here.
		if (verdict.refreshedJwks !== null) {
			log.info("gitops-token: recorded the issuer's re-read keys", {
				binding_id: binding.id,
				issuer_keys: verdict.refreshedJwks.issuer_keys?.length ?? 0,
				verified: verdict.ok,
			});
			await db
				.update(gitopsCredentialBindings)
				.set({ jwks: verdict.refreshedJwks, jwks_fetched_at: sql`now()` })
				.where(eq(gitopsCredentialBindings.id, binding.id));
		}
		if (!verdict.ok) {
			log.warn("gitops-token: refused a refresher token", {
				binding_id: binding.id,
				code: verdict.code,
				message: verdict.message,
			});
			// Not recorded on the binding: the caller is unauthenticated, and its refusal must not be able
			// to write the environment's status.
			return unauthorized();
		}

		const limit = await checkRateLimit(`gitops-token:${binding.id}`, MINTS_PER_WINDOW, WINDOW_MS);
		if (!limit.ok) return refuse(429, "rate_limited", true, DEFAULT_RETRY_AFTER_SECONDS);

		if (!binding.repos.includes(repo)) {
			await recordRefresh(binding.id, "repo_not_bound");
			return refuse(403, "repo_not_bound", false);
		}

		if (botProviderFor(repo) !== null) return await answerBotMint(binding.id, binding.org_id, repo);

		const minted = await githubReadTokenForOrg(binding.org_id, repo);
		if (minted.kind === "token") {
			await recordRefresh(binding.id, null);
			return NextResponse.json({
				token: minted.token,
				expires_at: minted.expiresAt.toISOString(),
				username: GITHUB_TOKEN_USERNAME,
			});
		}
		if (minted.kind === "not_installed") {
			await recordRefresh(binding.id, "repo_not_installed");
			return refuse(403, "repo_not_installed", false);
		}
		log.warn("gitops-token: the GitHub App minted no token", {
			binding_id: binding.id,
			reason: minted.reason,
			message: minted.message,
		});
		switch (minted.reason) {
			case "rate_limited":
			case "unavailable":
				await recordRefresh(binding.id, "mint_unavailable");
				return refuse(503, "mint_unavailable", true, DEFAULT_RETRY_AFTER_SECONDS);
			case "permission_denied":
			case "not_found":
				await recordRefresh(binding.id, "installation_refused");
				return refuse(403, "installation_refused", false);
			default:
				await recordRefresh(binding.id, "mint_failed");
				return refuse(502, "mint_failed", false);
		}
	} catch (err: unknown) {
		log.error("gitops-token: mint failed", { binding_id: bindingId, err });
		return refuse(503, "mint_unavailable", true, DEFAULT_RETRY_AFTER_SECONDS);
	}
}
