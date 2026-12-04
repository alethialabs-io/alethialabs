// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Storing a self-hosted console's GitHub App (GIT-G8): one `git_app_registrations` row for
// github.com, its private key, webhook secret and client secret sealed in one envelope
// (lib/crypto/secrets.ts `encryptSecret`) exactly as lib/git/github-app/credentials.ts
// `registrationCredentials` reads them back. The table is service-role only (programmables.sql).
//
// ONE APP PER INSTANCE. Two admins can each start a setup; the first App to come back is kept, and
// the later one is refused as `already_registered` and named so it can be deleted on GitHub. The
// check and the insert run in one transaction under an advisory lock, so two callbacks racing cannot
// both find "no App yet".

import { asc, eq, sql } from "drizzle-orm";
import { encryptSecret } from "@/lib/crypto/secrets";
import { getServiceDb } from "@/lib/db";
import { type GitAppRegistration, gitAppRegistrations } from "@/lib/db/schema";
import { GITHUB_API_BASE_URL, GITHUB_WEB_HOST } from "@/lib/git/github-app/credentials";
import type { ConvertedApp } from "./conversion";

/** The registration fields that are safe to show: no envelope. */
export type RegistrationSummary = Pick<
	GitAppRegistration,
	"id" | "app_id" | "slug" | "name" | "owner_login" | "owner_type" | "created_by" | "created_at"
>;

const summaryColumns = {
	id: gitAppRegistrations.id,
	app_id: gitAppRegistrations.app_id,
	slug: gitAppRegistrations.slug,
	name: gitAppRegistrations.name,
	owner_login: gitAppRegistrations.owner_login,
	owner_type: gitAppRegistrations.owner_type,
	created_by: gitAppRegistrations.created_by,
	created_at: gitAppRegistrations.created_at,
};

/** This instance's github.com registration, the oldest should there be several, without secrets. */
export async function readRegistrationSummary(): Promise<RegistrationSummary | null> {
	const [row] = await getServiceDb()
		.select(summaryColumns)
		.from(gitAppRegistrations)
		.where(eq(gitAppRegistrations.host, GITHUB_WEB_HOST))
		.orderBy(asc(gitAppRegistrations.created_at))
		.limit(1);
	return row ?? null;
}

/** The outcome of {@link storeRegistration}. */
export type StoreResult =
	| { stored: true; registration: RegistrationSummary }
	| { stored: false; existing: RegistrationSummary };

/**
 * Stores `app` as this instance's App, created by `userId` — unless a github.com registration already
 * exists, which is returned instead and `app` is dropped.
 */
export async function storeRegistration(app: ConvertedApp, userId: string): Promise<StoreResult> {
	return getServiceDb().transaction(async (tx) => {
		await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`git-app-registration:${GITHUB_WEB_HOST}`}, 0))`);
		const [existing] = await tx
			.select(summaryColumns)
			.from(gitAppRegistrations)
			.where(eq(gitAppRegistrations.host, GITHUB_WEB_HOST))
			.orderBy(asc(gitAppRegistrations.created_at))
			.limit(1);
		if (existing) return { stored: false, existing };
		const [registration] = await tx
			.insert(gitAppRegistrations)
			.values({
				host: GITHUB_WEB_HOST,
				api_base_url: GITHUB_API_BASE_URL,
				app_id: app.appId,
				slug: app.slug,
				client_id: app.clientId,
				secrets: encryptSecret(app.secrets),
				name: app.name,
				owner_login: app.ownerLogin,
				owner_type: app.ownerType,
				created_by: userId,
			})
			.returning(summaryColumns);
		if (!registration) throw new Error("Inserting the GitHub App registration returned no row.");
		return { stored: true, registration };
	});
}

/**
 * The App's settings page on github.com, where it is renamed, its keys rotated, or it is deleted. An
 * organization's Apps live under the organization; a personal account's under that person's
 * settings. Built from fixed paths and GitHub's own slug and login, each encoded as one segment.
 */
export function appSettingsUrl(app: { slug: string; ownerLogin: string | null; ownerType: "organization" | "user" | null }): string {
	const slug = encodeURIComponent(app.slug);
	if (app.ownerType === "organization" && app.ownerLogin) {
		return `https://${GITHUB_WEB_HOST}/organizations/${encodeURIComponent(app.ownerLogin)}/settings/apps/${slug}`;
	}
	return `https://${GITHUB_WEB_HOST}/settings/apps/${slug}`;
}
