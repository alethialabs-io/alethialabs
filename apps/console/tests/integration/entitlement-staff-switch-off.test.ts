// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Integration (real Postgres): the staff incident switch-off (lib/entitlements/staff.ts).
//
//   1. A switch-off writes a committed attempt row, the grant and a result row, then emails the owners
//      with the owner notice (never staff's internal reason) and logs how many it reached.
//   2. A refused attempt (an organization that does not exist, a feature already off, an end that is
//      not in the future) writes no grant and no email, but IS on the operator log: attempt, then a
//      result with `refused: <reason>`.
//   3. A mail failure does not undo it: the grant stands and the operator log says nobody was reached.
//   4. Revoking a switch-off needs an owner notice, ends the grant once, is logged, and emails the
//      owners; revoking a staff enable tells nobody; a contract or experiment grant is not staff's to
//      revoke, and the refusal is logged.

import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, it, type Mock, vi } from "vitest";
import { getServiceDb } from "@/lib/db";
import { entitlementGrant, type EntitlementGrantInsert, organization, platformAudit } from "@/lib/db/schema";
import { readLiveGrants } from "@/lib/entitlements/ledger";
import { ENTITLEMENT_AUDIT_ACTIONS, type OwnerMailer, revokeLedgerGrant, switchOffFeature } from "@/lib/entitlements/staff";
import { describeIfDb } from "./db";

const ORG = randomUUID();
const STAFF = "operator@alethialabs.io";
const NOW = new Date("2027-01-15T12:00:00.000Z");
const REASON = "Alert channels relayed phishing links to third parties (ticket INC-42, source 203.0.113.9)";
const NOTICE = "Your alert channels were used to send messages to people outside your organization.";

/** A mailer that reports `sent` owners reached, recording what it was asked to send. */
function mailer(sent: number): Mock<OwnerMailer> {
	return vi.fn<OwnerMailer>(async () => sent);
}

/** The operator-log rows with `action` for `orgId` (default `ORG`), oldest first. */
async function auditRows(action: string, orgId: string = ORG) {
	return getServiceDb()
		.select()
		.from(platformAudit)
		.where(and(eq(platformAudit.targetOrgId, orgId), eq(platformAudit.action, action)))
		.orderBy(platformAudit.id);
}

/** Records a grant for `ORG` directly, with `over` applied, and answers its id. */
async function seedGrant(over: Partial<EntitlementGrantInsert>): Promise<string> {
	const [row] = await getServiceDb()
		.insert(entitlementGrant)
		.values({
			organizationId: ORG,
			featureKey: "teams",
			effect: "enable",
			source: "staff",
			catalogLine: "community",
			catalogVersion: "1",
			validFrom: NOW,
			reason: "Goodwill while the customer migrates",
			createdBy: STAFF,
			...over,
		})
		.returning({ id: entitlementGrant.id });
	return row.id;
}

describeIfDb("staff incident switch-off", () => {
	beforeAll(async () => {
		await getServiceDb().insert(organization).values({ id: ORG, name: "Switch-off org", slug: `switch-off-${ORG.slice(0, 8)}` });
	});
	afterAll(async () => {
		await getServiceDb().delete(organization).where(eq(organization.id, ORG));
	});

	it("records the attempt, the switch-off and its result, then tells the owners in their own words", async () => {
		const send = mailer(2);
		const result = await switchOffFeature(
			{ organizationId: ORG, featureKey: "teams", incident: "abuse", reason: REASON, ownerNotice: NOTICE },
			STAFF,
			NOW,
			send,
		);
		if (!result.ok) throw new Error(`refused: ${result.reason}`);
		expect(result.ownersEmailed).toBe(2);
		expect(result.grant).toMatchObject({
			organizationId: ORG,
			featureKey: "teams",
			effect: "disable",
			source: "staff",
			incident: "abuse",
			reason: REASON,
			createdBy: STAFF,
			catalogLine: "community",
			catalogVersion: "1",
			validUntil: null,
		});

		const acts = await auditRows(ENTITLEMENT_AUDIT_ACTIONS.switchOff);
		expect(acts.map((r) => [r.phase, r.outcome, r.actorEmail, r.reason])).toEqual([
			["attempt", null, STAFF, REASON],
			["result", "ok", STAFF, REASON],
		]);
		expect(acts[0].input).toMatchObject({ featureKey: "teams", incident: "abuse" });

		expect(send).toHaveBeenCalledTimes(1);
		const [orgId, notice] = send.mock.calls[0];
		expect(orgId).toBe(ORG);
		const text = JSON.stringify(notice);
		expect(text).toContain(NOTICE);
		expect(text).toContain("an abuse incident");
		// Staff's internal record never reaches a customer's mailbox.
		expect(text).not.toContain("INC-42");
		expect(text).not.toContain("203.0.113.9");

		const told = await auditRows(ENTITLEMENT_AUDIT_ACTIONS.notice);
		expect(told.at(-1)).toMatchObject({ outcome: "ok", detail: "2 owner(s) emailed" });

		expect((await readLiveGrants(ORG, NOW)).map((g) => g.id)).toEqual([result.grant.id]);
	});

	it("puts every refused attempt on the operator log, and writes no grant and no email for it", async () => {
		const send = mailer(1);
		const input = { organizationId: ORG, featureKey: "teams" as const, incident: "security" as const, reason: REASON, ownerNotice: NOTICE };
		const before = (await auditRows(ENTITLEMENT_AUDIT_ACTIONS.switchOff)).length;

		expect(await switchOffFeature(input, STAFF, NOW, send)).toEqual({ ok: false, reason: "already_off" });
		expect(await switchOffFeature({ ...input, featureKey: "alerting", until: "2027-01-01T00:00:00.000Z" }, STAFF, NOW, send)).toEqual({
			ok: false,
			reason: "until_not_future",
		});
		const after = await auditRows(ENTITLEMENT_AUDIT_ACTIONS.switchOff);
		expect(after.slice(before).map((r) => [r.phase, r.outcome, r.detail ?? null])).toEqual([
			["attempt", null, null],
			["result", "error", "refused: already_off"],
			["attempt", null, null],
			["result", "error", "refused: until_not_future"],
		]);

		const nowhere = randomUUID();
		expect(await switchOffFeature({ ...input, organizationId: nowhere }, STAFF, NOW, send)).toEqual({ ok: false, reason: "org_not_found" });
		expect((await auditRows(ENTITLEMENT_AUDIT_ACTIONS.switchOff, nowhere)).map((r) => [r.phase, r.outcome, r.detail ?? null])).toEqual([
			["attempt", null, null],
			["result", "error", "refused: org_not_found"],
		]);

		expect(send).not.toHaveBeenCalled();
		expect((await readLiveGrants(ORG, NOW)).map((g) => g.featureKey)).toEqual(["teams"]);
	});

	it("stands when the owner email fails, and the operator log says nobody was reached", async () => {
		const send = vi.fn<OwnerMailer>(async () => {
			throw new Error("mail provider down");
		});
		const result = await switchOffFeature(
			{ organizationId: ORG, featureKey: "alerting", incident: "security", reason: REASON, ownerNotice: NOTICE, until: "2027-02-01T00:00:00.000Z" },
			STAFF,
			NOW,
			send,
		);
		if (!result.ok) throw new Error(`refused: ${result.reason}`);
		expect(result.ownersEmailed).toBe(0);
		expect(result.grant.validUntil?.toISOString()).toBe("2027-02-01T00:00:00.000Z");
		const told = await auditRows(ENTITLEMENT_AUDIT_ACTIONS.notice);
		expect(told.at(-1)).toMatchObject({ outcome: "error", detail: "the owner email could not be sent" });
	});

	it("brings a feature back only with an owner notice, once, logged and told", async () => {
		const [off] = await getServiceDb()
			.select({ id: entitlementGrant.id })
			.from(entitlementGrant)
			.where(and(eq(entitlementGrant.organizationId, ORG), eq(entitlementGrant.featureKey, "teams")));
		const send = mailer(1);
		const reason = "Abuse stopped; customer rotated their channels";
		expect(await revokeLedgerGrant({ grantId: off.id, reason }, STAFF, NOW, send)).toEqual({ ok: false, reason: "notice_required" });
		const back = await revokeLedgerGrant({ grantId: off.id, reason, ownerNotice: "Thank you for rotating your channels." }, STAFF, NOW, send);
		if (!back.ok) throw new Error(`refused: ${back.reason}`);
		expect(back.ownersEmailed).toBe(1);
		expect(back.grant).toMatchObject({ revokedBy: STAFF, revokedReason: reason });
		expect(JSON.stringify(send.mock.calls[0][1])).toContain("Thank you for rotating your channels.");
		expect(await revokeLedgerGrant({ grantId: off.id, reason: "a second time, by mistake" }, STAFF, NOW, send)).toEqual({
			ok: false,
			reason: "already_revoked",
		});
		const revokes = await auditRows(ENTITLEMENT_AUDIT_ACTIONS.revoke);
		expect(revokes.map((r) => [r.phase, r.outcome, r.detail ?? null])).toEqual([
			["attempt", null, null],
			["result", "error", "refused: notice_required"],
			["attempt", null, null],
			["result", "ok", null],
			["attempt", null, null],
			["result", "error", "refused: already_revoked"],
		]);
		expect((await readLiveGrants(ORG, NOW)).map((g) => g.featureKey)).toEqual(["alerting"]);
	});

	it("revokes a staff enable without telling anyone, and refuses a contract or experiment grant", async () => {
		const send = mailer(3);
		const goodwill = await seedGrant({});
		const done = await revokeLedgerGrant({ grantId: goodwill, reason: "Migration finished; goodwill ends" }, STAFF, NOW, send);
		if (!done.ok) throw new Error(`refused: ${done.reason}`);
		expect(done.ownersEmailed).toBeNull();

		const contract = await seedGrant({ source: "contract", reason: "Order form 2027-003 includes teams" });
		const experiment = await seedGrant({ source: "experiment", sourceRef: "teams-on-hobby:on", featureKey: "alerting", reason: "Experiment" });
		for (const grantId of [contract, experiment]) {
			expect(await revokeLedgerGrant({ grantId, reason: "staff should not take this away" }, STAFF, NOW, send)).toEqual({
				ok: false,
				reason: "not_staff_grant",
			});
		}
		expect(send).not.toHaveBeenCalled();
		const live = (await readLiveGrants(ORG, NOW)).map((g) => g.id);
		expect(live).toContain(contract);
		expect(live).toContain(experiment);

		expect(await revokeLedgerGrant({ grantId: randomUUID(), reason: "no such grant here" }, STAFF, NOW, send)).toEqual({
			ok: false,
			reason: "not_found",
		});
	});

	it("bounds a switch-off of the org's own runners, tells the owners teardown is paused and their cloud keeps billing, and states its limits", async () => {
		const send = mailer(1);
		const input = { organizationId: ORG, featureKey: "byoRunners" as const, incident: "security" as const, reason: REASON, ownerNotice: NOTICE };
		expect(await switchOffFeature(input, STAFF, NOW, send)).toEqual({ ok: false, reason: "until_required" });
		expect(await switchOffFeature({ ...input, until: "2027-01-23T12:00:00.000Z" }, STAFF, NOW, send)).toEqual({
			ok: false,
			reason: "until_too_far",
		});
		expect(send).not.toHaveBeenCalled();

		const first = await switchOffFeature({ ...input, until: "2027-01-22T12:00:00.000Z" }, STAFF, NOW, send);
		if (!first.ok) throw new Error(`refused: ${first.reason}`);
		const text = JSON.stringify(send.mock.calls[0][1]);
		expect(text).toContain("Deploys AND teardowns on your own runners are paused");
		expect(text).toContain("your cloud provider keeps billing you");
		expect(first.limits.join(" ")).toMatch(/Runner tokens stay valid/);

		// Asking again for no longer changes nothing; asking for longer (within the bound, from a later
		// moment) is a renewal and is recorded.
		expect(await switchOffFeature({ ...input, until: "2027-01-20T12:00:00.000Z" }, STAFF, NOW, send)).toEqual({
			ok: false,
			reason: "already_off",
		});
		const later = new Date("2027-01-20T12:00:00.000Z");
		const renewed = await switchOffFeature({ ...input, until: "2027-01-26T12:00:00.000Z" }, STAFF, later, send);
		if (!renewed.ok) throw new Error(`refused: ${renewed.reason}`);
		expect(renewed.grant.validUntil?.toISOString()).toBe("2027-01-26T12:00:00.000Z");
	});

	it("after a renewal, revoking one switch-off does not tell the owners the feature is back while the other holds it off", async () => {
		const send = mailer(1);
		const at = new Date("2027-01-21T12:00:00.000Z");
		const live = await getServiceDb()
			.select({ id: entitlementGrant.id, validUntil: entitlementGrant.validUntil })
			.from(entitlementGrant)
			.where(and(eq(entitlementGrant.organizationId, ORG), eq(entitlementGrant.featureKey, "byoRunners")))
			.orderBy(entitlementGrant.validUntil);
		// The previous case left two overlapping byoRunners switch-offs: the first and its renewal.
		expect(live).toHaveLength(2);
		const [first, renewal] = live;
		const reason = "The first window is superseded by the renewal";
		const one = await revokeLedgerGrant({ grantId: first.id, reason, ownerNotice: "Your runners are back." }, STAFF, at, send);
		if (!one.ok) throw new Error(`refused: ${one.reason}`);
		expect(one.ownersEmailed).toBeNull();
		expect(one.stillOff).toEqual([renewal.id]);
		expect(send).not.toHaveBeenCalled();

		const last = await revokeLedgerGrant({ grantId: renewal.id, reason: "Incident closed", ownerNotice: "Your runners are back." }, STAFF, at, send);
		if (!last.ok) throw new Error(`refused: ${last.reason}`);
		expect(last.stillOff).toEqual([]);
		expect(last.ownersEmailed).toBe(1);
		expect(JSON.stringify(send.mock.calls[0][1])).toContain("switched back on");
	});
});
