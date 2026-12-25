// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The one door to `git_bot_credentials` (#9434). The table is service-role only, so every function
// here takes the org it acts for and filters on it; the server actions that call the writers have
// already authorized the person (`manage_connectors`). Nothing returned from here to a page carries
// the secret.
//
// SAVING VERIFIES BY USING THE CREDENTIAL. A GitLab token is rotated at once, which proves it is
// valid, belongs to the group or project named and may rotate itself — and replaces the copy the
// person pasted, so the only live copy is the console's. A bot user's personal access token is first
// read without changing it (its scopes), and its account checked through the saving person's own
// GitLab link (./gitlab.ts, checkGitlabBotAccount): not their own account, not an administrator, and
// Reporter or Developer in the namespace — never Maintainer or Owner. Only then is it rotated. A Bitbucket consumer mints a token, which
// proves its key and secret, and that token must be able to see a private repository of the workspace
// named, which only a member can (./bitbucket.ts). Either way the scopes are checked against exactly
// what ArgoCD needs, and a wider credential is refused.
//
// REMOVING OR REPLACING A GITLAB CREDENTIAL REVOKES ITS TOKEN. The console holds the only copy of a
// GitLab bot token, so it is the only one who can revoke it; it does so, best effort, when the row is
// deleted (by a person, or by the org's purge) or overwritten by a new save. A revoke that fails is
// logged and does not fail the remove: the token then lapses at its expiry, at most
// GITLAB_TOKEN_LIFETIME_DAYS. A Bitbucket consumer has no API to revoke it; it is deleted in Bitbucket.

import { and, eq, sql } from "drizzle-orm";
import { getServiceDb } from "@/lib/db";
import { log } from "@/lib/observability/log";
import {
	type GitBotCredentialStatus,
	type GitBotTokenKind,
	type GitProvider,
	gitBotCredentials,
} from "@/lib/db/schema";
import { decryptSecret, encryptSecret } from "@/lib/crypto/secrets";
import type { EncryptedSecret } from "@/types/jsonb.types";
import { configuredGitProviderHosts } from "@/lib/git/configured-hosts";
import { bitbucketScopeProblem, checkBitbucketWorkspace, mintBitbucketToken } from "./bitbucket";
import {
	type FetchLike,
	type GitlabTokenOwner,
	checkGitlabBotAccount,
	gitlabExpiryDate,
	gitlabKindFor,
	gitlabScopeProblem,
	inspectGitlabTokenSelf,
	revokeGitlabTokenSelf,
	rotateGitlabToken,
} from "./gitlab";
import { namespaceCovers, normalizeNamespace } from "./repo-path";

/** Bitbucket Cloud's one host. */
export const BITBUCKET_HOST = "bitbucket.org";

/** What the console shows about one bot credential. Never the secret. */
export interface GitBotCredentialSummary {
	id: string;
	provider: "gitlab" | "bitbucket";
	host: string;
	namespace: string;
	kind: GitBotTokenKind;
	/** The Bitbucket consumer key; null for GitLab. */
	clientId: string | null;
	status: GitBotCredentialStatus;
	lastError: string | null;
	/** GitLab: when the current token stops working, at the latest (ISO). */
	tokenExpiresAt: string | null;
	/** GitLab: when the console last rotated the token (ISO). */
	rotatedAt: string | null;
	/** When a token was last minted from it (ISO). */
	lastUsedAt: string | null;
	createdAt: string;
}

/** A save refused, with the form field it is about (or none). The message is shown verbatim. */
export interface GitBotSaveRefusal {
	ok: false;
	field: "namespace" | "token" | "clientId" | "clientSecret" | null;
	message: string;
}

/** The answer of a save. `replaced` is true when it overwrote the org's credential for the same namespace. */
export type GitBotSaveResult = { ok: true; credential: GitBotCredentialSummary; replaced: boolean } | GitBotSaveRefusal;

/** The hostname of the configured GitLab, lowercased; null when its base URL does not parse. */
export function configuredGitlabHost(): string | null {
	try {
		return new URL(configuredGitProviderHosts().gitlabBaseUrl).hostname.toLowerCase() || null;
	} catch {
		return null;
	}
}

/** The columns every summary is built from. */
const SUMMARY_COLUMNS = {
	id: gitBotCredentials.id,
	provider: gitBotCredentials.provider,
	host: gitBotCredentials.host,
	namespace: gitBotCredentials.namespace,
	token_kind: gitBotCredentials.token_kind,
	client_id: gitBotCredentials.client_id,
	status: gitBotCredentials.status,
	last_error: gitBotCredentials.last_error,
	token_expires_at: gitBotCredentials.token_expires_at,
	rotated_at: gitBotCredentials.rotated_at,
	last_used_at: gitBotCredentials.last_used_at,
	created_at: gitBotCredentials.created_at,
};

/** One summary row, as selected with {@link SUMMARY_COLUMNS}. */
interface SummaryRow {
	id: string;
	provider: GitProvider;
	host: string;
	namespace: string;
	token_kind: GitBotTokenKind;
	client_id: string | null;
	status: GitBotCredentialStatus;
	last_error: string | null;
	token_expires_at: Date | null;
	rotated_at: Date | null;
	last_used_at: Date | null;
	created_at: Date;
}

/** Builds the page's summary from a row. A GitHub row cannot exist (a check constraint refuses it). */
function toSummary(row: SummaryRow): GitBotCredentialSummary {
	return {
		id: row.id,
		provider: row.provider === "bitbucket" ? "bitbucket" : "gitlab",
		host: row.host,
		namespace: row.namespace,
		kind: row.token_kind,
		clientId: row.client_id,
		status: row.status,
		lastError: row.last_error,
		tokenExpiresAt: row.token_expires_at?.toISOString() ?? null,
		rotatedAt: row.rotated_at?.toISOString() ?? null,
		lastUsedAt: row.last_used_at?.toISOString() ?? null,
		createdAt: row.created_at.toISOString(),
	};
}

/** The org's bot credentials, oldest first. */
export async function listGitBotCredentials(orgId: string): Promise<GitBotCredentialSummary[]> {
	const rows = await getServiceDb()
		.select(SUMMARY_COLUMNS)
		.from(gitBotCredentials)
		.where(eq(gitBotCredentials.org_id, orgId))
		.orderBy(gitBotCredentials.created_at);
	return rows.map(toSummary);
}

/** The fields of a row the upsert writes, beyond the key. */
interface CredentialWrite {
	orgId: string;
	userId: string;
	provider: "gitlab" | "bitbucket";
	host: string;
	namespace: string;
	kind: GitBotTokenKind;
	clientId: string | null;
	secret: Record<string, string>;
	tokenId: string | null;
	tokenExpiresAt: Date | null;
	rotatedAt: Date | null;
}

/** Inserts the credential, or replaces the org's one for the same provider, host and namespace. */
async function upsertCredential(w: CredentialWrite): Promise<GitBotCredentialSummary> {
	const sealed = encryptSecret(w.secret);
	const active: GitBotCredentialStatus = "active";
	const values = {
		token_kind: w.kind,
		client_id: w.clientId,
		secret: sealed,
		token_id: w.tokenId,
		token_expires_at: w.tokenExpiresAt,
		rotated_at: w.rotatedAt,
		status: active,
		last_error: null,
		created_by: w.userId,
	};
	const [row] = await getServiceDb()
		.insert(gitBotCredentials)
		.values({ org_id: w.orgId, provider: w.provider, host: w.host, namespace: w.namespace, ...values })
		.onConflictDoUpdate({
			target: [gitBotCredentials.org_id, gitBotCredentials.provider, gitBotCredentials.host, gitBotCredentials.namespace],
			set: { ...values, updated_at: sql`now()` },
		})
		.returning(SUMMARY_COLUMNS);
	return toSummary(row);
}

/**
 * The checks a bot user's personal access token passes before it is rotated: GitLab must describe it
 * as a personal access token with exactly the two scopes, and its account must look like a dedicated
 * bot for `namespace` (see ./gitlab.ts). Nothing here changes the token, so every refusal says the
 * pasted token still works. Null when it passes.
 */
async function botUserPreflight(
	input: { gitlabBaseUrl: string; token: string; namespace: string; checkerToken: string | null },
	fetchImpl: FetchLike,
): Promise<GitBotSaveRefusal | null> {
	const self = await inspectGitlabTokenSelf({ gitlabBaseUrl: input.gitlabBaseUrl, token: input.token }, fetchImpl);
	if (!self.ok) return { ok: false, field: "token", message: self.message };
	const scopeProblem = gitlabScopeProblem(self.value.scopes);
	if (scopeProblem !== null) {
		return { ok: false, field: "token", message: `${scopeProblem} Alethia did not change the token; revoke it in GitLab.` };
	}
	if (input.checkerToken === null) {
		return {
			ok: false,
			field: null,
			message: `Connect your own GitLab account on this page first. Alethia uses it once, to check the bot account's role in ${input.namespace}.`,
		};
	}
	const account = await checkGitlabBotAccount(
		{ gitlabBaseUrl: input.gitlabBaseUrl, checkerToken: input.checkerToken, botUserId: self.value.userId, path: input.namespace },
		fetchImpl,
	);
	if (!account.ok) {
		const fieldName = account.reason === "not_found" ? "namespace" : account.reason === "refused" ? "token" : null;
		return { ok: false, field: fieldName, message: account.message };
	}
	return null;
}

/**
 * Saves a GitLab group or project access token for `path`, or a dedicated bot user's personal access
 * token (`owner: "user"`). A personal token passes {@link botUserPreflight} first, which needs the
 * saving person's own GitLab token (`checkerToken`). The token is then rotated (see the file header);
 * a token whose rotated replacement has the wrong scopes is revoked again and refused.
 */
export async function saveGitlabBotCredential(
	input: {
		orgId: string;
		userId: string;
		owner: GitlabTokenOwner;
		path: string;
		token: string;
		/** The saving person's own GitLab token; read only for `owner: "user"`. */
		checkerToken?: string | null;
		now?: Date;
	},
	fetchImpl: FetchLike = fetch,
): Promise<GitBotSaveResult> {
	const namespace = normalizeNamespace("gitlab", input.path);
	if (namespace === null) {
		return { ok: false, field: "namespace", message: "Enter the group or project path as GitLab shows it, for example acme/platform." };
	}
	const host = configuredGitlabHost();
	if (host === null) return { ok: false, field: null, message: "This console has no GitLab instance configured." };
	const gitlabBaseUrl = configuredGitProviderHosts().gitlabBaseUrl;
	const token = input.token.trim();
	if (!token) return { ok: false, field: "token", message: "Paste the access token." };

	if (input.owner === "user") {
		const refused = await botUserPreflight(
			{ gitlabBaseUrl, token, namespace, checkerToken: input.checkerToken ?? null },
			fetchImpl,
		);
		if (refused !== null) return refused;
	}

	const rotated = await rotateGitlabToken(
		{ gitlabBaseUrl, owner: input.owner, path: namespace, token, expiresOn: gitlabExpiryDate(input.now ?? new Date()) },
		fetchImpl,
	);
	if (!rotated.ok) {
		return { ok: false, field: rotated.reason === "not_found" ? "namespace" : "token", message: rotated.message };
	}
	const scopeProblem = gitlabScopeProblem(rotated.value.scopes);
	if (scopeProblem !== null) {
		const revoked = await revokeGitlabTokenSelf({ gitlabBaseUrl, token: rotated.value.token }, fetchImpl);
		const after = revoked
			? "Alethia rotated it to check it and revoked the new token, so the token you pasted no longer works."
			: "Alethia rotated it to check it, so the token you pasted no longer works; revoke the token in GitLab's access token settings.";
		return { ok: false, field: "token", message: `${scopeProblem} ${after}` };
	}
	// The token this save replaces, if any: read before the upsert overwrites it, revoked after.
	const previous = await storedSecretAt(input.orgId, "gitlab", host, namespace);
	const credential = await upsertCredential({
		orgId: input.orgId,
		userId: input.userId,
		provider: "gitlab",
		host,
		namespace,
		kind: gitlabKindFor(input.owner),
		clientId: null,
		secret: { token: rotated.value.token },
		tokenId: rotated.value.tokenId,
		tokenExpiresAt: rotated.value.expiresAt,
		rotatedAt: input.now ?? new Date(),
	});
	if (previous !== null) {
		// The pasted token was rotated above, so it is revoked already; anything else is the replaced one.
		await revokeStoredGitlabTokens([{ host, secret: previous }], fetchImpl, new Set([token, rotated.value.token]));
	}
	return { ok: true, credential, replaced: previous !== null };
}

/** The sealed secret of the org's credential at `provider`/`host`/`namespace`, or null when none. */
async function storedSecretAt(
	orgId: string,
	provider: "gitlab" | "bitbucket",
	host: string,
	namespace: string,
): Promise<EncryptedSecret | null> {
	const [row] = await getServiceDb()
		.select({ secret: gitBotCredentials.secret })
		.from(gitBotCredentials)
		.where(
			and(
				eq(gitBotCredentials.org_id, orgId),
				eq(gitBotCredentials.provider, provider),
				eq(gitBotCredentials.host, host),
				eq(gitBotCredentials.namespace, namespace),
			),
		)
		.limit(1);
	return row?.secret ?? null;
}

/** A stored GitLab token to revoke: the host it was saved for, and its sealed secret. */
export interface StoredGitlabToken {
	host: string;
	secret: EncryptedSecret;
}

/**
 * Revokes, best effort, the GitLab tokens in `stored` — each credential's own token, through GitLab's
 * revoke-self endpoint. Only a token saved for the CONFIGURED GitLab host is sent, and only there: a
 * token of a host the console no longer points at is never sent to another one. A token in `skip` is
 * left alone (it is known revoked, or is the one just stored). Never throws; each result is logged with
 * no token in it. Answers how many GitLab confirmed.
 */
export async function revokeStoredGitlabTokens(
	stored: readonly StoredGitlabToken[],
	fetchImpl: FetchLike = fetch,
	skip: ReadonlySet<string> = new Set(),
): Promise<number> {
	if (stored.length === 0) return 0;
	const host = configuredGitlabHost();
	const gitlabBaseUrl = configuredGitProviderHosts().gitlabBaseUrl;
	let confirmed = 0;
	for (const entry of stored) {
		if (host === null || entry.host !== host) {
			log.warn("bot-token: a removed GitLab token was not revoked: it belongs to a GitLab host no longer configured", {
				host: entry.host,
			});
			continue;
		}
		let token = "";
		try {
			token = decryptSecret(entry.secret).token ?? "";
		} catch (error) {
			log.warn("bot-token: a removed GitLab token could not be unsealed to revoke it", { error: String(error) });
			continue;
		}
		if (!token || skip.has(token)) continue;
		if (await revokeGitlabTokenSelf({ gitlabBaseUrl, token }, fetchImpl)) {
			confirmed += 1;
			log.info("bot-token: revoked a removed GitLab bot token", { host });
		} else {
			log.warn("bot-token: GitLab did not confirm revoking a removed bot token; it lapses at its expiry", { host });
		}
	}
	return confirmed;
}

/**
 * Saves a Bitbucket OAuth consumer for `workspace`: it must mint a token, hold only Repositories: Read,
 * and see a private repository of the workspace, which proves it belongs to it.
 */
export async function saveBitbucketBotCredential(
	input: { orgId: string; userId: string; workspace: string; clientId: string; clientSecret: string },
	fetchImpl: FetchLike = fetch,
): Promise<GitBotSaveResult> {
	const namespace = normalizeNamespace("bitbucket", input.workspace);
	if (namespace === null) {
		return { ok: false, field: "namespace", message: "Enter the workspace slug as it appears in bitbucket.org/<workspace>." };
	}
	const clientId = input.clientId.trim();
	const clientSecret = input.clientSecret.trim();
	if (!clientId) return { ok: false, field: "clientId", message: "Paste the consumer key." };
	if (!clientSecret) return { ok: false, field: "clientSecret", message: "Paste the consumer secret." };

	const minted = await mintBitbucketToken({ clientId, clientSecret }, fetchImpl);
	if (!minted.ok) return { ok: false, field: minted.reason === "revoked" ? "clientSecret" : null, message: minted.message };
	const scopeProblem = bitbucketScopeProblem(minted.value.scopes);
	if (scopeProblem !== null) return { ok: false, field: "clientId", message: scopeProblem };
	const reads = await checkBitbucketWorkspace({ token: minted.value.token, workspace: namespace }, fetchImpl);
	if (!reads.ok) return { ok: false, field: reads.reason === "not_found" ? "namespace" : null, message: reads.message };

	const previous = await storedSecretAt(input.orgId, "bitbucket", BITBUCKET_HOST, namespace);
	const credential = await upsertCredential({
		orgId: input.orgId,
		userId: input.userId,
		provider: "bitbucket",
		host: BITBUCKET_HOST,
		namespace,
		kind: "bitbucket_oauth_consumer",
		clientId,
		secret: { client_secret: clientSecret },
		tokenId: null,
		tokenExpiresAt: null,
		rotatedAt: null,
	});
	return { ok: true, credential, replaced: previous !== null };
}

/** What a removal deleted: enough to name it in the Activity log. Never the secret. */
export interface RemovedGitBotCredential {
	id: string;
	provider: "gitlab" | "bitbucket";
	namespace: string;
	kind: GitBotTokenKind;
	/** GitLab: whether GitLab confirmed revoking the token. Always false for Bitbucket. */
	revoked: boolean;
}

/**
 * Deletes one of the org's bot credentials and, for GitLab, revokes its token (best effort; see the
 * file header). Answers what was deleted, or null when no such credential exists. A Bitbucket token
 * already served stays valid until it expires (two hours); delete the consumer in Bitbucket to stop
 * new ones.
 */
export async function deleteGitBotCredential(
	orgId: string,
	id: string,
	fetchImpl: FetchLike = fetch,
): Promise<RemovedGitBotCredential | null> {
	const [removed] = await getServiceDb()
		.delete(gitBotCredentials)
		.where(and(eq(gitBotCredentials.org_id, orgId), eq(gitBotCredentials.id, id)))
		.returning({
			id: gitBotCredentials.id,
			provider: gitBotCredentials.provider,
			namespace: gitBotCredentials.namespace,
			kind: gitBotCredentials.token_kind,
			host: gitBotCredentials.host,
			secret: gitBotCredentials.secret,
		});
	if (!removed) return null;
	const provider = removed.provider === "bitbucket" ? "bitbucket" : "gitlab";
	const revoked = provider === "gitlab" ? (await revokeStoredGitlabTokens([{ host: removed.host, secret: removed.secret }], fetchImpl)) > 0 : false;
	return { id: removed.id, provider, namespace: removed.namespace, kind: removed.kind, revoked };
}

/** The parts of a stored credential the mint reads. */
export interface CoveringCredential {
	id: string;
	provider: "gitlab" | "bitbucket";
	namespace: string;
	kind: GitBotTokenKind;
	status: GitBotCredentialStatus;
}

/**
 * The org's credential for `provider` at `host` that covers the repository at `segments`: the one with
 * the longest namespace (a project token wins over its group's), revoked ones included so the caller
 * can say why it cannot mint. Null when none covers it.
 */
export async function findCoveringCredential(
	orgId: string,
	provider: "gitlab" | "bitbucket",
	host: string,
	segments: readonly string[],
): Promise<CoveringCredential | null> {
	const rows = await getServiceDb()
		.select({
			id: gitBotCredentials.id,
			namespace: gitBotCredentials.namespace,
			kind: gitBotCredentials.token_kind,
			status: gitBotCredentials.status,
		})
		.from(gitBotCredentials)
		.where(
			and(
				eq(gitBotCredentials.org_id, orgId),
				eq(gitBotCredentials.provider, provider),
				eq(gitBotCredentials.host, host.toLowerCase()),
			),
		);
	let best: CoveringCredential | null = null;
	for (const row of rows) {
		if (!namespaceCovers(provider, row.namespace, segments)) continue;
		if (best === null || row.namespace.length > best.namespace.length) {
			best = { id: row.id, provider, namespace: row.namespace, kind: row.kind, status: row.status };
		}
	}
	return best;
}
