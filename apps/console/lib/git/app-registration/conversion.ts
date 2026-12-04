// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Exchanging the manifest flow's one-time code for the new App's credentials (GIT-G8).
//
// `POST https://api.github.com/app-manifests/{code}/conversions` takes no credential — the code is
// the credential — and answers 201 with the App and its secrets: `pem` (the private key),
// `webhook_secret` and `client_secret` (GitHub REST "Create a GitHub App from a manifest", read
// 2026-12-04). It is the only place those three values ever exist in clear in this console, so:
//
//   - the response is parsed into exactly the fields stored, and nothing else is kept;
//   - a failure carries the HTTP status only — never GitHub's body, which on success holds the keys;
//   - nothing here logs, and nothing returned to a caller outside the store carries a secret.
//
// It is never retried: GitHub rate-limits the endpoint ("the endpoint has been spammed"), and a code
// that failed once is reported as `exchange_failed` so the admin starts over.

import { z } from "zod";
import { GITHUB_API_VERSION, GITHUB_CALL_TIMEOUT_MS, type FetchLike } from "@/lib/git/github-app/api";
import { GITHUB_API_BASE_URL } from "@/lib/git/github-app/credentials";

/**
 * A one-time code as this console will put it in a path. GitHub's codes are short hex strings; this
 * admits letters, digits, `_` and `-` up to 128, which is enough and cannot add a path segment.
 */
const MANIFEST_CODE = /^[A-Za-z0-9_-]{1,128}$/;

/** Whether `code` may be sent to GitHub at all. */
export function isManifestCode(code: string | null): code is string {
	return code !== null && MANIFEST_CODE.test(code);
}

/** The fields of the conversion's answer that are kept. */
const conversionSchema = z.object({
	id: z.number().int().positive(),
	slug: z.string().min(1).max(100),
	name: z.string().min(1).max(100),
	client_id: z.string().min(1),
	client_secret: z.string().min(1),
	webhook_secret: z.string().min(1),
	pem: z.string().min(1),
	owner: z.object({
		login: z.string().min(1).max(100),
		type: z.string(),
	}),
});

/** A newly created App, with its secrets. Held only long enough to seal them. */
export interface ConvertedApp {
	appId: string;
	slug: string;
	name: string;
	clientId: string;
	ownerLogin: string;
	ownerType: "organization" | "user";
	secrets: { private_key: string; webhook_secret: string; client_secret: string };
}

/** Why the exchange did not yield an App. Never carries anything GitHub said beyond its status. */
export type ConversionFailure = { reason: "refused" | "unavailable"; status: number | null };

/**
 * Exchanges `code`. `refused` — GitHub answered and would not (the code is unknown, used or expired,
 * or the answer lacked a field this App needs); `unavailable` — GitHub could not be asked.
 */
export async function convertManifestCode(
	code: string,
	fetchImpl: FetchLike = fetch,
	apiBaseUrl: string = GITHUB_API_BASE_URL,
): Promise<{ ok: true; app: ConvertedApp } | ({ ok: false } & ConversionFailure)> {
	if (!isManifestCode(code)) return { ok: false, reason: "refused", status: null };
	let res: Response;
	try {
		res = await fetchImpl(`${apiBaseUrl}/app-manifests/${encodeURIComponent(code)}/conversions`, {
			method: "POST",
			headers: {
				Accept: "application/vnd.github+json",
				"X-GitHub-Api-Version": GITHUB_API_VERSION,
				"User-Agent": "alethia-console",
			},
			signal: AbortSignal.timeout(GITHUB_CALL_TIMEOUT_MS),
			redirect: "error",
			cache: "no-store",
		});
	} catch {
		return { ok: false, reason: "unavailable", status: null };
	}
	if (res.status >= 500) return { ok: false, reason: "unavailable", status: res.status };
	if (res.status !== 201 && res.status !== 200) return { ok: false, reason: "refused", status: res.status };
	let json: unknown;
	try {
		json = await res.json();
	} catch {
		return { ok: false, reason: "refused", status: res.status };
	}
	const parsed = conversionSchema.safeParse(json);
	if (!parsed.success) return { ok: false, reason: "refused", status: res.status };
	const a = parsed.data;
	return {
		ok: true,
		app: {
			appId: String(a.id),
			slug: a.slug,
			name: a.name,
			clientId: a.client_id,
			ownerLogin: a.owner.login,
			ownerType: a.owner.type === "Organization" ? "organization" : "user",
			secrets: { private_key: a.pem, webhook_secret: a.webhook_secret, client_secret: a.client_secret },
		},
	};
}
