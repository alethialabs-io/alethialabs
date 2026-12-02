// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Integration: a GitHub App install REQUEST waiting for an owner (lib/git/github-app/install-requests.ts,
// #8484), against real Postgres, through the same app-role path the install callback and the
// connectors board use. The unit half — when the callback records one, and what it is matched to —
// is tests/lib/git/github-app/install-callback.test.ts.

import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";
import { getServiceDb } from "@/lib/db";
import { gitInstallRequests } from "@/lib/db/schema";
import {
	type GitHubInstallRequest,
	readPendingInstallRequest,
	recordInstallRequest,
	resolveInstallRequestsForAccount,
	resolveInstallRequestsForOrg,
} from "@/lib/git/github-app/install-requests";
import { fakeGitHub, testApp } from "@/tests/lib/git/github-app/fake-github";
import { APP_ROLE_DISTINCT, describeIfDb } from "./db";

// Community tenancy: orgId === userId (personal org).
const ORG_A = randomUUID();
const ORG_B = randomUUID();
const A = { userId: ORG_A, orgId: ORG_A };
const B = { userId: ORG_B, orgId: ORG_B };
const ACCOUNT = `${Date.now()}`;

/** GitHub's record of a request on ACCOUNT. */
function matched(requestId: string): GitHubInstallRequest {
	return {
		requestId,
		account: { id: ACCOUNT, login: "acme" },
		requester: { id: "42", login: "me" },
		createdAt: new Date().toISOString(),
	};
}

/** Every request row of `org`, oldest first. */
async function rowsOf(org: string) {
	const rows = await getServiceDb().select().from(gitInstallRequests).where(eq(gitInstallRequests.org_id, org));
	return rows.sort((x, y) => x.created_at.getTime() - y.created_at.getTime());
}

describeIfDb("GitHub App install requests (#8484)", () => {
	afterAll(async () => {
		await getServiceDb().delete(gitInstallRequests).where(inArray(gitInstallRequests.org_id, [ORG_A, ORG_B]));
	});

	describe.skipIf(!APP_ROLE_DISTINCT)("on the app role", () => {
		it("records a request, shows it to its org only, and a second request supersedes the first", async () => {
			await recordInstallRequest(A, null, null);
			expect(await readPendingInstallRequest(B)).toBeNull();
			const first = await readPendingInstallRequest(A);
			expect(first).toMatchObject({ accountLogin: null, requesterLogin: null, requestedBy: ORG_A });

			await recordInstallRequest(A, null, matched("901"));
			const second = await readPendingInstallRequest(A);
			expect(second).toMatchObject({ accountLogin: "acme", requesterLogin: "me" });
			expect(second?.id).not.toBe(first?.id);
			expect((await rowsOf(ORG_A)).map((r) => r.resolution)).toEqual(["superseded", null]);
		});

		it("an owner's approval on the requested account resolves it, and nothing else", async () => {
			await recordInstallRequest(B, null, { ...matched("902"), account: { id: "other", login: "else" } });
			expect(await resolveInstallRequestsForAccount(null, ACCOUNT)).toBe(1);
			expect(await readPendingInstallRequest(A)).toBeNull();
			expect((await rowsOf(ORG_A)).at(-1)?.resolution).toBe("approved");
			expect(await readPendingInstallRequest(B)).not.toBeNull();
			// A registered App's approval does not touch a request for the hosted App.
			expect(await resolveInstallRequestsForAccount(randomUUID(), "other")).toBe(0);
		});

		it("binding an installation in the org resolves its pending request as installed", async () => {
			await resolveInstallRequestsForOrg(B, null);
			expect(await readPendingInstallRequest(B)).toBeNull();
			expect((await rowsOf(ORG_B)).at(-1)?.resolution).toBe("installed");
		});

		it("a request GitHub no longer lists is withdrawn; one it still lists stays, and an outage changes nothing", async () => {
			await recordInstallRequest(A, null, matched("903"));
			const later = new Date(Date.now() + 10 * 60_000);
			const loadApp = async () => testApp();

			const down = fakeGitHub({ "GET /app/installation-requests": { status: 503 } });
			expect(await readPendingInstallRequest(A, { loadApp, fetchImpl: down.fetch, now: later })).not.toBeNull();

			const listed = fakeGitHub({
				"GET /app/installation-requests": {
					body: [{ id: 903, account: { id: Number(ACCOUNT), login: "acme" }, requester: { id: 42, login: "me" }, created_at: later.toISOString() }],
				},
			});
			expect(await readPendingInstallRequest(A, { loadApp, fetchImpl: listed.fetch, now: later })).not.toBeNull();

			const gone = fakeGitHub({ "GET /app/installation-requests": { body: [] } });
			const muchLater = new Date(later.getTime() + 10 * 60_000);
			expect(await readPendingInstallRequest(A, { loadApp, fetchImpl: gone.fetch, now: muchLater })).toBeNull();
			expect((await rowsOf(ORG_A)).at(-1)?.resolution).toBe("withdrawn");
		});

		it("an expired request is not shown", async () => {
			await recordInstallRequest(A, null, null);
			expect(await readPendingInstallRequest(A, { now: new Date(Date.now() + 15 * 86_400_000) })).toBeNull();
		});
	});
});
