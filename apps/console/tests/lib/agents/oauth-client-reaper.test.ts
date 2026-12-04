// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// The OAuth-client reaper's rule (#8782), rendered without a connection, and the staff view's pure
// helpers. drizzle's QueryBuilder renders the dialect, so these assert the EMITTED predicate: every
// condition that keeps a used client alive must be in it. What the predicate then does to real rows
// — a client with a token, a consent or a grant survives; one a second past the age survives; a run
// twice deletes nothing the second time — is tests/integration/oauth-client-reaper.test.ts.

import { QueryBuilder } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/postgres-js";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	OAUTH_CLIENT_REAP_AGE_MS,
	oauthClientReapCutoff,
	reapableClientWhere,
	startOAuthClientReaper,
} from "@/lib/agents/oauth-client-reaper";
import { lastTokenIssuedAt, liveGrantCount, redirectHostsOf, registrationOf } from "@/lib/agents/oauth-clients";
import { oauthClient } from "@/lib/db/schema";

const NOW = new Date("2026-12-04T12:00:00.000Z");

/** The reap predicate rendered as SQL, with its bound parameters. */
function rendered(now: Date) {
	return new QueryBuilder({ casing: "snake_case" }).select({ id: oauthClient.id }).from(oauthClient).where(reapableClientWhere(now)).toSQL();
}

describe("the reap age", () => {
	it("is seven days", () => {
		expect(OAUTH_CLIENT_REAP_AGE_MS).toBe(7 * 24 * 60 * 60 * 1000);
	});

	it("puts the cutoff exactly seven days before the tick, compared strictly", () => {
		expect(oauthClientReapCutoff(NOW).toISOString()).toBe("2026-11-27T12:00:00.000Z");
		const { sql, params } = rendered(NOW);
		// Strictly older: a client registered at the cutoff instant itself is kept.
		expect(sql).toContain('"oauth_client"."created_at" < $');
		expect(params).toContainEqual(oauthClientReapCutoff(NOW).toISOString());
	});
});

describe("the reap predicate keeps every client that was ever used, or was never dynamic", () => {
	const { sql } = rendered(NOW);

	it("reaps only dynamic registrations: a CIMD client is never a candidate", () => {
		expect(sql).toContain('"oauth_client"."client_discovery_id" is null');
	});

	it("never reaps a client marked skip-consent", () => {
		expect(sql).toContain('"oauth_client"."skip_consent" is not true');
	});

	it.each([
		["an access token", '"oauth_access_token"'],
		["a refresh token", '"oauth_refresh_token"'],
		["a consent", '"oauth_consent"'],
		["a consent grant", '"agent_oauth_grants"'],
	])("never reaps a client with %s, live, expired or revoked alike", (_what, table) => {
		// One NOT EXISTS per table, correlated on the client id, and with no condition on expiry or
		// revocation: any row at all means a person authorized this client.
		const clause = new RegExp(`not exists \\(select 1 from ${table} where ${table}\\."client_id" = "oauth_client"\\."client_id"\\)`);
		expect(sql).toMatch(clause);
	});
});

describe("startOAuthClientReaper", () => {
	afterEach(() => {
		if (globalThis.__alethiaOAuthClientReaper) clearInterval(globalThis.__alethiaOAuthClientReaper);
		globalThis.__alethiaOAuthClientReaper = undefined;
		vi.unstubAllEnvs();
	});

	it("starts nothing without a database", () => {
		vi.stubEnv("ALETHIA_DATABASE_URL", "");
		startOAuthClientReaper();
		expect(globalThis.__alethiaOAuthClientReaper).toBeUndefined();
	});

	it("starts one interval, however often it is called", () => {
		vi.stubEnv("ALETHIA_DATABASE_URL", "postgres://unused.invalid/db");
		startOAuthClientReaper();
		const first = globalThis.__alethiaOAuthClientReaper;
		expect(first).toBeDefined();
		startOAuthClientReaper();
		expect(globalThis.__alethiaOAuthClientReaper).toBe(first);
	});
});

describe("the staff view's helpers", () => {
	it("names the registration by the discovery tag", () => {
		expect(registrationOf("cimd")).toBe("cimd");
		expect(registrationOf(null)).toBe("dynamic");
	});

	it("lists each redirect host once and skips what is not a URL", () => {
		expect(
			redirectHostsOf([
				"https://claude.ai/api/mcp/auth_callback",
				"https://claude.ai/other",
				"http://127.0.0.1:33418/callback",
				"not a url",
			]),
		).toEqual(["claude.ai", "127.0.0.1:33418"]);
	});
});

describe("the staff list's per-client aggregates", () => {
	// Rendered through the same drizzle configuration the service database uses, as the list's own
	// single-table select. A raw `sql` correlation here once rendered `"client_id" = "client_id"`, so
	// every client showed the newest token of ANY client (caught by the integration test, #8814).
	const db = drizzle.mock({ casing: "snake_case" });
	const rendered = db.select({ id: oauthClient.id, last: lastTokenIssuedAt, grants: liveGrantCount }).from(oauthClient).toSQL().sql;

	it.each([['"oauth_access_token"'], ['"oauth_refresh_token"'], ['"agent_oauth_grants"']])(
		"correlates the %s subquery on the row's own client id",
		(table) => {
			expect(rendered).toContain(`${table}."client_id" = "oauth_client"."client_id"`);
		},
	);

	it("never compares an unqualified client id with itself", () => {
		expect(rendered).not.toContain('"client_id" = "client_id"');
	});
});
