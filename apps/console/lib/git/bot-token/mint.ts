// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The read-only token an org's bot credential gives one GitLab or Bitbucket repository (#9434). The
// GitLab and Bitbucket counterpart of `githubReadTokenForOrg` (lib/git/runtime-token.ts), and called
// from the same two places: the runner's per-job `git-token` route, and the in-cluster ArgoCD
// refresher's `gitops/credentials/token` route.
//
// GITLAB. The org's group or project access token, or its dedicated bot user's personal access
// token, is served as it is, and rotated here when it is due (the personal one through
// `POST /personal_access_tokens/self/rotate`). A token is due `GITLAB_ROTATE_EVERY_MS` after its last rotation; it is served with an
// `expires_at` of that moment (or the token's own expiry, if sooner), so each refresher comes back to
// renew before it, and the first to come back inside `GITLAB_ROTATE_LEAD_MS` of it rotates. Rotation
// revokes the previous token at once; every refresher sharing the credential is due at the same
// moment, so they pick up the new one within minutes of each other.
//
// The rotation runs inside a transaction holding the credential's advisory lock, so two concurrent
// mints never rotate the same token twice — a second rotation with an already-rotated token would make
// GitLab revoke the whole family. The lock is an ADVISORY one, not the row's, for one reason: the new
// token must be stored the moment GitLab returns it. GitLab has already revoked the previous token by
// then, so a token held only in an open transaction is lost if that transaction then fails to commit
// (a timeout, a dropped connection) — and with it the credential. So the new token is written at once,
// on its own autocommitted statement (retried), while the advisory lock is still held; the row lock
// would have blocked that statement behind the transaction holding it. A second mint TRIES the lock
// and, while it is held, waits outside any transaction and tries again; once it gets the lock it reads
// the row, so it sees the stored token and does not rotate.
//
// BITBUCKET. Each call mints a fresh two-hour token from the org's OAuth consumer. Its scopes are
// checked on every mint: a consumer whose permissions were widened after it was saved is refused.
//
// Nothing here logs a token.

import { eq, sql } from "drizzle-orm";
import { getServiceDb } from "@/lib/db";
import { type GitBotCredentialStatus, gitBotCredentials } from "@/lib/db/schema";
import { decryptSecret, encryptSecret } from "@/lib/crypto/secrets";
import { configuredGitProviderHosts } from "@/lib/git/configured-hosts";
import { resolveGitProvider } from "@/lib/git/provider-host";
import { log } from "@/lib/observability/log";
import { BITBUCKET_TOKEN_USERNAME, bitbucketScopeProblem, mintBitbucketToken } from "./bitbucket";
import {
	type FetchLike,
	GITLAB_TOKEN_USERNAME,
	type GitlabTokenOwner,
	gitlabExpiryDate,
	gitlabOwnerFor,
	gitlabScopeProblem,
	rotateGitlabToken,
} from "./gitlab";
import { repoPathSegments } from "./repo-path";
import { findCoveringCredential } from "./store";

/** How often the console rotates a GitLab bot token. */
export const GITLAB_ROTATE_EVERY_MS = 24 * 60 * 60 * 1000;
/**
 * How long before a GitLab token is due the console rotates it. Longer than the refresher's own lead
 * (20 minutes, apps/runner/internal/agent/git_repo_token.go), so the refresher's renewal is the request
 * that rotates.
 */
export const GITLAB_ROTATE_LEAD_MS = 60 * 60 * 1000;
/**
 * When a due rotation fails for a reason that may pass, the current token is still served if it is
 * valid for longer than this, with an `expires_at` this far ahead, so the refresher retries soon.
 */
export const GITLAB_RETRY_SERVE_MS = 30 * 60 * 1000;

/** Why a covered repository got no token. */
export type BotMintFailureReason =
	/** The provider refused the credential itself (revoked, expired, deleted consumer). */
	| "revoked"
	/** The credential holds more than read access, or lost a scope it needs. */
	| "scope_refused"
	/** The provider refused the request for another reason only a person can fix. */
	| "refused"
	/** The provider did not answer; retrying later may work. */
	| "unavailable"
	| "failed";

/** What the bot credential answered for one repository. */
export type BotTokenOutcome =
	/** No bot credential of the org covers the repository (or it is not a GitLab/Bitbucket repo). */
	| { kind: "not_connected" }
	| { kind: "token"; token: string; username: string; expiresAt: Date }
	| { kind: "failed"; reason: BotMintFailureReason; message: string };

/** Options a test passes. */
export interface BotMintOptions {
	now?: Date;
	fetchImpl?: FetchLike;
}

/** How many times a mint tries for a credential's lock before answering `unavailable`. */
export const GITLAB_LOCK_ATTEMPTS = 5;
/** How long a mint waits between those tries. GitLab's rotate answers in well under a second. */
export const GITLAB_LOCK_RETRY_MS = 400;

/** Resolves after `ms`. */
function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

/** How many times the console tries to store a token GitLab has just rotated before giving up. */
export const GITLAB_STORE_ATTEMPTS = 3;

/** The advisory-lock key of credential `id`: one per credential, in the console's own namespace. */
function rotationLockKey(id: string) {
	return sql`hashtextextended(${`git_bot_credential:${id}`}, 0)`;
}

/** The fields a successful rotation stores on the credential. */
interface RotatedWrite {
	token: string;
	tokenId: string;
	expiresAt: Date;
	now: Date;
	scopeProblem: string | null;
}

/**
 * Stores the token GitLab has just rotated to, on its own statement and outside any transaction, so it
 * is durable before anything else can fail. Retried: the previous token is already revoked, and this
 * one is the only copy. Answers whether it was stored.
 */
async function storeRotatedToken(id: string, w: RotatedWrite): Promise<boolean> {
	// Stored even when its scopes are now wrong: it is the only copy. It is never served: the credential
	// is marked `revoked` in the same write, so the next request (which would find the token freshly
	// rotated and not yet due) refuses too, until a person replaces it.
	const status: GitBotCredentialStatus = w.scopeProblem === null ? "active" : "revoked";
	for (let attempt = 1; attempt <= GITLAB_STORE_ATTEMPTS; attempt++) {
		try {
			await getServiceDb()
				.update(gitBotCredentials)
				.set({
					secret: encryptSecret({ token: w.token }),
					token_id: w.tokenId,
					token_expires_at: w.expiresAt,
					rotated_at: w.now,
					last_used_at: w.now,
					last_error: w.scopeProblem,
					status,
					updated_at: sql`now()`,
				})
				.where(eq(gitBotCredentials.id, id));
			return true;
		} catch (error) {
			log.warn("bot-token: storing the rotated GitLab token failed", { credential_id: id, attempt, error: String(error) });
		}
	}
	log.error("bot-token: the rotated GitLab token was not stored; the credential must be replaced", { credential_id: id });
	return false;
}

/** Records a failure (and, when `revoked`, the credential's state) on the credential. */
async function recordFailure(credentialId: string, message: string, revoked: boolean): Promise<void> {
	const status: GitBotCredentialStatus = revoked ? "revoked" : "active";
	await getServiceDb()
		.update(gitBotCredentials)
		.set(revoked ? { last_error: message, status, updated_at: sql`now()` } : { last_error: message, updated_at: sql`now()` })
		.where(eq(gitBotCredentials.id, credentialId));
}

/** Whether `repoUrl` is a GitLab or Bitbucket repository some bot credential could cover. */
export function botProviderFor(repoUrl: string): { provider: "gitlab" | "bitbucket"; host: string } | null {
	const resolved = resolveGitProvider(repoUrl, configuredGitProviderHosts());
	if (!resolved.ok) return null;
	if (resolved.provider !== "gitlab" && resolved.provider !== "bitbucket") return null;
	return { provider: resolved.provider, host: resolved.host.toLowerCase() };
}

/**
 * Whether one of `orgId`'s ACTIVE bot credentials covers `repoUrl`. Used where a route decides whether
 * a repository may be renewed in-cluster at all, before any token is minted.
 */
export async function botCredentialCovers(orgId: string, repoUrl: string): Promise<boolean> {
	const target = botProviderFor(repoUrl);
	const segments = repoPathSegments(repoUrl);
	if (target === null || segments === null) return false;
	const credential = await findCoveringCredential(orgId, target.provider, target.host, segments);
	return credential?.status === "active";
}

/**
 * The read token `orgId`'s bot credential gives the GitLab or Bitbucket repository `repoUrl`. See
 * {@link BotTokenOutcome} for the three answers and the file header for how each provider mints.
 */
export async function botReadTokenForOrg(orgId: string, repoUrl: string, opts: BotMintOptions = {}): Promise<BotTokenOutcome> {
	const target = botProviderFor(repoUrl);
	const segments = repoPathSegments(repoUrl);
	if (target === null || segments === null) return { kind: "not_connected" };
	const credential = await findCoveringCredential(orgId, target.provider, target.host, segments);
	if (credential === null) return { kind: "not_connected" };
	if (credential.status === "revoked") {
		return {
			kind: "failed",
			reason: "revoked",
			message: `The ${target.provider === "gitlab" ? "GitLab" : "Bitbucket"} bot credential for ${credential.namespace} was refused and must be replaced.`,
		};
	}
	return target.provider === "gitlab"
		? gitlabToken(credential.id, credential.namespace, gitlabOwnerFor(credential.kind), opts)
		: bitbucketToken(credential.id, opts);
}

/** A failure the GitLab mint records on the credential after its transaction. */
interface GitlabFailure {
	reason: BotMintFailureReason;
	message: string;
	/** True when GitLab refused the token itself: the credential is marked revoked. */
	revoked: boolean;
}

/** What the GitLab transaction decided: the answer, and a failure to record (when there is one). */
interface GitlabDecision {
	outcome: BotTokenOutcome;
	failure: GitlabFailure | null;
}

/** Maps a failed rotation to the mint's reason. */
function rotationFailureReason(reason: "revoked" | "forbidden" | "not_found" | "unavailable" | "failed"): BotMintFailureReason {
	if (reason === "revoked") return "revoked";
	if (reason === "unavailable") return "unavailable";
	if (reason === "forbidden" || reason === "not_found") return "refused";
	return "failed";
}

/** Serves (and when due, rotates) the GitLab token of credential `id`. See the file header. */
async function gitlabToken(
	id: string,
	namespace: string,
	owner: GitlabTokenOwner,
	opts: BotMintOptions,
): Promise<BotTokenOutcome> {
	const now = opts.now ?? new Date();
	let decision: GitlabDecision | null = null;
	for (let attempt = 1; attempt <= GITLAB_LOCK_ATTEMPTS && decision === null; attempt++) {
		if (attempt > 1) await sleep(GITLAB_LOCK_RETRY_MS);
		decision = await gitlabDecision(id, namespace, owner, now, opts);
	}
	if (decision === null) {
		// Another mint held the credential throughout: it is rotating, and its token is what to serve.
		return {
			kind: "failed",
			reason: "unavailable",
			message: "The GitLab bot token is being rotated by another request. Try again in a minute.",
		};
	}
	if (decision.failure !== null) {
		log.warn("bot-token: the GitLab token was not rotated", { credential_id: id, reason: decision.failure.reason });
		await recordFailure(id, decision.failure.message, decision.failure.revoked);
	}
	return decision.outcome;
}

/**
 * One try at serving (and rotating) credential `id`'s token under its advisory lock; null when another
 * mint holds the lock. A waiting mint does not hold a connection while it waits, so a burst of mints
 * cannot take every connection the holder needs to store what it rotated.
 */
async function gitlabDecision(
	id: string,
	namespace: string,
	owner: GitlabTokenOwner,
	now: Date,
	opts: BotMintOptions,
): Promise<GitlabDecision | null> {
	const gitlabBaseUrl = configuredGitProviderHosts().gitlabBaseUrl;
	return getServiceDb().transaction(async (tx): Promise<GitlabDecision | null> => {
		// Serialises every mint of this credential until the transaction ends (see the file header).
		const lock = await tx.execute<{ locked: boolean }>(sql`select pg_try_advisory_xact_lock(${rotationLockKey(id)}) as locked`);
		if (!lock[0]?.locked) return null;
		const [row] = await tx
			.select({
				secret: gitBotCredentials.secret,
				token_expires_at: gitBotCredentials.token_expires_at,
				rotated_at: gitBotCredentials.rotated_at,
				status: gitBotCredentials.status,
			})
			.from(gitBotCredentials)
			.where(eq(gitBotCredentials.id, id))
			.limit(1);
		if (!row || row.status !== "active") return { outcome: { kind: "not_connected" }, failure: null };
		const current = decryptSecret(row.secret).token ?? "";
		const tokenExpiry = row.token_expires_at?.getTime() ?? now.getTime();
		const due = Math.min((row.rotated_at?.getTime() ?? 0) + GITLAB_ROTATE_EVERY_MS, tokenExpiry);
		if (current && now.getTime() < due - GITLAB_ROTATE_LEAD_MS) {
			await tx
				.update(gitBotCredentials)
				.set({ last_used_at: now, last_error: null })
				.where(eq(gitBotCredentials.id, id));
			return {
				outcome: { kind: "token", token: current, username: GITLAB_TOKEN_USERNAME, expiresAt: new Date(due) },
				failure: null,
			};
		}

		const rotated = await rotateGitlabToken(
			{ gitlabBaseUrl, owner, path: namespace, token: current, expiresOn: gitlabExpiryDate(now) },
			opts.fetchImpl,
		);
		if (rotated.ok) {
			const scopeProblem = gitlabScopeProblem(rotated.value.scopes);
			// Written NOW, outside this transaction, before anything else here can fail.
			await storeRotatedToken(id, {
				token: rotated.value.token,
				tokenId: rotated.value.tokenId,
				expiresAt: rotated.value.expiresAt,
				now,
				scopeProblem,
			});
			if (scopeProblem !== null) {
				return { outcome: { kind: "failed", reason: "scope_refused", message: scopeProblem }, failure: null };
			}
			const nextDue = Math.min(now.getTime() + GITLAB_ROTATE_EVERY_MS, rotated.value.expiresAt.getTime());
			return {
				outcome: { kind: "token", token: rotated.value.token, username: GITLAB_TOKEN_USERNAME, expiresAt: new Date(nextDue) },
				failure: null,
			};
		}

		// The rotation failed. A reason that may pass leaves the current token in service while it lasts.
		const failure: GitlabFailure = {
			reason: rotationFailureReason(rotated.reason),
			message: rotated.message,
			revoked: rotated.reason === "revoked",
		};
		if (rotated.reason === "unavailable" && current && tokenExpiry - now.getTime() > GITLAB_RETRY_SERVE_MS) {
			return {
				outcome: {
					kind: "token",
					token: current,
					username: GITLAB_TOKEN_USERNAME,
					expiresAt: new Date(now.getTime() + GITLAB_RETRY_SERVE_MS),
				},
				failure,
			};
		}
		return { outcome: { kind: "failed", reason: failure.reason, message: failure.message }, failure };
	});
}

/** Mints a Bitbucket token from credential `id`'s consumer. */
async function bitbucketToken(id: string, opts: BotMintOptions): Promise<BotTokenOutcome> {
	const db = getServiceDb();
	const [row] = await db
		.select({ client_id: gitBotCredentials.client_id, secret: gitBotCredentials.secret })
		.from(gitBotCredentials)
		.where(eq(gitBotCredentials.id, id))
		.limit(1);
	if (!row || !row.client_id) return { kind: "not_connected" };
	const clientSecret = decryptSecret(row.secret).client_secret ?? "";
	const minted = await mintBitbucketToken({ clientId: row.client_id, clientSecret, now: opts.now }, opts.fetchImpl);
	if (!minted.ok) {
		const reason: BotMintFailureReason =
			minted.reason === "revoked" ? "revoked" : minted.reason === "unavailable" ? "unavailable" : "failed";
		log.warn("bot-token: Bitbucket minted no token", { credential_id: id, reason });
		await recordFailure(id, minted.message, minted.reason === "revoked");
		return { kind: "failed", reason, message: minted.message };
	}
	const scopeProblem = bitbucketScopeProblem(minted.value.scopes);
	if (scopeProblem !== null) {
		await recordFailure(id, scopeProblem, false);
		return { kind: "failed", reason: "scope_refused", message: scopeProblem };
	}
	await db
		.update(gitBotCredentials)
		.set({ last_used_at: opts.now ?? new Date(), last_error: null })
		.where(eq(gitBotCredentials.id, id));
	return { kind: "token", token: minted.value.token, username: BITBUCKET_TOKEN_USERNAME, expiresAt: minted.value.expiresAt };
}
