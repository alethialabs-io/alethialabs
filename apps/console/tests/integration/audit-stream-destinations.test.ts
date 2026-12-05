// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Integration (EDN-E8, real Postgres): the destination write path (lib/audit-stream/destinations.ts)
// that the console's actions and the CLI share.
//
//   1. No read returns the secret: the list carries `hasSecret` and nothing of the sealed envelope,
//      while the row itself holds a sealed secret that opens to what was saved.
//   2. At most three destinations per organization (Q28).
//   3. An organization without the `auditStream` entitlement cannot create or resume a destination,
//      and can still pause and delete one (a lapsed organization can stop a stream).
//   4. An edit keeps the secret unless a new one is given, and re-validates: an `invalid`
//      destination becomes `active` with its failures cleared and is due at once.
//   5. Another organization's destination is answered as an unknown one.
//
// The address check is the SSRF guard's, which resolves the host; this file sets the self-managed
// switch that allows private destinations so no lookup leaves the runner. The guard's own refusals
// are covered by its tests.

import { randomBytes, randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

vi.hoisted(() => {
	// vi.hoisted runs before the imports bind, so the global Web Crypto, not node:crypto's export.
	process.env.ALETHIA_CRED_ENCRYPTION_KEY ||= Buffer.from(
		crypto.getRandomValues(new Uint8Array(32)),
	).toString("base64");
	process.env.ALETHIA_AUDIT_STREAM_ALLOW_PRIVATE_DESTINATIONS = "1";
});

import { ActionRefusal } from "@/lib/actions/result";
import {
	createAuditStreamDestinationAs,
	deleteAuditStreamDestinationAs,
	listAuditStreamDestinations,
	revalidateAuditStreamDestinationAs,
	setAuditStreamDestinationEnabledAs,
	updateAuditStreamDestinationAs,
} from "@/lib/audit-stream/destinations";
import type { Actor } from "@/lib/authz/types";
import { COMMUNITY_ENTITLEMENTS } from "@/lib/billing/plan";
import { decryptSecret } from "@/lib/crypto/secrets";
import { getServiceDb } from "@/lib/db";
import { auditStreamDestination, authzActivityLog, organization, user } from "@/lib/db/schema";
import { describeIfDb, purgeAuthzActivityLog } from "./db";

const ORG = randomUUID();
const OTHER = randomUUID();
const USER = randomUUID();
const SECRET = `whsec_${randomBytes(16).toString("hex")}`;

const entitled: Actor = {
	credential: "session",
	userId: USER,
	orgId: ORG,
	entitlements: { ...COMMUNITY_ENTITLEMENTS, auditStream: true },
};
const lapsed: Actor = { ...entitled, entitlements: COMMUNITY_ENTITLEMENTS };
const outsider: Actor = { ...entitled, orgId: OTHER };

/** The refusal a call is answered with, as `kind: message`. */
async function refusal(call: Promise<unknown>): Promise<string> {
	try {
		await call;
	} catch (err) {
		if (err instanceof ActionRefusal) return `${err.kind}: ${err.message}`;
		throw err;
	}
	return "no refusal";
}

describeIfDb("audit-stream destinations (real Postgres)", () => {
	beforeAll(async () => {
		await getServiceDb().insert(user).values({ id: USER, email: `it-asd-${USER}@example.test` });
		await getServiceDb()
			.insert(organization)
			.values([
				{ id: ORG, name: `it-asd-${ORG.slice(0, 8)}` },
				{ id: OTHER, name: `it-asd-${OTHER.slice(0, 8)}` },
			]);
	});

	afterAll(async () => {
		await getServiceDb().delete(organization).where(inArray(organization.id, [ORG, OTHER]));
		await getServiceDb().delete(user).where(eq(user.id, USER));
		await purgeAuthzActivityLog(inArray(authzActivityLog.org_id, [ORG, OTHER]));
	});

	it("never returns the secret, and seals what was saved", async () => {
		const view = await createAuditStreamDestinationAs(entitled, {
			name: "siem",
			config: { kind: "webhook", url: "https://receiver.example.com/audit", format: "ndjson" },
			secret: SECRET,
		});
		expect(view).toMatchObject({ name: "siem", kind: "webhook", hasSecret: true, state: "active", enabled: true });
		const listed = JSON.stringify(await listAuditStreamDestinations(ORG));
		expect(listed).not.toContain(SECRET);
		for (const key of ['"secret"', '"iv"', '"tag"', '"data"']) expect(listed).not.toContain(key);
		expect(JSON.stringify(view)).not.toContain(SECRET);

		const [row] = await getServiceDb()
			.select({ secret: auditStreamDestination.secret })
			.from(auditStreamDestination)
			.where(eq(auditStreamDestination.id, view.id));
		expect(row?.secret).not.toBeNull();
		expect(row?.secret ? decryptSecret(row.secret) : null).toEqual({ value: SECRET });
	});

	it("allows at most three destinations per organization", async () => {
		await createAuditStreamDestinationAs(entitled, { name: "dd", config: { kind: "datadog", site: "datadoghq.eu" }, secret: SECRET });
		await createAuditStreamDestinationAs(entitled, {
			name: "splunk",
			config: { kind: "splunk_hec", url: "https://splunk.example.com:8088/services/collector/event" },
			secret: SECRET,
		});
		expect(
			await refusal(
				createAuditStreamDestinationAs(entitled, { name: "fourth", config: { kind: "datadog", site: "datadoghq.com" }, secret: SECRET }),
			),
		).toMatch(/^conflict: An organization can have at most 3/);
		expect(await listAuditStreamDestinations(ORG)).toHaveLength(3);
	});

	it("refuses creating or resuming without the entitlement, and still lets a lapsed org pause and delete", async () => {
		expect(
			await refusal(
				createAuditStreamDestinationAs(lapsed, { name: "x", config: { kind: "datadog", site: "datadoghq.com" }, secret: SECRET }),
			),
		).toBe("entitlement: Audit-log streaming requires an Enterprise plan.");
		const [first] = await listAuditStreamDestinations(ORG);
		if (!first) throw new Error("no destination");
		const paused = await setAuditStreamDestinationEnabledAs(lapsed, { id: first.id, enabled: false });
		expect(paused.enabled).toBe(false);
		expect(await refusal(setAuditStreamDestinationEnabledAs(lapsed, { id: first.id, enabled: true }))).toMatch(/^entitlement: /);
		const resumed = await setAuditStreamDestinationEnabledAs(entitled, { id: first.id, enabled: true });
		expect(resumed.enabled).toBe(true);
	});

	it("keeps the secret across an edit and re-validates an invalid destination", async () => {
		const [first] = await listAuditStreamDestinations(ORG);
		if (!first) throw new Error("no destination");
		await getServiceDb()
			.update(auditStreamDestination)
			.set({ state: "invalid", consecutive_failures: 3, last_error: "The webhook answered HTTP 401", next_attempt_at: null })
			.where(eq(auditStreamDestination.id, first.id));
		const edited = await updateAuditStreamDestinationAs(entitled, { id: first.id, name: "siem-renamed" });
		expect(edited).toMatchObject({ name: "siem-renamed", hasSecret: true, state: "active", consecutiveFailures: 0, lastError: null });
		expect(edited.nextAttemptAt).not.toBeNull();
		const [row] = await getServiceDb()
			.select({ secret: auditStreamDestination.secret })
			.from(auditStreamDestination)
			.where(eq(auditStreamDestination.id, first.id));
		expect(row?.secret ? decryptSecret(row.secret) : null).toEqual({ value: SECRET });

		await getServiceDb().update(auditStreamDestination).set({ state: "invalid" }).where(eq(auditStreamDestination.id, first.id));
		expect((await revalidateAuditStreamDestinationAs(entitled, first.id)).state).toBe("active");
		expect(
			await refusal(
				updateAuditStreamDestinationAs(entitled, { id: first.id, config: { kind: "datadog", site: "datadoghq.com" } }),
			),
		).toMatch(/^conflict: A destination's kind cannot change/);
	});

	it("answers another organization's destination as an unknown one, and deletes its own", async () => {
		const [first] = await listAuditStreamDestinations(ORG);
		if (!first) throw new Error("no destination");
		expect(await refusal(deleteAuditStreamDestinationAs(outsider, first.id))).toBe("not-found: Destination not found");
		expect(await refusal(updateAuditStreamDestinationAs(outsider, { id: first.id, name: "x" }))).toBe("not-found: Destination not found");
		await deleteAuditStreamDestinationAs(lapsed, first.id);
		expect((await listAuditStreamDestinations(ORG)).map((d) => d.id)).not.toContain(first.id);
	});
});
