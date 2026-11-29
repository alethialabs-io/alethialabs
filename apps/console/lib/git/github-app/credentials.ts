// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Where a control plane's GitHub App credentials come from (spec git-app-pr-loop.md §4.5).
//
// TWO SOURCES, ONE SHAPE. The hosted service registers its App once and reads it from configuration
// (`GITHUB_APP_*`). A self-hosted console registers its own App through the manifest wizard (GIT-G8),
// which stores it as a `git_app_registrations` row with the private key, webhook secret and client
// secret sealed in one envelope. Both are returned as a `GitHubAppCredentials`, so nothing past this
// file knows which one it holds — except through `registrationId`, which is what an installation
// row's `registration_id` is matched against.
//
// A registration row wins over configuration. A self-hosted console that set `GITHUB_APP_*` by hand
// and then ran the wizard is running the App the wizard created, because that is the App GitHub is
// sending its webhooks for.
//
// Secrets never leave this file in an error. A value that is missing or malformed is reported by
// its NAME.

import { createPrivateKey, type KeyObject } from "node:crypto";
import { asc, eq } from "drizzle-orm";
import { env } from "next-runtime-env";
import { decryptSecret } from "@/lib/crypto/secrets";
import { getServiceDb } from "@/lib/db";
import { type GitAppRegistration, gitAppRegistrations } from "@/lib/db/schema";

/** The only web host this App is registered on. GitHub Enterprise Server is not offered at beta. */
export const GITHUB_WEB_HOST = "github.com";

/** github.com's REST API base. */
export const GITHUB_API_BASE_URL = "https://api.github.com";

/**
 * One GitHub App, as everything that signs, mints or verifies for it needs it.
 *
 * `registrationId` is the `git_app_registrations` row the App came from, and null for the hosted
 * App, which is configuration. `privateKey` is parsed once here: GitHub hands out a PKCS#1 PEM and
 * `createPrivateKey` reads that as well as PKCS#8.
 */
export interface GitHubAppCredentials {
	registrationId: string | null;
	webHost: string;
	apiBaseUrl: string;
	appId: string;
	slug: string;
	clientId: string;
	clientSecret: string;
	webhookSecret: string;
	privateKey: KeyObject;
}

/** Why no App could be loaded. The message names the missing setting and never carries a value. */
export class GitHubAppNotConfiguredError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "GitHubAppNotConfiguredError";
	}
}

/** The configuration keys of the hosted App. A partial set is an error, not "not configured". */
export const HOSTED_APP_ENV = {
	appId: "GITHUB_APP_ID",
	slug: "GITHUB_APP_SLUG",
	clientId: "GITHUB_APP_CLIENT_ID",
	clientSecret: "GITHUB_APP_CLIENT_SECRET",
	privateKey: "GITHUB_APP_PRIVATE_KEY",
	webhookSecret: "GITHUB_APP_WEBHOOK_SECRET",
} as const;

/** A function that reads one configuration value; `next-runtime-env`'s `env` in production. */
export type ReadEnv = (key: string) => string | undefined;

/**
 * Parses a PEM private key. A key pasted into an environment variable often has its line breaks
 * written as `\n`, so those are turned back into line breaks first. Throws a
 * {@link GitHubAppNotConfiguredError} naming `source` — never the key — when it is not a key.
 */
export function parseAppPrivateKey(pem: string, source: string): KeyObject {
	const text = pem.includes("\\n") ? pem.replace(/\\n/g, "\n") : pem;
	try {
		const key = createPrivateKey(text);
		if (key.asymmetricKeyType !== "rsa") {
			throw new GitHubAppNotConfiguredError(`${source} is not an RSA private key.`);
		}
		return key;
	} catch (err) {
		if (err instanceof GitHubAppNotConfiguredError) throw err;
		throw new GitHubAppNotConfiguredError(`${source} is not a PEM private key.`);
	}
}

/**
 * The hosted App from configuration, or null when none of its keys is set. Throws when SOME are set
 * and others are not: half a configuration is a mistake to report, not an App to ignore.
 */
export function hostedAppCredentials(read: ReadEnv = env): GitHubAppCredentials | null {
	const value = (key: string) => {
		const v = read(key)?.trim();
		return v ? v : null;
	};
	const entries = Object.entries(HOSTED_APP_ENV).map(([field, key]) => ({ field, key, v: value(key) }));
	const missing = entries.filter((e) => e.v === null).map((e) => e.key);
	if (missing.length === entries.length) return null;
	if (missing.length > 0) {
		throw new GitHubAppNotConfiguredError(`The GitHub App is partly configured; missing: ${missing.join(", ")}.`);
	}
	const get = (key: string) => value(key) ?? "";
	return {
		registrationId: null,
		webHost: GITHUB_WEB_HOST,
		apiBaseUrl: GITHUB_API_BASE_URL,
		appId: get(HOSTED_APP_ENV.appId),
		slug: get(HOSTED_APP_ENV.slug),
		clientId: get(HOSTED_APP_ENV.clientId),
		clientSecret: get(HOSTED_APP_ENV.clientSecret),
		webhookSecret: get(HOSTED_APP_ENV.webhookSecret),
		privateKey: parseAppPrivateKey(get(HOSTED_APP_ENV.privateKey), HOSTED_APP_ENV.privateKey),
	};
}

/** The three secret fields a registration's envelope must hold. */
const REGISTRATION_SECRET_FIELDS = ["private_key", "webhook_secret", "client_secret"] as const;

/**
 * A self-hosted registration row as credentials. Decrypts its envelope and throws, naming the field,
 * when one of the three secrets is absent.
 */
export function registrationCredentials(row: GitAppRegistration): GitHubAppCredentials {
	const fields = decryptSecret(row.secrets);
	for (const name of REGISTRATION_SECRET_FIELDS) {
		if (!fields[name]) {
			throw new GitHubAppNotConfiguredError(`GitHub App registration ${row.id} has no ${name}.`);
		}
	}
	return {
		registrationId: row.id,
		webHost: row.host,
		apiBaseUrl: row.api_base_url.replace(/\/+$/, ""),
		appId: row.app_id,
		slug: row.slug,
		clientId: row.client_id,
		clientSecret: fields.client_secret ?? "",
		webhookSecret: fields.webhook_secret ?? "",
		privateKey: parseAppPrivateKey(fields.private_key ?? "", `registration ${row.id} private_key`),
	};
}

/**
 * The App this console runs: its github.com registration row when it has one (the oldest, should
 * there be several), else the hosted App from configuration, else null — no App, and every GitHub App
 * route answers that the App is not set up. Reads `git_app_registrations` on the service role, the
 * only role that may (lib/db/programmables.sql).
 */
export async function loadAppCredentials(): Promise<GitHubAppCredentials | null> {
	const [row] = await getServiceDb()
		.select()
		.from(gitAppRegistrations)
		.where(eq(gitAppRegistrations.host, GITHUB_WEB_HOST))
		.orderBy(asc(gitAppRegistrations.created_at))
		.limit(1);
	if (row) return registrationCredentials(row);
	return hostedAppCredentials();
}

/**
 * The App an installation row was made by: its registration when `registrationId` is set, the
 * hosted App when it is null. Null when that App is no longer available — the registration was
 * deleted, or the hosted App is not configured on this console.
 */
export async function loadAppCredentialsFor(registrationId: string | null): Promise<GitHubAppCredentials | null> {
	if (registrationId === null) return hostedAppCredentials();
	const [row] = await getServiceDb()
		.select()
		.from(gitAppRegistrations)
		.where(eq(gitAppRegistrations.id, registrationId))
		.limit(1);
	return row ? registrationCredentials(row) : null;
}
