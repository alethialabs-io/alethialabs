// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Install REQUESTS: an organization member asked to install the App and an owner of that GitHub
// organization has not approved it yet (#8484). GitHub creates no installation for a request, so
// without this nothing in the console remembers it once the redirect that reported it is gone.
//
// The life of a stored request (`git_install_requests`):
//   - RECORDED by the install callback, and only after the single-use state proved this person started
//     the install in this org (install-callback.ts). A later request from the same org supersedes it.
//   - MATCHED to GitHub's own record when it can be: the callback's `code` names the GitHub user, and
//     `GET /app/installation-requests` lists the pending requests with their requester. Nothing is
//     guessed — no code, or no request by that user, stores the row with its GitHub fields empty.
//   - RESOLVED when this org binds an installation (`installed`), when an `installation.created`
//     webhook arrives for the requested account (`approved` — binding still goes through the
//     callback, because a webhook names no Alethia user to check), or when GitHub stops listing it as
//     pending (`withdrawn`: cancelled or denied there; GitHub sends no webhook for either).
//   - SHOWN until then, and never past `expires_at`.

import { and, desc, eq, gt, isNull } from "drizzle-orm";
import { z } from "zod";
import { getServiceDb, withActorScope } from "@/lib/db";
import { gitInstallRequests } from "@/lib/db/schema";
import { type GitProviderResult, gitFailure, gitOk } from "@/lib/git/provider/git-provider";
import { type FetchLike, githubRequest } from "./api";
import { LIST_PAGE_SIZE, MAX_LIST_PAGES } from "./app-client";
import type { GitHubAppCredentials } from "./credentials";
import { signAppJwt } from "./jwt";

/** How long the connector shows a request nothing resolved. GitHub keeps one open indefinitely. */
export const INSTALL_REQUEST_TTL_DAYS = 14;

/** How long a pending request goes between comparisons with GitHub's list. */
export const INSTALL_REQUEST_RECHECK_MS = 5 * 60_000;

/** Who recorded a request, and in which org. */
export interface InstallRequestActor {
	userId: string;
	orgId: string;
}

/** One pending request as GitHub lists it. */
export interface GitHubInstallRequest {
	requestId: string;
	account: { id: string; login: string };
	requester: { id: string; login: string };
	createdAt: string;
}

/** What the GitHub connector is told about the org's pending request. Ids and logins only. */
export interface GitHubInstallRequestView {
	id: string;
	/** The GitHub account the install was requested on, when the request was matched. */
	accountLogin: string | null;
	/** The GitHub user who asked, when the request was matched. */
	requesterLogin: string | null;
	/** The Alethia user whose install recorded it. */
	requestedBy: string;
	createdAt: string;
	expiresAt: string;
}

const userSchema = z.object({ id: z.number().int().positive(), login: z.string().min(1) });

const installRequestsPageSchema = z.array(
	z.object({
		id: z.number().int().positive(),
		account: z.object({ id: z.number().int().positive(), login: z.string().min(1).optional() }).passthrough(),
		requester: userSchema,
		created_at: z.string(),
	}),
);

/** The GitHub user a user access token belongs to. */
export async function getAuthenticatedUser(
	app: GitHubAppCredentials,
	userToken: string,
	fetchImpl?: FetchLike,
): Promise<GitProviderResult<{ id: string; login: string }>> {
	const res = await githubRequest({
		method: "GET",
		url: `${app.apiBaseUrl}/user`,
		token: userToken,
		schema: userSchema,
		fetchImpl,
	});
	if (!res.ok) return res;
	return gitOk({ id: String(res.value.id), login: res.value.login });
}

/**
 * Every pending install request for the App, as the App (`GET /app/installation-requests`). A listing
 * longer than the page cap is refused rather than returned short, because a short list would mark real
 * requests withdrawn. An account without a login (an enterprise) is listed with an empty login.
 */
export async function listInstallRequests(
	app: GitHubAppCredentials,
	fetchImpl?: FetchLike,
): Promise<GitProviderResult<GitHubInstallRequest[]>> {
	const token = await signAppJwt(app);
	const out: GitHubInstallRequest[] = [];
	for (let page = 1; page <= MAX_LIST_PAGES; page++) {
		const res = await githubRequest({
			method: "GET",
			url: `${app.apiBaseUrl}/app/installation-requests?per_page=${LIST_PAGE_SIZE}&page=${page}`,
			token,
			schema: installRequestsPageSchema,
			fetchImpl,
		});
		if (!res.ok) return res;
		for (const r of res.value) {
			out.push({
				requestId: String(r.id),
				account: { id: String(r.account.id), login: r.account.login ?? "" },
				requester: { id: String(r.requester.id), login: r.requester.login },
				createdAt: r.created_at,
			});
		}
		if (res.value.length < LIST_PAGE_SIZE) return gitOk(out);
	}
	return gitFailure("unavailable", `the App lists more than ${MAX_LIST_PAGES * LIST_PAGE_SIZE} installation requests`);
}

/** The newest of `requests` made by `requesterId`, or null when that user made none. */
export function newestRequestBy(requests: GitHubInstallRequest[], requesterId: string): GitHubInstallRequest | null {
	let best: GitHubInstallRequest | null = null;
	for (const r of requests) {
		if (r.requester.id !== requesterId) continue;
		if (best === null || Date.parse(r.createdAt) > Date.parse(best.createdAt)) best = r;
	}
	return best;
}

/** The predicate naming one App: its registration, or the hosted App's null. */
function sameApp(registrationId: string | null) {
	return registrationId === null
		? isNull(gitInstallRequests.registration_id)
		: eq(gitInstallRequests.registration_id, registrationId);
}

/**
 * Records a pending request for `actor`'s org, superseding the one already pending there for the same
 * App. `matched` is GitHub's record of it, or null when it could not be matched. Runs on the app role
 * under the actor's scope, so it can only ever write the actor's own org.
 */
export async function recordInstallRequest(
	actor: InstallRequestActor,
	registrationId: string | null,
	matched: GitHubInstallRequest | null,
	now: Date = new Date(),
): Promise<void> {
	await withActorScope(actor, async (tx) => {
		await tx
			.update(gitInstallRequests)
			.set({ resolved_at: now, resolution: "superseded", updated_at: now })
			.where(
				and(sameApp(registrationId), eq(gitInstallRequests.org_id, actor.orgId), isNull(gitInstallRequests.resolved_at)),
			);
		await tx.insert(gitInstallRequests).values({
			registration_id: registrationId,
			org_id: actor.orgId,
			requested_by: actor.userId,
			request_id: matched?.requestId ?? null,
			account_id: matched?.account.id ?? null,
			account_login: matched?.account.login || null,
			requester_id: matched?.requester.id ?? null,
			requester_login: matched?.requester.login ?? null,
			expires_at: new Date(now.getTime() + INSTALL_REQUEST_TTL_DAYS * 86_400_000),
			checked_at: matched ? now : null,
		});
	});
}

/**
 * Resolves the org's pending request as `installed`: the install callback has just bound an
 * installation of this App to the org, so nothing is waiting any more.
 */
export async function resolveInstallRequestsForOrg(
	actor: InstallRequestActor,
	registrationId: string | null,
	now: Date = new Date(),
): Promise<void> {
	await withActorScope(actor, async (tx) => {
		await tx
			.update(gitInstallRequests)
			.set({ resolved_at: now, resolution: "installed", updated_at: now })
			.where(
				and(sameApp(registrationId), eq(gitInstallRequests.org_id, actor.orgId), isNull(gitInstallRequests.resolved_at)),
			);
	});
}

/**
 * Resolves every pending request for the App on GitHub account `accountId` as `approved`: an owner
 * installed the App there (an `installation.created` delivery). On the service role, because the
 * webhook runs before any user is known; it writes nothing but the resolution, and binds nothing.
 * Returns how many requests it resolved.
 */
export async function resolveInstallRequestsForAccount(
	registrationId: string | null,
	accountId: string,
	now: Date = new Date(),
): Promise<number> {
	const rows = await getServiceDb()
		.update(gitInstallRequests)
		.set({ resolved_at: now, resolution: "approved", updated_at: now })
		.where(
			and(sameApp(registrationId), eq(gitInstallRequests.account_id, accountId), isNull(gitInstallRequests.resolved_at)),
		)
		.returning({ id: gitInstallRequests.id });
	return rows.length;
}

/** The account id an `installation.created` payload names, or null when it names none. */
export function installationAccountIdOf(payload: unknown): string | null {
	const parsed = z
		.object({ installation: z.object({ account: z.object({ id: z.number().int().positive() }) }) })
		.safeParse(payload);
	return parsed.success ? String(parsed.data.installation.account.id) : null;
}

/** What {@link readPendingInstallRequest} can be given instead of the real thing, for a test. */
export interface ReadInstallRequestDeps {
	loadApp?: (registrationId: string | null) => Promise<GitHubAppCredentials | null>;
	fetchImpl?: FetchLike;
	now?: Date;
}

/**
 * The org's pending request for the App, or null. A matched request not compared with GitHub for
 * {@link INSTALL_REQUEST_RECHECK_MS} is compared first, and one GitHub no longer lists is resolved
 * `withdrawn` and not shown. A failed comparison is not a withdrawal: the row is shown as it was.
 *
 * An APPROVED request also leaves GitHub's list, and the comparison may see that before the
 * `installation.created` delivery arrives; it is then resolved `withdrawn` instead of `approved`. Both
 * end the "Waiting for an owner" state, and in both the next step is the same install, so the
 * difference is only in the record.
 */
export async function readPendingInstallRequest(
	actor: InstallRequestActor,
	deps: ReadInstallRequestDeps = {},
): Promise<GitHubInstallRequestView | null> {
	const now = deps.now ?? new Date();
	const [row] = await withActorScope(actor, (tx) =>
		tx
			.select()
			.from(gitInstallRequests)
			.where(
				and(
					eq(gitInstallRequests.org_id, actor.orgId),
					isNull(gitInstallRequests.resolved_at),
					gt(gitInstallRequests.expires_at, now),
				),
			)
			.orderBy(desc(gitInstallRequests.created_at))
			.limit(1),
	);
	if (!row) return null;

	const due =
		row.request_id !== null &&
		(row.checked_at === null || row.checked_at.getTime() < now.getTime() - INSTALL_REQUEST_RECHECK_MS);
	if (due && deps.loadApp) {
		const app = await deps.loadApp(row.registration_id).catch(() => null);
		const listed = app ? await listInstallRequests(app, deps.fetchImpl).catch(() => null) : null;
		if (listed?.ok) {
			const stillPending = listed.value.some((r) => r.requestId === row.request_id);
			await withActorScope(actor, (tx) =>
				tx
					.update(gitInstallRequests)
					.set(
						stillPending
							? { checked_at: now, updated_at: now }
							: { checked_at: now, resolved_at: now, resolution: "withdrawn", updated_at: now },
					)
					.where(and(eq(gitInstallRequests.id, row.id), isNull(gitInstallRequests.resolved_at))),
			);
			if (!stillPending) return null;
		}
	}

	return {
		id: row.id,
		accountLogin: row.account_login,
		requesterLogin: row.requester_login,
		requestedBy: row.requested_by,
		createdAt: row.created_at.toISOString(),
		expiresAt: row.expires_at.toISOString(),
	};
}
