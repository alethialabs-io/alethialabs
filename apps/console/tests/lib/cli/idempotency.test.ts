// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// The idempotency engine (CLI-L11b, #6932) over an in-memory store: what a keyed CLI request is
// answered, what is stored, and what releases the claim. The handler here stands in for a route: it
// takes the claim the way `authorizeCli` does, by calling `claimCliIdempotency` once the caller is
// known, and counts how often it actually ran. The Postgres store — the atomic claim, two requests
// racing for one key, expiry, takeover and the sweep — is tests/integration/cli-idempotency.test.ts.

import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	answerHeldKey,
	CLI_IDEMPOTENCY_MAX_BODY_BYTES,
	type CliIdempotencyIdentity,
	type CliIdempotencyStore,
	claimCliIdempotency,
	IDEMPOTENCY_CODES,
	IDEMPOTENT_REPLAYED_HEADER,
	type IdempotencyAnswer,
	idempotencyCallerOf,
	parseIdempotencyKey,
	requestFingerprint,
	type StoredIdempotencyRow,
	withCliIdempotency,
} from "@/lib/cli/idempotency";
import { resetKeyringCache } from "@/lib/crypto/secrets";

const ORG = "6f1c2c84-3f0e-4f43-9c39-0d2b8f1a0001";
const PERSON = "6f1c2c84-3f0e-4f43-9c39-0d2b8f1a0002";
const TOKEN = "6f1c2c84-3f0e-4f43-9c39-0d2b8f1a0003";
const SESSION: CliIdempotencyIdentity = { orgId: ORG, userId: PERSON, credential: "session" };

const previousKey = process.env.ALETHIA_CRED_ENCRYPTION_KEY;
beforeAll(() => {
	process.env.ALETHIA_CRED_ENCRYPTION_KEY = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64");
	resetKeyringCache();
});
afterAll(() => {
	if (previousKey === undefined) delete process.env.ALETHIA_CRED_ENCRYPTION_KEY;
	else process.env.ALETHIA_CRED_ENCRYPTION_KEY = previousKey;
	resetKeyringCache();
});

/** An in-memory store with the Postgres store's rules, minus expiry and takeover. */
function memoryStore() {
	const rows = new Map<string, StoredIdempotencyRow & { id: string; claimToken: string }>();
	const log: string[] = [];
	const store: CliIdempotencyStore = {
		async claim(input) {
			const key = `${input.orgId}|${input.caller}|${input.keySha256}`;
			const held = rows.get(key);
			if (held) return { kind: "held", row: held };
			const row = {
				id: randomUUID(),
				claimToken: randomUUID(),
				state: "in_progress",
				request_sha256: input.requestSha256,
				response_status: null,
				response_content_type: null,
				response_body: null,
			};
			rows.set(key, row);
			log.push(`claim ${input.caller}`);
			return { kind: "claimed", id: row.id, claimToken: row.claimToken };
		},
		async complete(claim, answer: IdempotencyAnswer) {
			for (const row of rows.values()) {
				if (row.id === claim.id && row.claimToken === claim.claimToken && row.state === "in_progress") {
					row.state = "completed";
					row.response_status = answer.status;
					row.response_content_type = answer.contentType;
					row.response_body = answer.body;
					log.push(`complete ${answer.status}`);
				}
			}
		},
		async release(claim) {
			for (const [key, row] of rows) {
				if (row.id === claim.id && row.claimToken === claim.claimToken && row.state === "in_progress") {
					rows.delete(key);
					log.push("release");
				}
			}
		},
	};
	return { store, rows, log };
}

/** A stand-in route: authorizes (takes the claim), then answers `answer` and counts its runs. */
function route(store: CliIdempotencyStore, answer: () => Response, identity: CliIdempotencyIdentity = SESSION) {
	const runs = { count: 0 };
	const handler = withCliIdempotency(async (_req: Request) => {
		const held = await claimCliIdempotency(identity);
		if (held) return held;
		runs.count++;
		return answer();
	}, store);
	return { handler, runs };
}

/** A CLI request to `path` with `key` and a JSON body. */
function request(key: string | null, body: unknown = { name: "web" }, method = "POST", path = "/api/cli/projects"): Request {
	const headers = new Headers({ "content-type": "application/json" });
	if (key !== null) headers.set("Idempotency-Key", key);
	return new Request(`https://console.example.test${path}`, {
		method,
		headers,
		body: method === "GET" ? undefined : JSON.stringify(body),
	});
}

describe("parseIdempotencyKey", () => {
	it("reads no header as no key, and trims a key", () => {
		expect(parseIdempotencyKey(null)).toEqual({ ok: true, key: null });
		expect(parseIdempotencyKey("  abc-123  ")).toEqual({ ok: true, key: "abc-123" });
	});

	it("refuses an empty, over-long or non-ASCII value rather than ignoring it", () => {
		expect(parseIdempotencyKey("")).toEqual({ ok: false });
		expect(parseIdempotencyKey("   ")).toEqual({ ok: false });
		expect(parseIdempotencyKey("a".repeat(256))).toEqual({ ok: false });
		expect(parseIdempotencyKey("a".repeat(255))).toEqual({ ok: true, key: "a".repeat(255) });
		expect(parseIdempotencyKey("ключ")).toEqual({ ok: false });
		expect(parseIdempotencyKey("a\tb")).toEqual({ ok: false });
	});
});

describe("requestFingerprint", () => {
	it("covers the method, the path, the query and the body, and not the host", () => {
		const base = requestFingerprint("POST", "https://a.test/api/cli/x?y=1", "{}");
		expect(requestFingerprint("post", "https://b.test/api/cli/x?y=1", "{}")).toBe(base);
		expect(requestFingerprint("PUT", "https://a.test/api/cli/x?y=1", "{}")).not.toBe(base);
		expect(requestFingerprint("POST", "https://a.test/api/cli/z?y=1", "{}")).not.toBe(base);
		expect(requestFingerprint("POST", "https://a.test/api/cli/x?y=2", "{}")).not.toBe(base);
		expect(requestFingerprint("POST", "https://a.test/api/cli/x?y=1", "{ }")).not.toBe(base);
		expect(base).toMatch(/^[0-9a-f]{64}$/);
	});
});

describe("idempotencyCallerOf", () => {
	it("is the person for a session and the token, not its minter, for a service token", () => {
		expect(idempotencyCallerOf(SESSION)).toBe(`user:${PERSON}`);
		expect(
			idempotencyCallerOf({ orgId: ORG, userId: PERSON, credential: "service_token", serviceTokenId: TOKEN.toUpperCase() }),
		).toBe(`service_token:${TOKEN}`);
	});
});

describe("withCliIdempotency", () => {
	it("leaves a request without a key, and a GET with one, untouched", async () => {
		const { store, log } = memoryStore();
		const { handler, runs } = route(store, () => Response.json({ ok: true }, { status: 201 }));
		await handler(request(null));
		await handler(request(null));
		await handler(request("k-1", undefined, "GET"));
		expect(runs.count).toBe(3);
		expect(log).toEqual([]);
	});

	it("refuses a malformed key with 400 before the route runs", async () => {
		const { store } = memoryStore();
		const { handler, runs } = route(store, () => Response.json({ ok: true }));
		const res = await handler(request("a".repeat(300)));
		expect(res.status).toBe(400);
		expect(await res.json()).toMatchObject({ code: IDEMPOTENCY_CODES.invalid });
		expect(runs.count).toBe(0);
	});

	it("runs the route once and replays its first answer to a repeat", async () => {
		const { store, log } = memoryStore();
		let n = 0;
		const { handler, runs } = route(store, () =>
			Response.json({ id: `project-${++n}`, token: "shown-once" }, { status: 201, headers: { "x-other": "1" } }),
		);
		const first = await handler(request("k-1"));
		expect(first.status).toBe(201);
		expect(await first.json()).toEqual({ id: "project-1", token: "shown-once" });
		expect(first.headers.get(IDEMPOTENT_REPLAYED_HEADER)).toBeNull();

		const again = await handler(request("k-1"));
		expect(again.status).toBe(201);
		expect(await again.json()).toEqual({ id: "project-1", token: "shown-once" });
		expect(again.headers.get(IDEMPOTENT_REPLAYED_HEADER)).toBe("true");
		expect(again.headers.get("content-type")).toContain("application/json");
		expect(runs.count).toBe(1);
		expect(log).toEqual([`claim user:${PERSON}`, "complete 201"]);
	});

	it("stores the body sealed, never in clear", async () => {
		const { store, rows } = memoryStore();
		const { handler } = route(store, () => Response.json({ token: "alethia_svc_secret" }, { status: 201 }));
		await handler(request("k-seal"));
		const [row] = [...rows.values()];
		expect(row.response_body).not.toBeNull();
		expect(JSON.stringify(row.response_body)).not.toContain("alethia_svc_secret");
	});

	it("refuses the same key on a different body, path or method with 422", async () => {
		const { store } = memoryStore();
		const { handler, runs } = route(store, () => Response.json({ ok: true }, { status: 201 }));
		await handler(request("k-1", { name: "web" }));
		for (const req of [
			request("k-1", { name: "api" }),
			request("k-1", { name: "web" }, "POST", "/api/cli/runners"),
			request("k-1", { name: "web" }, "PUT"),
		]) {
			const res = await handler(req);
			expect(res.status).toBe(422);
			expect(await res.json()).toMatchObject({ code: IDEMPOTENCY_CODES.reused });
		}
		expect(runs.count).toBe(1);
	});

	it("answers 409 in progress to a repeat that arrives while the first is still running", async () => {
		const { store } = memoryStore();
		let release: () => void = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let runs = 0;
		const handler = withCliIdempotency(async (_req: Request) => {
			const held = await claimCliIdempotency(SESSION);
			if (held) return held;
			runs++;
			await gate;
			return Response.json({ ok: true }, { status: 201 });
		}, store);
		const first = handler(request("k-race"));
		await new Promise((r) => setTimeout(r, 0));
		const second = await handler(request("k-race"));
		expect(second.status).toBe(409);
		expect(second.headers.get("retry-after")).toBe("1");
		expect(await second.json()).toMatchObject({ code: IDEMPOTENCY_CODES.inProgress });
		release();
		expect((await first).status).toBe(201);
		expect(runs).toBe(1);
		expect((await handler(request("k-race"))).headers.get(IDEMPOTENT_REPLAYED_HEADER)).toBe("true");
	});

	it("keeps keys apart per caller and per org", async () => {
		const { store } = memoryStore();
		const token: CliIdempotencyIdentity = { orgId: ORG, userId: PERSON, credential: "service_token", serviceTokenId: TOKEN };
		const otherOrg: CliIdempotencyIdentity = { ...SESSION, orgId: "6f1c2c84-3f0e-4f43-9c39-0d2b8f1a0009" };
		let runs = 0;
		for (const who of [SESSION, token, otherOrg, SESSION]) {
			const handler = withCliIdempotency(async (_req: Request) => {
				const held = await claimCliIdempotency(who);
				if (held) return held;
				runs++;
				return Response.json({ ok: true }, { status: 201 });
			}, store);
			await handler(request("shared-key"));
		}
		expect(runs).toBe(3);
	});

	it("stores a 4xx the route decided, and replays it", async () => {
		const { store } = memoryStore();
		const { handler, runs } = route(store, () => Response.json({ error: "name taken" }, { status: 409 }));
		await handler(request("k-4xx"));
		const again = await handler(request("k-4xx"));
		expect(again.status).toBe(409);
		expect(await again.json()).toEqual({ error: "name taken" });
		expect(runs.count).toBe(1);
	});

	it.each([500, 503, 401, 403, 429])("releases the claim on a %i, so the retry runs the route", async (status) => {
		const { store, log } = memoryStore();
		const { handler, runs } = route(store, () => Response.json({ error: "x" }, { status }));
		await handler(request("k-retry"));
		await handler(request("k-retry"));
		expect(runs.count).toBe(2);
		expect(log.filter((l) => l === "release")).toHaveLength(2);
	});

	it("releases the claim when the route throws, and rethrows", async () => {
		const { store, log } = memoryStore();
		const { handler } = route(store, () => {
			throw new Error("boom");
		});
		await expect(handler(request("k-throw"))).rejects.toThrow("boom");
		expect(log).toEqual([`claim user:${PERSON}`, "release"]);
	});

	it("replays a 204 without a body", async () => {
		const { store } = memoryStore();
		const { handler, runs } = route(store, () => new Response(null, { status: 204 }));
		await handler(request("k-204", undefined, "DELETE"));
		const again = await handler(request("k-204", undefined, "DELETE"));
		expect(again.status).toBe(204);
		expect(await again.text()).toBe("");
		expect(runs.count).toBe(1);
	});

	it("does not run the route twice when the body was too large to store", async () => {
		const { store } = memoryStore();
		const big = "x".repeat(CLI_IDEMPOTENCY_MAX_BODY_BYTES + 1);
		const { handler, runs } = route(store, () => new Response(big, { status: 200 }));
		expect((await handler(request("k-big"))).status).toBe(200);
		const again = await handler(request("k-big"));
		expect(again.status).toBe(409);
		expect(await again.json()).toMatchObject({ code: IDEMPOTENCY_CODES.unavailable });
		expect(runs.count).toBe(1);
	});

	it("passes a route that never takes a claim through, storing nothing", async () => {
		const { store, log } = memoryStore();
		let runs = 0;
		const handler = withCliIdempotency(async (_req: Request) => {
			runs++;
			return Response.json({ ok: true });
		}, store);
		await handler(request("k-none"));
		await handler(request("k-none"));
		expect(runs).toBe(2);
		expect(log).toEqual([]);
	});

	it("takes one claim per request, however many times the route authorizes", async () => {
		const { store, log } = memoryStore();
		const handler = withCliIdempotency(async (_req: Request) => {
			expect(await claimCliIdempotency(SESSION)).toBeNull();
			expect(await claimCliIdempotency(SESSION)).toBeNull();
			return Response.json({ ok: true }, { status: 201 });
		}, store);
		await handler(request("k-twice"));
		expect(log).toEqual([`claim user:${PERSON}`, "complete 201"]);
	});
});

describe("claimCliIdempotency", () => {
	it("is a no-op outside a keyed request", async () => {
		expect(await claimCliIdempotency(SESSION)).toBeNull();
	});
});

describe("answerHeldKey", () => {
	const row: StoredIdempotencyRow = {
		state: "completed",
		request_sha256: "a".repeat(64),
		response_status: 201,
		response_content_type: "application/json",
		response_body: { v: 1, kid: "nope", iv: "AAAA", tag: "AAAA", data: "AAAA" },
	};

	it("answers 409 unavailable, never a replay, when the stored body cannot be decrypted", async () => {
		const res = answerHeldKey(row, "a".repeat(64));
		expect(res.status).toBe(409);
		expect(await res.json()).toMatchObject({ code: IDEMPOTENCY_CODES.unavailable });
	});
});
