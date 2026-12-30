// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Integration (real Postgres): the staff incident switch-off (lib/entitlements/staff.ts).
//
//   1. A switch-off writes the grant and its operator-log rows (attempt, result) together, then emails
//      the owners with the owner notice (never staff's internal reason) and logs how many it reached.
//   2. It is refused for an organization that does not exist, a feature already off, and an end that
//      is not in the future; a refusal writes nothing.
//   3. A mail failure does not undo it: the grant stands and the operator log says nobody was reached.
//   4. Revoking a switch-off needs an owner notice, ends the grant once, is logged, and emails the
//      owners; revoking another grant tells nobody.

import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, it, type Mock, vi } from "vitest";
import { getServiceDb } from "@/lib/db";
import { entitlementGrant, organization, platformAudit } from "@/lib/db/schema";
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

/** The operator-log rows for `ORG` with `action`, oldest first. */
async function auditRows(action: string) {
	return getServiceDb()
		.select()
		.from(platformAudit)
		.where(and(eq(platformAudit.targetOrgId, ORG), eq(platformAudit.action, action)))
		.orderBy(platformAudit.id);
}

describeIfDb("staff incident switch-off", () => {
	beforeAll(async () => {
		await getServiceDb().insert(organization).values({ id: ORG, name: "Switch-off org", slug: `switch-off-${ORG.slice(0, 8)}` });
	});
	afterAll(async () => {
		await getServiceDb().delete(organization).where(eq(organization.id, ORG));
	});

	it("records the switch-off with its operator-log rows, then tells the owners in their own words", async () => {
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

	it("refuses a second switch-off of the same feature, an unknown organization and a past end, writing nothing", async () => {
		const before = (await auditRows(ENTITLEMENT_AUDIT_ACTIONS.switchOff)).length;
		const send = mailer(1);
		const input = { organizationId: ORG, featureKey: "teams" as const, incident: "security" as const, reason: REASON, ownerNotice: NOTICE };
		expect(await switchOffFeature(input, STAFF, NOW, send)).toEqual({ ok: false, reason: "already_off" });
		expect(await switchOffFeature({ ...input, organizationId: randomUUID() }, STAFF, NOW, send)).toEqual({
			ok: false,
			reason: "org_not_found",
		});
		expect(await switchOffFeature({ ...input, featureKey: "byoRunners", until: "2027-01-01T00:00:00.000Z" }, STAFF, NOW, send)).toEqual({
			ok: false,
			reason: "until_not_future",
		});
		expect(send).not.toHaveBeenCalled();
		expect(await auditRows(ENTITLEMENT_AUDIT_ACTIONS.switchOff)).toHaveLength(before);
	});

	it("stands when the owner email fails, and the operator log says nobody was reached", async () => {
		const send = vi.fn<OwnerMailer>(async () => {
			throw new Error("mail provider down");
		});
		const result = await switchOffFeature(
			{ organizationId: ORG, featureKey: "managedPools", incident: "security", reason: REASON, ownerNotice: NOTICE, until: "2027-02-01T00:00:00.000Z" },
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
		expect(await revokeLedgerGrant({ grantId: off.id, reason: "Abuse stopped; customer rotated their channels" }, STAFF, NOW, send)).toEqual({
			ok: false,
			reason: "notice_required",
		});
		const back = await revokeLedgerGrant(
			{ grantId: off.id, reason: "Abuse stopped; customer rotated their channels", ownerNotice: "Thank you for rotating your channels." },
			STAFF,
			NOW,
			send,
		);
		if (!back.ok) throw new Error(`refused: ${back.reason}`);
		expect(back.ownersEmailed).toBe(1);
		expect(back.grant).toMatchObject({ revokedBy: STAFF, revokedReason: "Abuse stopped; customer rotated their channels" });
		expect(JSON.stringify(send.mock.calls[0][1])).toContain("Thank you for rotating your channels.");
		expect(await revokeLedgerGrant({ grantId: off.id, reason: "a second time, by mistake" }, STAFF, NOW, send)).toEqual({
			ok: false,
			reason: "already_revoked",
		});
		const revokes = await auditRows(ENTITLEMENT_AUDIT_ACTIONS.revoke);
		expect(revokes.map((r) => [r.phase, r.outcome])).toEqual([
			["attempt", null],
			["result", "ok"],
		]);
		expect((await readLiveGrants(ORG, NOW)).map((g) => g.featureKey)).toEqual(["managedPools"]);
	});

	it("revokes a grant that is not a switch-off without telling anyone", async () => {
		const [enable] = await getServiceDb()
			.insert(entitlementGrant)
			.values({
				organizationId: ORG,
				featureKey: "byoRunners",
				effect: "enable",
				source: "contract",
				catalogLine: "community",
				catalogVersion: "1",
				validFrom: NOW,
				reason: "Order form 2027-003 includes bring-your-own runners",
				createdBy: STAFF,
			})
			.returning({ id: entitlementGrant.id });
		const send = mailer(3);
		const result = await revokeLedgerGrant({ grantId: enable.id, reason: "Order form superseded by 2027-004" }, STAFF, NOW, send);
		if (!result.ok) throw new Error(`refused: ${result.reason}`);
		expect(result.ownersEmailed).toBeNull();
		expect(send).not.toHaveBeenCalled();
		expect(await revokeLedgerGrant({ grantId: randomUUID(), reason: "no such grant here" }, STAFF, NOW, send)).toEqual({
			ok: false,
			reason: "not_found",
		});
	});
});
