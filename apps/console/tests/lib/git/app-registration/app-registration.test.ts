// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// The self-hosted App setup (GIT-G8, #6882), without a database: lib/git/app-registration/**.
//
// The spec's acceptance criteria are each a case here:
//   · a non-admin is refused — and the code is never exchanged for them;
//   · a reused or expired state is refused — and the code is never exchanged for it;
//   · a created App receives a verified webhook — the check redelivers the ping and reports verified
//     only on a signature-verified receipt (the receipt itself is the webhook route's, tested in
//     tests/lib/git/webhooks/).

import { describe, expect, it, vi } from "vitest";
import {
	completeRegistrationCallback,
	isRegistrationOutcome,
	type RegistrationCallbackDeps,
	registrationReturnLocation,
} from "@/lib/git/app-registration/callback";
import { type ConvertedApp, convertManifestCode, isManifestCode } from "@/lib/git/app-registration/conversion";
import { instanceAdminEmails, isInstanceAdminEmail } from "@/lib/git/app-registration/instance-admins";
import { selfHostedManifest } from "@/lib/git/app-registration/origin";
import {
	decodeRegistrationState,
	encodeRegistrationState,
	registrationStartSchema,
	registrationStateProblem,
	rowOwner,
} from "@/lib/git/app-registration/state";
import { appSettingsUrl, type RegistrationSummary } from "@/lib/git/app-registration/store";
import { checkWebhook, newestPing, webhookFailureReason } from "@/lib/git/app-registration/webhook-check";
import type { GitAppRegistrationState } from "@/lib/db/schema";
import { fakeGitHub, testApp } from "../github-app/fake-github";

const SECRET = "test-auth-secret-0123456789abcdef";
const NOW = new Date("2026-12-04T11:00:00Z");
const ROW_ID = "3f2b8c1e-5a6d-4e7f-8a9b-0c1d2e3f4a5b";
const DANA = "user-dana";

/** An env reader over a fixed table. */
const envOf = (vars: Record<string, string>) => (key: string) => vars[key];

/** A started setup row. */
function stateRow(over: Partial<GitAppRegistrationState> = {}): GitAppRegistrationState {
	return {
		id: ROW_ID,
		org_id: "org-acme",
		return_slug: "acme",
		started_by: DANA,
		owner_type: "organization",
		owner_login: "acme",
		app_name: "Alethia acme",
		created_at: new Date(NOW.getTime() - 5 * 60_000),
		expires_at: new Date(NOW.getTime() + 55 * 60_000),
		consumed_at: null,
		...over,
	};
}

const CONVERTED: ConvertedApp = {
	appId: "1043218",
	slug: "alethia-acme",
	name: "Alethia acme",
	clientId: "Iv23.client",
	ownerLogin: "acme",
	ownerType: "organization",
	secrets: { private_key: "PEM", webhook_secret: "whsec", client_secret: "cs" },
};

const SUMMARY: RegistrationSummary = {
	id: "reg-1",
	app_id: "1043218",
	slug: "alethia-acme",
	name: "Alethia acme",
	owner_login: "acme",
	owner_type: "organization",
	created_by: DANA,
	created_at: NOW,
};

/** Callback deps where every step succeeds, with spies to assert what ran. */
function deps(over: Partial<RegistrationCallbackDeps> = {}) {
	const convert = vi.fn(async () => ({ ok: true as const, app: CONVERTED }));
	const store = vi.fn(async () => ({ stored: true as const, registration: SUMMARY }));
	const redeem = vi.fn(async () => true);
	const base: RegistrationCallbackDeps = {
		hosted: () => false,
		decode: (s) => decodeRegistrationState(s, SECRET),
		readState: async (id) => (id === ROW_ID ? stateRow() : null),
		isAdmin: async (id) => id === DANA,
		redeem,
		convert,
		store,
		now: NOW,
	};
	return { deps: { ...base, ...over }, convert, store, redeem };
}

const GOOD_STATE = encodeRegistrationState(ROW_ID, SECRET);

describe("instance admins (ALETHIA_INSTANCE_ADMINS)", () => {
	it("parses the list like BREAKGLASS_OPERATORS: trimmed, lower-cased, empties and duplicates dropped", () => {
		const read = envOf({ ALETHIA_INSTANCE_ADMINS: " Dana@Acme.com ,, ops@acme.com,dana@acme.com " });
		expect(instanceAdminEmails(read)).toEqual(["dana@acme.com", "ops@acme.com"]);
	});

	it("is nobody when unset or empty — never the first person to sign up", () => {
		expect(instanceAdminEmails(envOf({}))).toEqual([]);
		expect(isInstanceAdminEmail({ email: "first@acme.com", emailVerified: true }, envOf({ ALETHIA_INSTANCE_ADMINS: "" }))).toBe(false);
	});

	it("counts a listed email only when it is verified, case-insensitively", () => {
		const read = envOf({ ALETHIA_INSTANCE_ADMINS: "dana@acme.com" });
		expect(isInstanceAdminEmail({ email: "DANA@acme.com", emailVerified: true }, read)).toBe(true);
		expect(isInstanceAdminEmail({ email: "dana@acme.com", emailVerified: false }, read)).toBe(false);
		expect(isInstanceAdminEmail({ email: "lee@acme.com", emailVerified: true }, read)).toBe(false);
		expect(isInstanceAdminEmail({ email: null, emailVerified: true }, read)).toBe(false);
	});
});

describe("the console's address", () => {
	it("builds a private App on NEXT_PUBLIC_APP_URL, falling back to BETTER_AUTH_URL", () => {
		const built = selfHostedManifest("Alethia acme", envOf({ NEXT_PUBLIC_APP_URL: "https://alethia.acme.com/" }));
		expect(built.ok && built.manifest.public).toBe(false);
		expect(built.ok && built.manifest.hook_attributes.url).toBe("https://alethia.acme.com/api/webhooks/github");
		expect(built.ok && built.manifest.redirect_url).toBe("https://alethia.acme.com/api/git/app-registration/callback");
		const fallback = selfHostedManifest(undefined, envOf({ BETTER_AUTH_URL: "https://auth.acme.com" }));
		expect(fallback.ok && fallback.origin).toBe("https://auth.acme.com");
	});

	it("names each of the three refusals", () => {
		expect(selfHostedManifest(undefined, envOf({})).ok).toBe(false);
		expect(selfHostedManifest(undefined, envOf({ NEXT_PUBLIC_APP_URL: "http://alethia.acme.internal:3000" }))).toMatchObject({
			ok: false,
			reason: "not_https",
		});
		expect(selfHostedManifest(undefined, envOf({ NEXT_PUBLIC_APP_URL: "https://acme.com/alethia" }))).toMatchObject({
			ok: false,
			reason: "not_an_origin",
		});
	});
});

describe("the start request", () => {
	it("accepts an organization owner and a name of up to 34 characters", () => {
		expect(registrationStartSchema.safeParse({ owner: { kind: "organization", login: "acme-labs" }, name: "Alethia acme", orgSlug: "acme" }).success).toBe(true);
		expect(registrationStartSchema.safeParse({ owner: { kind: "personal" }, name: "x".repeat(34), orgSlug: "acme" }).success).toBe(true);
	});

	it("refuses a login that could leave its path segment, a name over 34, and a slug that is not one", () => {
		for (const login of ["acme/evil", "acme?x=1", "../acme", "a b", ""]) {
			expect(registrationStartSchema.safeParse({ owner: { kind: "organization", login }, name: "A", orgSlug: "acme" }).success).toBe(false);
		}
		expect(registrationStartSchema.safeParse({ owner: { kind: "personal" }, name: "x".repeat(35), orgSlug: "acme" }).success).toBe(false);
		expect(registrationStartSchema.safeParse({ owner: { kind: "personal" }, name: "A", orgSlug: "//evil.example" }).success).toBe(false);
	});
});

describe("the state", () => {
	it("round-trips, and is refused when forged, truncated, re-keyed or not a row id", () => {
		expect(decodeRegistrationState(GOOD_STATE, SECRET)).toBe(ROW_ID);
		expect(decodeRegistrationState(GOOD_STATE, "another-secret")).toBeNull();
		expect(decodeRegistrationState(GOOD_STATE.slice(0, -2), SECRET)).toBeNull();
		expect(decodeRegistrationState(`${ROW_ID}.forged`, SECRET)).toBeNull();
		expect(decodeRegistrationState(encodeRegistrationState("not-a-uuid", SECRET), SECRET)).toBeNull();
		expect(decodeRegistrationState(null, SECRET)).toBeNull();
		expect(decodeRegistrationState("", SECRET)).toBeNull();
	});

	it("is invalid for another person, used once redeemed, expired after the hour", () => {
		expect(registrationStateProblem(stateRow(), DANA, NOW)).toBeNull();
		expect(registrationStateProblem(null, DANA, NOW)).toBe("state_invalid");
		expect(registrationStateProblem(stateRow(), "user-lee", NOW)).toBe("state_invalid");
		expect(registrationStateProblem(stateRow({ consumed_at: NOW }), DANA, NOW)).toBe("state_used");
		expect(registrationStateProblem(stateRow({ expires_at: NOW }), DANA, NOW)).toBe("state_expired");
	});

	it("turns a row's owner back into manifest.ts's owner", () => {
		expect(rowOwner(stateRow())).toEqual({ kind: "organization", login: "acme" });
		expect(rowOwner(stateRow({ owner_type: "user", owner_login: null }))).toEqual({ kind: "personal" });
	});
});

describe("the code exchange", () => {
	const answer = {
		id: 1043218,
		slug: "alethia-acme",
		node_id: "N",
		name: "Alethia acme",
		client_id: "Iv23.client",
		client_secret: "cs",
		webhook_secret: "whsec",
		pem: "-----BEGIN RSA PRIVATE KEY-----",
		owner: { login: "acme", id: 7, type: "Organization" },
		html_url: "https://github.com/apps/alethia-acme",
	};

	it("POSTs the code to GitHub with no credential and keeps only the stored fields", async () => {
		const gh = fakeGitHub({ "POST /app-manifests/abc123/conversions": { status: 201, body: answer } });
		const result = await convertManifestCode("abc123", gh.fetch);
		expect(result).toEqual({
			ok: true,
			app: {
				appId: "1043218",
				slug: "alethia-acme",
				name: "Alethia acme",
				clientId: "Iv23.client",
				ownerLogin: "acme",
				ownerType: "organization",
				secrets: { private_key: answer.pem, webhook_secret: "whsec", client_secret: "cs" },
			},
		});
		expect(gh.requests).toHaveLength(1);
		expect(gh.requests[0]?.authorization).toBeNull();
	});

	it("is refused for a used code, unavailable for a GitHub outage, and never carries GitHub's body", async () => {
		const refused = await convertManifestCode("used", fakeGitHub({ "POST /app-manifests/used/conversions": { status: 404, body: answer } }).fetch);
		expect(refused).toEqual({ ok: false, reason: "refused", status: 404 });
		const down = await convertManifestCode("down", fakeGitHub({ "POST /app-manifests/down/conversions": { status: 502 } }).fetch);
		expect(down).toEqual({ ok: false, reason: "unavailable", status: 502 });
		expect(JSON.stringify(refused)).not.toContain("BEGIN");
	});

	it("never sends a code that could change the path", async () => {
		const gh = fakeGitHub({});
		for (const code of ["../app", "a/b", "a?b", ""]) {
			expect(isManifestCode(code)).toBe(false);
			expect(await convertManifestCode(code, gh.fetch)).toMatchObject({ ok: false, reason: "refused" });
		}
		expect(gh.requests).toHaveLength(0);
	});
});

describe("the registration callback", () => {
	it("creates the App when every check passes, redeeming the state before the exchange", async () => {
		const order: string[] = [];
		const t = deps({
			redeem: async () => {
				order.push("redeem");
				return true;
			},
			convert: async () => {
				order.push("convert");
				return { ok: true, app: CONVERTED };
			},
		});
		const result = await completeRegistrationCallback({ code: "abc123", state: GOOD_STATE }, DANA, t.deps);
		expect(result).toMatchObject({ outcome: "created", returnSlug: "acme", registration: SUMMARY });
		expect(order).toEqual(["redeem", "convert"]);
		expect(t.store).toHaveBeenCalledWith(CONVERTED, DANA);
	});

	it.each([
		["no code", { code: null, state: GOOD_STATE }, "bad_request"],
		["no state", { code: "abc123", state: null }, "bad_request"],
		["a forged state", { code: "abc123", state: `${ROW_ID}.forged` }, "state_invalid"],
	] as const)("answers %s without exchanging anything", async (_name, query, outcome) => {
		const t = deps();
		expect((await completeRegistrationCallback(query, DANA, t.deps)).outcome).toBe(outcome);
		expect(t.convert).not.toHaveBeenCalled();
		expect(t.redeem).not.toHaveBeenCalled();
	});

	it("refuses another person's state as invalid, and tells them nothing about where it came from", async () => {
		const t = deps({ isAdmin: async () => true });
		const result = await completeRegistrationCallback({ code: "abc123", state: GOOD_STATE }, "user-lee", t.deps);
		expect(result).toEqual({ outcome: "state_invalid", returnSlug: null });
		expect(t.convert).not.toHaveBeenCalled();
	});

	it("refuses a reused state and an expired state, and exchanges nothing", async () => {
		for (const [row, outcome] of [
			[stateRow({ consumed_at: NOW }), "state_used"],
			[stateRow({ expires_at: new Date(NOW.getTime() - 1) }), "state_expired"],
		] as const) {
			const t = deps({ readState: async () => row });
			expect(await completeRegistrationCallback({ code: "abc123", state: GOOD_STATE }, DANA, t.deps)).toEqual({ outcome, returnSlug: "acme" });
			expect(t.convert).not.toHaveBeenCalled();
		}
	});

	it("refuses a person no longer in ALETHIA_INSTANCE_ADMINS, and exchanges nothing", async () => {
		const t = deps({ isAdmin: async () => false });
		expect((await completeRegistrationCallback({ code: "abc123", state: GOOD_STATE }, DANA, t.deps)).outcome).toBe("not_admin");
		expect(t.redeem).not.toHaveBeenCalled();
		expect(t.convert).not.toHaveBeenCalled();
	});

	it("answers state_used to the callback that loses the redemption race", async () => {
		const t = deps({ redeem: async () => false });
		expect((await completeRegistrationCallback({ code: "abc123", state: GOOD_STATE }, DANA, t.deps)).outcome).toBe("state_used");
		expect(t.convert).not.toHaveBeenCalled();
	});

	it("reports a failed exchange and does not retry it", async () => {
		const convert = vi.fn(async () => ({ ok: false as const, reason: "refused" as const, status: 422 }));
		const t = deps({ convert });
		expect((await completeRegistrationCallback({ code: "abc123", state: GOOD_STATE }, DANA, t.deps)).outcome).toBe("exchange_failed");
		expect(convert).toHaveBeenCalledTimes(1);
		expect(t.store).not.toHaveBeenCalled();
	});

	it("keeps the first App and names the later one so it can be deleted", async () => {
		const t = deps({ store: async () => ({ stored: false, existing: { ...SUMMARY, slug: "alethia-acme-2" } }) });
		const result = await completeRegistrationCallback({ code: "abc123", state: GOOD_STATE }, DANA, t.deps);
		expect(result).toEqual({
			outcome: "already_registered",
			returnSlug: "acme",
			discarded: { slug: "alethia-acme", ownerLogin: "acme", ownerType: "organization" },
		});
		expect(JSON.stringify(result)).not.toMatch(/whsec|PEM|"cs"/);
	});

	it("exchanges nothing on the hosted service", async () => {
		const t = deps({ hosted: () => true });
		expect((await completeRegistrationCallback({ code: "abc123", state: GOOD_STATE }, DANA, t.deps)).outcome).toBe("bad_request");
		expect(t.convert).not.toHaveBeenCalled();
	});

	it("lands every outcome on the GitHub sheet of the org the setup started from", () => {
		expect(registrationReturnLocation({ outcome: "created", returnSlug: "acme" })).toBe(
			"/acme/~/connectors?connect=github&github_app_registration=created",
		);
		expect(
			registrationReturnLocation({
				outcome: "already_registered",
				returnSlug: "acme",
				discarded: { slug: "alethia-acme", ownerLogin: "acme", ownerType: "organization" },
			}),
		).toBe("/acme/~/connectors?connect=github&github_app_registration=already_registered&discarded_app=alethia-acme");
		expect(registrationReturnLocation({ outcome: "state_invalid", returnSlug: null })).toBe("/dashboard?github_app_registration=state_invalid");
		expect(isRegistrationOutcome("created")).toBe(true);
		expect(isRegistrationOutcome("bound")).toBe(false);
	});
});

describe("the App's settings page", () => {
	it("is under the organization for an organization's App, under the person's settings otherwise", () => {
		expect(appSettingsUrl({ slug: "alethia-acme", ownerLogin: "acme", ownerType: "organization" })).toBe(
			"https://github.com/organizations/acme/settings/apps/alethia-acme",
		);
		expect(appSettingsUrl({ slug: "alethia-dana", ownerLogin: "dana", ownerType: "user" })).toBe(
			"https://github.com/settings/apps/alethia-dana",
		);
	});
});

describe("the webhook check", () => {
	const app = { ...testApp(), registrationId: "reg-1" };
	const ping = (id: number, status_code: number, at: string) => ({
		id,
		guid: "g-1",
		event: "ping",
		action: null,
		status: status_code === 0 ? "timed out" : "OK",
		status_code,
		delivered_at: at,
		redelivery: id !== 1,
		duration: 0.1,
		installation_id: null,
		repository_id: null,
	});
	const instant = { sleep: async () => {}, now: () => NOW };

	it("is verified without asking GitHub when a signature-verified ping is already on record", async () => {
		const gh = fakeGitHub({});
		const state = await checkWebhook(app, { ...instant, fetchImpl: gh.fetch, readReceipt: async () => NOW });
		expect(state).toEqual({ state: "verified", checkedAt: NOW.toISOString() });
		expect(gh.requests).toHaveLength(0);
	});

	it("redelivers the newest ping with the App's JWT and is verified once the receipt arrives", async () => {
		const gh = fakeGitHub({
			"GET /app/hook/deliveries": { body: [ping(1, 503, "2026-12-04T10:59:00Z")] },
			"POST /app/hook/deliveries/1/attempts": { status: 202, body: {} },
		});
		let reads = 0;
		const state = await checkWebhook(app, {
			...instant,
			fetchImpl: gh.fetch,
			readReceipt: async () => (++reads >= 3 ? NOW : null),
		});
		expect(state.state).toBe("verified");
		expect(gh.requests.map((r) => `${r.method} ${r.url.pathname}`)).toEqual([
			"GET /app/hook/deliveries",
			"POST /app/hook/deliveries/1/attempts",
		]);
		expect(gh.requests.every((r) => r.authorization?.startsWith("Bearer ey"))).toBe(true);
	});

	it("says why when the redelivery produced no receipt", async () => {
		let listed = 0;
		const gh = fakeGitHub({
			"GET /app/hook/deliveries": () => ({
				body: listed++ === 0 ? [ping(1, 503, "2026-12-04T10:59:00Z")] : [ping(1, 503, "2026-12-04T10:59:00Z"), ping(2, 0, "2026-12-04T11:00:05Z")],
			}),
			"POST /app/hook/deliveries/1/attempts": { status: 202, body: {} },
		});
		const state = await checkWebhook(app, { ...instant, fetchImpl: gh.fetch, readReceipt: async () => null }, 3_000);
		expect(state).toEqual({ state: "failed", reason: "unreachable", statusCode: 0, checkedAt: "2026-12-04T11:00:05Z" });
	});

	it("reports no ping and an unavailable GitHub as unknown, not as a failure", async () => {
		const none = fakeGitHub({ "GET /app/hook/deliveries": { body: [] } });
		expect(await checkWebhook(app, { ...instant, fetchImpl: none.fetch, readReceipt: async () => null })).toEqual({ state: "unknown", reason: "no_ping" });
		const down = fakeGitHub({ "GET /app/hook/deliveries": { status: 502 } });
		expect(await checkWebhook(app, { ...instant, fetchImpl: down.fetch, readReceipt: async () => null })).toEqual({
			state: "unknown",
			reason: "github_unavailable",
		});
	});

	it("maps each answer GitHub saw to one reason", () => {
		expect(webhookFailureReason(0)).toBe("unreachable");
		expect(webhookFailureReason(401)).toBe("signature_rejected");
		expect(webhookFailureReason(403)).toBe("refused");
		expect(webhookFailureReason(404)).toBe("not_found");
		expect(webhookFailureReason(502)).toBe("server_error");
		expect(webhookFailureReason(200)).toBe("answered_elsewhere");
		expect(webhookFailureReason(302)).toBe("unexpected");
		expect(newestPing([ping(1, 0, "2026-12-04T10:00:00Z"), ping(2, 0, "2026-12-04T10:05:00Z")])?.id).toBe(2);
	});
});
