// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import "server-only";

import { networkOf } from "@/lib/auth/signup-guard/network";
import { trustedClientIp } from "@/lib/auth/trusted-ip";
import { asPairingValues, pairingSubmissionSchema } from "@/lib/connectors/pairing";
import { recordPairingRedeemed } from "@/lib/connectors/pairing-audit";
import { hashPairingCode, isConnectorPairingEnabled, redeemPairing } from "@/lib/connectors/pairing-server";
import { errorName } from "@/lib/errors";
import { log } from "@/lib/observability/log";
import { checkRateLimit } from "@/lib/rate-limit";

// `POST /api/connectors/pair` — a setup script hands back the public ids it created, with the
// one-time code the connect sheet put in its command (lib/connectors/pairing.ts). Kept here, in
// lib/, rather than in the route file, so it is inside the unit-test coverage scope; the route is a
// one-line transport.
//
// The endpoint is UNAUTHENTICATED by design: it is called from a customer's cloud shell, which holds
// no Alethia session. What stands in for one is the code — 192 random bits, single use, 15 minutes.
// What it protects is small: redeeming grants nothing (no token, no session), it only offers the
// minter a set of public ids that they then see, named by account, before they press Connect.
//
// Every refusal of a code is the SAME 400 with the same text, so the endpoint answers no question
// about a code (unknown, used, expired, another org's or another cloud's are indistinguishable). Rate
// limits, both fail-closed and both counted in Postgres across replicas (lib/rate-limit.ts):
//   · per client network (an IPv4 address, an IPv6 /64) — bounds the work one source can force (DB
//     round trips), not guessing, which the
//     code's entropy already makes infeasible;
//   · per code — bounds what one leaked code can be used to hammer.
// Nothing here logs the body or the code: the log line names only the outcome.

const rlog = log.child({ component: "connector-pairing-redeem" });

/** One client IP's budget: a person runs a setup a few times an hour; a NAT'd team a few dozen. */
const PAIR_IP_LIMIT = { limit: 30, windowMs: 10 * 60_000 } as const;

/** One code's budget: a script submits once, and retries a few times on a network error. */
const PAIR_CODE_LIMIT = { limit: 5, windowMs: 15 * 60_000 } as const;

/** The largest body accepted. A real submission is a few hundred bytes. */
export const PAIR_MAX_BODY_BYTES = 4096;

/** The one answer every refused code gets. Plain words; says nothing about why. */
export const PAIR_REFUSED_MESSAGE =
	"This pairing code is not valid any more. Copy the values into the Alethia connect sheet instead.";

/** A JSON answer nobody caches. */
function answer(status: number, body: Record<string, string | boolean>, headers: Record<string, string> = {}): Response {
	return Response.json(body, { status, headers: { "Cache-Control": "no-store", ...headers } });
}

/**
 * Reads the body as text, refusing one larger than {@link PAIR_MAX_BODY_BYTES}. Null when too large or
 * unreadable. Streams it and stops reading at the cap, with or without a declared length.
 */
async function boundedBody(request: Request): Promise<string | null> {
	const declared = Number(request.headers.get("content-length") ?? "0");
	if (Number.isFinite(declared) && declared > PAIR_MAX_BODY_BYTES) return null;
	if (!request.body) return "";
	const reader = request.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			total += value.byteLength;
			if (total > PAIR_MAX_BODY_BYTES) {
				await reader.cancel().catch(() => undefined);
				return null;
			}
			chunks.push(value);
		}
		return Buffer.concat(chunks).toString("utf8");
	} catch {
		return null;
	}
}

/**
 * The per-source bucket key: one IPv4 address, or one IPv6 /64 (a client is normally handed a whole
 * /64), the same notion of "one network" as the sign-up guard. No address shares the unknown bucket.
 */
export function pairingSourceKey(ip: string | null): string {
	const network = ip ? networkOf(ip) : null;
	return network ? `connector-pair:ip:${network}` : "connector-pair:ip:unknown";
}

/** Parses JSON without throwing; `undefined` for anything unparseable. */
function parseJson(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}

/**
 * Handles one redeem. 404 while pairing is off on this deployment; 429 past a rate limit; 413 for an
 * oversized body; 400 with {@link PAIR_REFUSED_MESSAGE} for anything wrong with the submission or the
 * code; 200 `{ ok: true }` when the open sheet now has the ids.
 */
export async function handlePairingRedeem(request: Request): Promise<Response> {
	if (!isConnectorPairingEnabled()) return answer(404, { error: "Not found" });

	const ip = trustedClientIp(request.headers);
	// No trusted IP (a deployment whose proxy does not set the header) shares one bucket, sized for
	// many people at once — still a ceiling on the work an anonymous caller can force.
	const ipKey = pairingSourceKey(ip);
	const ipLimit = ipKey === "connector-pair:ip:unknown" ? PAIR_IP_LIMIT.limit * 10 : PAIR_IP_LIMIT.limit;
	if (!(await checkRateLimit(ipKey, ipLimit, PAIR_IP_LIMIT.windowMs)).ok) {
		return answer(429, { error: "Too many requests. Wait a few minutes and run the setup again." }, { "Retry-After": "600" });
	}

	const text = await boundedBody(request);
	if (text === null) return answer(413, { error: "Request too large" });

	const parsed = pairingSubmissionSchema.safeParse(parseJson(text));
	if (!parsed.success) {
		rlog.info("pairing redeem refused: malformed submission");
		return answer(400, { error: PAIR_REFUSED_MESSAGE });
	}

	// Keyed on the code's hash, never the code: a bucket key is stored in rate_limit_buckets.
	const codeKey = `connector-pair:code:${hashPairingCode(parsed.data.code)}`;
	if (!(await checkRateLimit(codeKey, PAIR_CODE_LIMIT.limit, PAIR_CODE_LIMIT.windowMs)).ok) {
		return answer(429, { error: "Too many requests. Wait a few minutes and run the setup again." }, { "Retry-After": "900" });
	}

	try {
		const redeemed = await redeemPairing(parsed.data);
		if (redeemed === null) {
			rlog.info("pairing redeem refused: no live pairing for that code", { cloud: parsed.data.values.cloud });
			return answer(400, { error: PAIR_REFUSED_MESSAGE });
		}
		rlog.info("pairing redeemed", { cloud: parsed.data.values.cloud });
		// The Activity record (org log + audit stream): whose code, the cloud, the account delivered,
		// the source network's class. Never the code.
		recordPairingRedeemed(
			{ userId: redeemed.userId, orgId: redeemed.orgId },
			redeemed.pairingId,
			asPairingValues(parsed.data.values),
			ip,
		);
		return answer(200, { ok: true });
	} catch (error) {
		// The name only: a driver error's message can quote the statement's parameters.
		rlog.error("pairing redeem failed", { error: errorName(error) });
		return answer(500, { error: "Alethia could not take the values. Copy them into the connect sheet instead." });
	}
}
