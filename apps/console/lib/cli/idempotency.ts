// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Idempotency keys for the CLI's mutating requests (CLI-L11b, #6932; cli-finish spec §4.5).
//
// A POST, PUT, PATCH or DELETE that carries `Idempotency-Key: <key>` is run at most once per key, per
// caller, per org, for a day. The answer the first run gave is stored, and a repeat gets that answer
// back without the route running again. This is what lets the CLI retry a mutating request after a
// timeout or a 502/503/504 without creating something twice.
//
// WHAT A REQUEST WITH A KEY IS ANSWERED
//   · first time, or after the stored row expired — the route runs, and its answer is stored;
//   · same key, same request, first run finished — the stored answer, with `Idempotent-Replayed: true`;
//   · same key, same request, first run still going — 409, `code: idempotency_request_in_progress`;
//   · same key, a different request (method, path, query or body) — 422, `code: idempotency_key_reused`;
//   · a key that is empty, longer than 255 characters or not printable ASCII — 400,
//     `code: idempotency_key_invalid`.
// A request without the header is untouched, and so is a GET.
//
// WHAT IS STORED, AND WHAT IS NOT. An answer below 500 is stored, except 401, 403 and 429: those say
// the caller could not act at that moment (signed out, not allowed, rate limited), not what the action
// did, and storing one would answer the retry made after fixing it with the old refusal. A 5xx or a
// thrown error releases the claim, so the retry runs the route again; that is the point of retrying
// on a 5xx. A body over {@link CLI_IDEMPOTENCY_MAX_BODY_BYTES}, or any body on an instance with no
// encryption key, is not stored: the row is completed without it, and a repeat is answered 409
// `idempotency_response_unavailable` — never by running the route a second time. The stored body is sealed with the instance key, because a route may answer
// with a secret it shows only once.
//
// HOW IT IS WIRED, AND WHY IN TWO HALVES. Every mutating `/api/cli/**` handler, and `POST /api/jobs`,
// is exported through {@link withCliIdempotency} (tests/lib/cli/idempotency-routes.test.ts fails on
// one that is not). The wrapper reads the key and fingerprints the request, but it cannot know WHO is
// asking or IN WHICH ORG: that is what authorization resolves, and resolving it twice would record
// the request twice. So the claim is taken where the caller's identity is resolved, by
// {@link claimCliIdempotency}: in `authorizeCli` (lib/authz/guard.ts) for every route that uses it,
// and in the two places that resolve their own — `resolveCliProvider` (lib/cli/providers.ts) and
// `POST /api/jobs`. Both run before a route does anything, and the claim is taken only after the
// caller is authorized, so a replay is re-authorized like any other request.
//
// A STALE CLAIM. A claim held for {@link CLI_IDEMPOTENCY_TAKEOVER_MS} without an answer belonged to a
// process that stopped; a repeat of the same request may then take it over and run the route. The
// stopped run may or may not have acted: that is the one case where a keyed request can run twice,
// and it needs a console to die mid-request and the retry to come ten minutes later.

import "server-only";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { NextResponse } from "next/server";
import type { CliCredential } from "@/lib/authz/guard";
import { decryptSecret, encryptSecret, isCredEncryptionConfigured } from "@/lib/crypto/secrets";
import { getServiceDb } from "@/lib/db";
import { cliIdempotencyKeys } from "@/lib/db/schema";
import { log } from "@/lib/observability/log";
import type { EncryptedSecret } from "@/types/jsonb.types";

/** The request header that carries the key. */
export const IDEMPOTENCY_KEY_HEADER = "idempotency-key";

/** The response header a replayed answer carries. */
export const IDEMPOTENT_REPLAYED_HEADER = "idempotent-replayed";

/** How long a key is held: a day, the window inside which a CLI retry happens. */
export const CLI_IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;

/** How long a claim may go without an answer before a repeat of the same request may take it over. */
export const CLI_IDEMPOTENCY_TAKEOVER_MS = 10 * 60 * 1000;

/** The largest body stored for replay: 1 MiB. A CLI create or queue answer is a few kilobytes. */
export const CLI_IDEMPOTENCY_MAX_BODY_BYTES = 1024 * 1024;

/** The longest key accepted, in characters. */
export const CLI_IDEMPOTENCY_MAX_KEY_LENGTH = 255;

/** The stable error codes this module answers with; the CLI classifies a refusal by them. */
export const IDEMPOTENCY_CODES = {
	invalid: "idempotency_key_invalid",
	reused: "idempotency_key_reused",
	inProgress: "idempotency_request_in_progress",
	unavailable: "idempotency_response_unavailable",
} as const;

/** The methods a key applies to. */
const MUTATING_METHODS: ReadonlySet<string> = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/** Printable ASCII, the visible range plus space, 1 to 255 characters. */
const KEY_PATTERN = /^[\x20-\x7e]{1,255}$/;

/** Statuses whose answer has no body; `new Response` refuses one for them. */
const NULL_BODY_STATUSES: ReadonlySet<number> = new Set([101, 204, 205, 304]);

/** Statuses below 500 that are not stored (see the module header). */
const UNSTORED_STATUSES: ReadonlySet<number> = new Set([401, 403, 429]);

/** The one field the sealed body is kept under. */
const BODY_FIELD = "body";

/** What a request's `Idempotency-Key` header says: no key, a key, or a value that is not one. */
export type ParsedIdempotencyKey = { ok: true; key: string | null } | { ok: false };

/**
 * Reads the key from a header value. Absent is no key; present, it must be 1 to 255 printable ASCII
 * characters after trimming, or it is refused rather than ignored — a caller that sent a key believes
 * the request is protected, and treating a malformed one as absent would break that silently.
 */
export function parseIdempotencyKey(raw: string | null): ParsedIdempotencyKey {
	if (raw === null) return { ok: true, key: null };
	const key = raw.trim();
	return KEY_PATTERN.test(key) ? { ok: true, key } : { ok: false };
}

/** SHA-256 hex of a string. */
function sha256Hex(value: string): string {
	return createHash("sha256").update(value, "utf8").digest("hex");
}

/**
 * The fingerprint of a request: SHA-256 over its method, its path with the query, and its body. Two
 * requests with one key and different fingerprints are different requests, and the second is refused.
 * The host is left out, so the same request sent to two addresses of one console is one request.
 */
export function requestFingerprint(method: string, url: string, body: string): string {
	const parsed = new URL(url);
	return sha256Hex(`${method.toUpperCase()}\n${parsed.pathname}${parsed.search}\n${body}`);
}

/** Who is asking, as {@link claimCliIdempotency} is told it by the code that authorized the request. */
export type CliIdempotencyIdentity =
	| { orgId: string; userId: string; credential: Extract<CliCredential, "session"> }
	| { orgId: string; userId: string; credential: Extract<CliCredential, "service_token">; serviceTokenId: string };

/**
 * The caller a key belongs to: the person for a device login, the token for a service token. Not the
 * token's minter: two tokens one person minted are two callers, and a token is not its minter.
 */
export function idempotencyCallerOf(identity: CliIdempotencyIdentity): string {
	switch (identity.credential) {
		case "session":
			return `user:${identity.userId.toLowerCase()}`;
		case "service_token":
			return `service_token:${identity.serviceTokenId.toLowerCase()}`;
	}
}

/** A stored row, as much of it as deciding a repeat needs. */
export interface StoredIdempotencyRow {
	state: string;
	request_sha256: string;
	response_status: number | null;
	response_content_type: string | null;
	response_body: EncryptedSecret | null;
}

/** What trying to claim a key found: the claim, or the row someone else holds. */
export type IdempotencyClaimOutcome =
	| { kind: "claimed"; id: string; claimToken: string }
	| { kind: "held"; row: StoredIdempotencyRow };

/** The answer stored on a completed row. */
export interface IdempotencyAnswer {
	status: number;
	contentType: string | null;
	body: EncryptedSecret | null;
}

/** Where keys are kept. One Postgres implementation; tests pass a fake. */
export interface CliIdempotencyStore {
	/** Claims the key, or answers the row that holds it. */
	claim(input: {
		orgId: string;
		caller: string;
		keySha256: string;
		requestSha256: string;
	}): Promise<IdempotencyClaimOutcome>;
	/** Stores the answer on a claim this request still holds. */
	complete(claim: { id: string; claimToken: string }, answer: IdempotencyAnswer): Promise<void>;
	/** Gives a claim this request still holds back, so a retry runs the route. */
	release(claim: { id: string; claimToken: string }): Promise<void>;
}

/** The Postgres store, on the service role (the table is not readable on the app role). */
export const postgresIdempotencyStore: CliIdempotencyStore = {
	async claim(input) {
		const db = getServiceDb();
		const t = cliIdempotencyKeys;
		// Twice at most: the second pass covers a row the sweep deleted between the upsert and the read.
		for (let attempt = 0; attempt < 2; attempt++) {
			const claimToken = randomUUID();
			const expiresAt = sql`now() + make_interval(secs => ${CLI_IDEMPOTENCY_TTL_MS / 1000})`;
			// One statement takes the key: a new row, or an existing one that has expired, or a stale
			// claim on the SAME request. Anything else is left alone and read below.
			const [claimed] = await db
				.insert(t)
				.values({
					org_id: input.orgId,
					caller: input.caller,
					key_sha256: input.keySha256,
					request_sha256: input.requestSha256,
					state: "in_progress",
					claim_token: claimToken,
					locked_at: sql`now()`,
					created_at: sql`now()`,
					expires_at: expiresAt,
				})
				.onConflictDoUpdate({
					target: [t.org_id, t.caller, t.key_sha256],
					set: {
						request_sha256: input.requestSha256,
						state: "in_progress",
						claim_token: claimToken,
						locked_at: sql`now()`,
						response_status: null,
						response_content_type: null,
						response_body: null,
						created_at: sql`now()`,
						expires_at: expiresAt,
					},
					setWhere: sql`${t.expires_at} <= now() OR (${t.state} = 'in_progress' AND ${t.locked_at} < now() - make_interval(secs => ${CLI_IDEMPOTENCY_TAKEOVER_MS / 1000}) AND ${t.request_sha256} = ${input.requestSha256})`,
				})
				.returning({ id: t.id, claimToken: t.claim_token });
			if (claimed) return { kind: "claimed", id: claimed.id, claimToken: claimed.claimToken };
			const [row] = await db
				.select({
					state: t.state,
					request_sha256: t.request_sha256,
					response_status: t.response_status,
					response_content_type: t.response_content_type,
					response_body: t.response_body,
				})
				.from(t)
				.where(and(eq(t.org_id, input.orgId), eq(t.caller, input.caller), eq(t.key_sha256, input.keySha256)))
				.limit(1);
			if (row) return { kind: "held", row };
		}
		throw new Error("idempotency key could not be claimed or read");
	},
	async complete(claim, answer) {
		const t = cliIdempotencyKeys;
		await getServiceDb()
			.update(t)
			.set({
				state: "completed",
				response_status: answer.status,
				response_content_type: answer.contentType,
				response_body: answer.body,
			})
			.where(and(eq(t.id, claim.id), eq(t.claim_token, claim.claimToken), eq(t.state, "in_progress")));
	},
	async release(claim) {
		const t = cliIdempotencyKeys;
		await getServiceDb()
			.delete(t)
			.where(and(eq(t.id, claim.id), eq(t.claim_token, claim.claimToken), eq(t.state, "in_progress")));
	},
};

/** A keyed request in flight: what the wrapper learned, and the claim once one is taken. */
interface PendingIdempotency {
	keySha256: string;
	requestSha256: string;
	store: CliIdempotencyStore;
	/** True once a claim was attempted, so a second authorization in one request does not try again. */
	attempted: boolean;
	claim: { id: string; claimToken: string } | null;
}

/** Carries the pending request from the wrapper to the authorization that takes the claim. */
const pending = new AsyncLocalStorage<PendingIdempotency>();

/** A refusal in the CLI's error shape (`error`, `code`), which it renders as one sentence. */
function refusal(status: number, code: string, error: string, headers?: Record<string, string>): NextResponse {
	return NextResponse.json({ error, code }, { status, headers });
}

/**
 * The answer to a request whose key is already held: the stored answer when the same request
 * finished, otherwise the refusal that says why not (see the module header).
 */
export function answerHeldKey(row: StoredIdempotencyRow, requestSha256: string): Response {
	if (row.request_sha256 !== requestSha256) {
		return refusal(
			422,
			IDEMPOTENCY_CODES.reused,
			"This Idempotency-Key was already used for a different request. Send a new key for a new request.",
		);
	}
	if (row.state !== "completed" || row.response_status === null) {
		return refusal(
			409,
			IDEMPOTENCY_CODES.inProgress,
			"A request with this Idempotency-Key is still running. Retry it shortly to get its result.",
			{ "retry-after": "1" },
		);
	}
	let body: string | null = null;
	if (row.response_body !== null) {
		try {
			body = decryptSecret(row.response_body)[BODY_FIELD] ?? null;
		} catch (err) {
			log.error("[cli] stored idempotent response could not be decrypted", { error: String(err) });
		}
	}
	if (body === null) {
		return refusal(
			409,
			IDEMPOTENCY_CODES.unavailable,
			"The request with this Idempotency-Key already ran, but its response cannot be replayed. Read the result instead of repeating the request.",
		);
	}
	const headers = new Headers({ [IDEMPOTENT_REPLAYED_HEADER]: "true" });
	if (row.response_content_type) headers.set("content-type", row.response_content_type);
	return new Response(NULL_BODY_STATUSES.has(row.response_status) ? null : body, {
		status: row.response_status,
		headers,
	});
}

/**
 * Takes the idempotency claim for the request being handled, once its caller is authorized. Called
 * by every place a CLI caller's identity is resolved (see the module header).
 *
 * Answers null when the route should go on: there is no keyed request in flight, a claim was already
 * attempted for this request, or the claim was taken. Answers a Response when the key is held — the
 * stored answer or a refusal — and the route returns it instead of acting.
 */
export async function claimCliIdempotency(identity: CliIdempotencyIdentity): Promise<Response | null> {
	const current = pending.getStore();
	if (!current || current.attempted) return null;
	current.attempted = true;
	const outcome = await current.store.claim({
		orgId: identity.orgId,
		caller: idempotencyCallerOf(identity),
		keySha256: current.keySha256,
		requestSha256: current.requestSha256,
	});
	if (outcome.kind === "claimed") {
		current.claim = { id: outcome.id, claimToken: outcome.claimToken };
		return null;
	}
	return answerHeldKey(outcome.row, current.requestSha256);
}

/** Gives the claim back, logging rather than throwing: the caller's own answer matters more. */
async function releaseQuietly(store: CliIdempotencyStore, claim: { id: string; claimToken: string }): Promise<void> {
	try {
		await store.release(claim);
	} catch (err) {
		log.error("[cli] idempotency claim could not be released", { error: String(err) });
	}
}

/**
 * Seals a body for storage, or answers null when it is not stored: over the size cap, or on an
 * instance with no encryption key, where a response that may hold a secret is not written in clear.
 * A completed row without a body is answered `idempotency_response_unavailable`, never run again.
 */
function sealBody(text: string): EncryptedSecret | null {
	if (Buffer.byteLength(text, "utf8") > CLI_IDEMPOTENCY_MAX_BODY_BYTES) return null;
	if (!isCredEncryptionConfigured()) return null;
	return encryptSecret({ [BODY_FIELD]: text });
}

/**
 * Stores the route's answer on the claim, or releases the claim when the answer is not stored (see
 * the module header). Returns the answer unchanged either way.
 */
async function settle(
	store: CliIdempotencyStore,
	claim: { id: string; claimToken: string },
	response: Response,
): Promise<Response> {
	const status = response.status;
	const contentType = response.headers.get("content-type");
	if (status >= 500 || UNSTORED_STATUSES.has(status) || contentType?.startsWith("text/event-stream")) {
		await releaseQuietly(store, claim);
		return response;
	}
	try {
		const text = NULL_BODY_STATUSES.has(status) ? "" : await response.clone().text();
		await store.complete(claim, { status, contentType, body: sealBody(text) });
	} catch (err) {
		// The route acted and answered; failing to store that is logged, and the claim is left to go
		// stale so a retry is held off for the takeover window rather than run at once.
		log.error("[cli] idempotent response could not be stored", { error: String(err) });
	}
	return response;
}

/**
 * Exports a mutating CLI route handler with idempotency keys honoured (see the module header). A
 * request that is not a POST, PUT, PATCH or DELETE, or carries no key, reaches the handler untouched.
 * A keyed request is fingerprinted and handed on; the authorization inside the handler takes the
 * claim, and the handler's answer is stored on it here.
 *
 * `store` is for tests; routes use the default.
 */
export function withCliIdempotency<Req extends Request, Rest extends unknown[]>(
	handler: (req: Req, ...rest: Rest) => Promise<Response>,
	store: CliIdempotencyStore = postgresIdempotencyStore,
	/**
	 * The body as the key binds it, when a route treats two spellings of one request as the same
	 * request (POST /api/cli/projects: the scans as a set). Absent, the raw body is bound.
	 */
	canonicalBody: (body: string) => string = (body) => body,
): (req: Req, ...rest: Rest) => Promise<Response> {
	return async (req, ...rest) => {
		const method = typeof req.method === "string" ? req.method.toUpperCase() : "";
		if (!MUTATING_METHODS.has(method)) return handler(req, ...rest);
		const parsed = parseIdempotencyKey(req.headers.get(IDEMPOTENCY_KEY_HEADER));
		if (!parsed.ok) {
			return refusal(
				400,
				IDEMPOTENCY_CODES.invalid,
				`Idempotency-Key must be 1 to ${CLI_IDEMPOTENCY_MAX_KEY_LENGTH} printable ASCII characters.`,
			);
		}
		if (parsed.key === null) return handler(req, ...rest);
		const body = await req.clone().text();
		const state: PendingIdempotency = {
			keySha256: sha256Hex(parsed.key),
			requestSha256: requestFingerprint(req.method, req.url, canonicalBody(body)),
			store,
			attempted: false,
			claim: null,
		};
		let response: Response;
		try {
			response = await pending.run(state, () => handler(req, ...rest));
		} catch (err) {
			if (state.claim) await releaseQuietly(store, state.claim);
			throw err;
		}
		return state.claim ? settle(store, state.claim, response) : response;
	};
}
