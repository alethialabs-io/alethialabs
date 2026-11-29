// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// A `fetch` that answers for GitHub from a table, and records every request it was sent, so a test
// can assert what the console ASKED for as well as what it did with the answer.

import { generateKeyPairSync } from "node:crypto";
import type { FetchLike } from "@/lib/git/github-app/api";
import { type GitHubAppCredentials, parseAppPrivateKey } from "@/lib/git/github-app/credentials";

/** One recorded request. `body` is the parsed JSON body, or null when there was none. */
export interface RecordedRequest {
	method: string;
	url: URL;
	authorization: string | null;
	body: unknown;
}

/** One canned answer. */
export interface FakeAnswer {
	status?: number;
	body?: unknown;
	headers?: Record<string, string>;
}

/** A handler for one `METHOD /path` key; it may read the request to vary its answer. */
export type FakeRoute = FakeAnswer | ((req: RecordedRequest) => FakeAnswer);

/** Builds the fake. A request no route names answers 404, and is still recorded. */
export function fakeGitHub(routes: Record<string, FakeRoute>): { fetch: FetchLike; requests: RecordedRequest[] } {
	const requests: RecordedRequest[] = [];
	const fetchImpl: FetchLike = async (input, init) => {
		const url = new URL(input);
		const method = init.method ?? "GET";
		const headers = new Headers(init.headers);
		const raw = typeof init.body === "string" ? init.body : null;
		const req: RecordedRequest = {
			method,
			url,
			authorization: headers.get("authorization"),
			body: raw === null ? null : JSON.parse(raw),
		};
		requests.push(req);
		const route = routes[`${method} ${url.host}${url.pathname}`] ?? routes[`${method} ${url.pathname}`];
		const answer = typeof route === "function" ? route(req) : (route ?? { status: 404, body: { message: "Not Found" } });
		return new Response(answer.body === undefined ? null : JSON.stringify(answer.body), {
			status: answer.status ?? 200,
			headers: { "content-type": "application/json", ...(answer.headers ?? {}) },
		});
	};
	return { fetch: fetchImpl, requests };
}

/** A fresh RSA key pair, PKCS#1 PEM like GitHub issues. */
export function rsaKeyPair(): { privatePem: string; publicPem: string } {
	const { privateKey, publicKey } = generateKeyPairSync("rsa", {
		modulusLength: 2048,
		privateKeyEncoding: { type: "pkcs1", format: "pem" },
		publicKeyEncoding: { type: "spki", format: "pem" },
	});
	return { privatePem: privateKey, publicPem: publicKey };
}

/** One key for the whole file: generating RSA keys is slow. */
export const SHARED_KEY = rsaKeyPair();

/** Test credentials for a hosted App, with a real signing key. */
export function testApp(): GitHubAppCredentials {
	return {
		registrationId: null,
		webHost: "github.com",
		apiBaseUrl: "https://api.github.com",
		appId: "12345",
		slug: "alethia-test",
		clientId: "Iv1.testclient",
		clientSecret: "client-secret-value",
		webhookSecret: "webhook-secret-value",
		privateKey: parseAppPrivateKey(SHARED_KEY.privatePem, "test"),
	};
}
