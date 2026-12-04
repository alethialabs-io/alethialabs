// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// "A created App receives a verified webhook" — shown, not assumed (GIT-G8 spec; canvas decision 6).
//
// WHAT COUNTS AS VERIFIED. A `git_webhook_deliveries` row for event `ping` under THIS registration.
// The webhook route (lib/git/webhooks/receive.ts) writes a row only after the delivery's signature
// matched the registration's webhook secret over the raw body, so the row is the receipt: GitHub
// reached this console at the registered address, and what arrived was signed with the stored secret.
//
// WHY A REDELIVERY. GitHub sends the ping when the App is created — usually before the callback has
// stored the secret, so that first ping is answered 503 or 401 and leaves no row. The check therefore
// asks GitHub to deliver it again, with the App's JWT (GitHub REST, "Webhooks" for Apps, read
// 2026-12-04):
//   GET  /app/hook/deliveries                          — the App's recent deliveries
//   POST /app/hook/deliveries/{delivery_id}/attempts   — redeliver one (202)
// and then waits a bounded time for the receipt. A redelivery carries the original delivery's GUID;
// that is harmless here, because the first attempt left no row to collide with.
//
// WHEN IT FAILS, the newest ping attempt's status from GitHub's delivery log is turned into one
// reason the sheet can explain. Nothing polls in the background: a check runs when the App is
// created and when an admin presses "Check again".

import { and, desc, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { getServiceDb } from "@/lib/db";
import { gitAppRegistrations, gitWebhookDeliveries } from "@/lib/db/schema";
import { type FetchLike, GITHUB_API_VERSION, GITHUB_CALL_TIMEOUT_MS, githubRequest } from "@/lib/git/github-app/api";
import { type GitHubAppCredentials, registrationCredentials } from "@/lib/git/github-app/credentials";
import { signAppJwt } from "@/lib/git/github-app/jwt";

/** Why GitHub's ping did not produce a receipt, as the sheet explains it. */
export type WebhookFailureReason =
	/** No answer: a timeout or a refused connection — a private network or a firewall. */
	| "unreachable"
	/** Answered 401: the delivery arrived and its signature was refused — a proxy that strips the
	 *  signature header, or a secret that is not this App's. */
	| "signature_rejected"
	/** Answered 403: something in front of the console refused it. */
	| "refused"
	/** Answered 404: the address serves something, but not this console's webhook route. */
	| "not_found"
	/** Answered 5xx: the console failed while handling it. */
	| "server_error"
	/** Answered 2xx, yet no receipt was written here: another service answered at that address. */
	| "answered_elsewhere"
	/** Any other answer. */
	| "unexpected";

/** The webhook's state, as the card, the sheet and `alethia github app status` print it. */
export type WebhookState =
	| { state: "verified"; checkedAt: string }
	| { state: "pending" }
	| { state: "failed"; reason: WebhookFailureReason; statusCode: number; checkedAt: string }
	| { state: "unknown"; reason: "github_unavailable" | "no_ping" };

/** The newest signature-verified ping receipt for `registrationId`, or null. */
export async function readVerifiedPing(registrationId: string): Promise<Date | null> {
	const [row] = await getServiceDb()
		.select({ received_at: gitWebhookDeliveries.received_at })
		.from(gitWebhookDeliveries)
		.where(
			and(
				eq(gitWebhookDeliveries.registration_id, registrationId),
				eq(gitWebhookDeliveries.event, "ping"),
				inArray(gitWebhookDeliveries.outcome, ["processed", "ignored"]),
			),
		)
		.orderBy(desc(gitWebhookDeliveries.received_at))
		.limit(1);
	return row?.received_at ?? null;
}

const deliverySchema = z.object({
	id: z.number().int().positive(),
	event: z.string(),
	status_code: z.number().int(),
	delivered_at: z.string(),
	redelivery: z.boolean(),
});
const deliveriesSchema = z.array(deliverySchema);
type Delivery = z.infer<typeof deliverySchema>;

/** Turns one ping attempt's HTTP status into a reason. Pure. */
export function webhookFailureReason(statusCode: number): WebhookFailureReason {
	if (statusCode <= 0) return "unreachable";
	if (statusCode === 401) return "signature_rejected";
	if (statusCode === 403) return "refused";
	if (statusCode === 404) return "not_found";
	if (statusCode >= 500) return "server_error";
	if (statusCode >= 200 && statusCode < 300) return "answered_elsewhere";
	return "unexpected";
}

/** The newest ping in a delivery list, or null. GitHub lists newest first; this does not rely on it. */
export function newestPing(deliveries: readonly Delivery[]): Delivery | null {
	let best: Delivery | null = null;
	for (const d of deliveries) {
		if (d.event !== "ping") continue;
		if (best === null || Date.parse(d.delivered_at) > Date.parse(best.delivered_at)) best = d;
	}
	return best;
}

/** The collaborators of {@link checkWebhook}, replaceable in tests. */
export interface WebhookCheckDeps {
	fetchImpl?: FetchLike;
	readReceipt?: (registrationId: string) => Promise<Date | null>;
	sleep?: (ms: number) => Promise<void>;
	now?: () => Date;
}

/** How long one check waits for the receipt after asking for the redelivery. */
export const WEBHOOK_CHECK_WAIT_MS = 20_000;
const POLL_MS = 1_000;

/** Lists the App's recent deliveries. */
async function listDeliveries(app: GitHubAppCredentials, jwt: string, fetchImpl?: FetchLike) {
	return githubRequest({
		method: "GET",
		url: `${app.apiBaseUrl}/app/hook/deliveries?per_page=50`,
		token: jwt,
		schema: deliveriesSchema,
		fetchImpl,
	});
}

/** Asks GitHub to redeliver one delivery. True on 202. Never throws. */
async function redeliver(app: GitHubAppCredentials, jwt: string, id: number, fetchImpl: FetchLike = fetch): Promise<boolean> {
	try {
		const res = await fetchImpl(`${app.apiBaseUrl}/app/hook/deliveries/${id}/attempts`, {
			method: "POST",
			headers: {
				Accept: "application/vnd.github+json",
				Authorization: `Bearer ${jwt}`,
				"X-GitHub-Api-Version": GITHUB_API_VERSION,
				"User-Agent": "alethia-console",
			},
			signal: AbortSignal.timeout(GITHUB_CALL_TIMEOUT_MS),
			redirect: "error",
			cache: "no-store",
		});
		return res.status === 202 || res.ok;
	} catch {
		return false;
	}
}

/**
 * Checks the webhook of `app` (a registration's credentials): verified already → done; otherwise
 * redeliver the newest ping, wait up to `waitMs` for the receipt, and if none came, read why from
 * GitHub's delivery log. Never throws for anything GitHub does.
 */
export async function checkWebhook(
	app: GitHubAppCredentials,
	deps: WebhookCheckDeps = {},
	waitMs: number = WEBHOOK_CHECK_WAIT_MS,
): Promise<WebhookState> {
	if (app.registrationId === null) return { state: "unknown", reason: "no_ping" };
	const registrationId = app.registrationId;
	const readReceipt = deps.readReceipt ?? readVerifiedPing;
	const now = deps.now ?? (() => new Date());
	const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

	const already = await readReceipt(registrationId);
	if (already) return { state: "verified", checkedAt: already.toISOString() };

	const jwt = await signAppJwt(app, now());
	const listed = await listDeliveries(app, jwt, deps.fetchImpl);
	if (!listed.ok) return { state: "unknown", reason: "github_unavailable" };
	const ping = newestPing(listed.value);
	if (ping === null) return { state: "unknown", reason: "no_ping" };
	if (!(await redeliver(app, jwt, ping.id, deps.fetchImpl))) return { state: "unknown", reason: "github_unavailable" };

	for (let waited = 0; waited < waitMs; waited += POLL_MS) {
		await sleep(POLL_MS);
		const receipt = await readReceipt(registrationId);
		if (receipt) return { state: "verified", checkedAt: receipt.toISOString() };
	}

	const after = await listDeliveries(app, jwt, deps.fetchImpl);
	if (!after.ok) return { state: "unknown", reason: "github_unavailable" };
	const attempt = newestPing(after.value);
	// The redelivery has not been attempted yet, or is still in flight.
	if (attempt === null || attempt.id === ping.id) return { state: "pending" };
	return {
		state: "failed",
		reason: webhookFailureReason(attempt.status_code),
		statusCode: attempt.status_code,
		checkedAt: attempt.delivered_at,
	};
}

/** The webhook state of a stored registration without asking GitHub: verified, or pending. */
export async function storedWebhookState(registrationId: string): Promise<WebhookState> {
	const receipt = await readVerifiedPing(registrationId);
	return receipt ? { state: "verified", checkedAt: receipt.toISOString() } : { state: "pending" };
}

/** Loads one registration's credentials by id, for a check. Null when the row is gone. */
export async function loadRegistrationCredentials(registrationId: string): Promise<GitHubAppCredentials | null> {
	const [row] = await getServiceDb()
		.select()
		.from(gitAppRegistrations)
		.where(eq(gitAppRegistrations.id, registrationId))
		.limit(1);
	return row ? registrationCredentials(row) : null;
}
