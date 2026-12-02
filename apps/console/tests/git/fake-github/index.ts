// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The fake GitHub's entry point (GIT-G13, #6888): the server, its webhook deliveries, App credentials
// for a test, and the ADAPTER that lets a unit test written against an ad-hoc fetch fake move onto
// this one without rewriting its assertions.
//
// The ad-hoc fakes under tests/lib/git/** record `{ method, path, query, body }` per call and the test
// asserts on that list; `recordedCalls` gives the same shape from this fake's request log, and
// `checkBodies` the check-run bodies those tests read through `checks()`. A test switches by building
// a `FakeGitHub`, seeding the repository, and reading these instead.

import { generateKeyPairSync } from "node:crypto";
import type { GitHubAppCredentials } from "@/lib/git/github-app/credentials";
import { parseAppPrivateKey } from "@/lib/git/github-app/credentials";
import { type FakeAccount, FakeGitHub, type FakeGitHubOptions } from "./server";

export * from "./server";
export * from "./webhooks";

/** One RSA key for every fake in a process: generating one costs tens of milliseconds. */
let sharedPem: string | null = null;

/** The PKCS#1 PEM of the shared test App key, as GitHub hands an App's key out. */
export function testAppPrivateKeyPem(): string {
	if (sharedPem === null) {
		sharedPem = generateKeyPairSync("rsa", {
			modulusLength: 2048,
			privateKeyEncoding: { type: "pkcs1", format: "pem" },
			publicKeyEncoding: { type: "spki", format: "pem" },
		}).privateKey;
	}
	return sharedPem;
}

/** Credentials of a test App on github.com's API host, with a real signing key and webhook secret. */
export function fakeAppCredentials(overrides: Partial<GitHubAppCredentials> = {}): GitHubAppCredentials {
	return {
		registrationId: null,
		webHost: "github.com",
		apiBaseUrl: "https://api.github.com",
		appId: "424242",
		slug: "alethia-fake",
		clientId: "Iv1.fakeclient",
		clientSecret: "fake-client-secret",
		webhookSecret: "fake-webhook-secret",
		privateKey: parseAppPrivateKey(testAppPrivateKeyPem(), "fake app key"),
		...overrides,
	};
}

/**
 * The `GITHUB_APP_*` configuration of `app`, for a test that drives production code reading the hosted
 * App from the environment (lib/git/github-app/credentials.ts `hostedAppCredentials`). The fake must be
 * built with the same credentials, so its JWT check and webhook signatures agree with the console's.
 */
export function hostedAppEnv(app: GitHubAppCredentials): Record<string, string> {
	return {
		GITHUB_APP_ID: app.appId,
		GITHUB_APP_SLUG: app.slug,
		GITHUB_APP_CLIENT_ID: app.clientId,
		GITHUB_APP_CLIENT_SECRET: app.clientSecret,
		GITHUB_APP_PRIVATE_KEY: testAppPrivateKeyPem(),
		GITHUB_APP_WEBHOOK_SECRET: app.webhookSecret,
	};
}

/** A GitHub user for a payload. */
export function githubUser(id: number, login: string): FakeAccount {
	return { id, login, type: "User" };
}

/** Builds a fake for `app` with an organization installation `installationId`. */
export function fakeGitHub(
	app: GitHubAppCredentials = fakeAppCredentials(),
	options: Partial<Omit<FakeGitHubOptions, "app">> = {},
): FakeGitHub {
	return new FakeGitHub({
		app,
		installationId: options.installationId ?? 7_000_001,
		account: options.account ?? { id: 9_000_001, login: "acme", type: "Organization" },
		...(options.installationPermissions ? { installationPermissions: options.installationPermissions } : {}),
		...(options.apiHost ? { apiHost: options.apiHost } : {}),
	});
}

/** One call in the shape the ad-hoc fakes under tests/lib/git/** record. */
export interface RecordedCall {
	method: string;
	path: string;
	query: string;
	body: Record<string, unknown> | null;
}

/** The fake's request log in the ad-hoc fakes' shape. */
export function recordedCalls(fake: FakeGitHub): RecordedCall[] {
	return fake.requests.map((r) => ({ method: r.method, path: r.path, query: r.query, body: r.body }));
}

/** Every check-run body the console sent, create and update, in order: the ad-hoc fakes' `checks()`. */
export function checkBodies(fake: FakeGitHub): Array<Record<string, unknown>> {
	return fake.requests.filter((r) => r.path.includes("/check-runs") && r.method !== "GET").map((r) => r.body ?? {});
}
