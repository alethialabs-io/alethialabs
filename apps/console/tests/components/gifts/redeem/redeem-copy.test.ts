// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// @vitest-environment node

// Every reason a redemption can be refused has a screen (#8003). `REDEEM_SCREEN_REASONS` is held to
// the server's own union at compile time (redeem-copy.ts); this walks every entry, for a gift link and
// a guest pass, and asserts each one reads as a screen: a heading, a sentence, and somewhere to go.

import { getTranslations } from "next-intl/server";
import { describe, expect, it } from "vitest";
import {
	REDEEM_SCREEN_REASONS,
	type RedeemT,
	type RefusalContext,
	redeemCopy,
} from "@/components/gifts/redeem/redeem-copy";
import { actionHref, createOrgFailure, newOrgChoice, refusalContextFor } from "@/components/gifts/redeem/redeem-model";
import { readTypedCode } from "@/components/gifts/redeem/typed-code-form";

const CODE = "GIFT-7K3QD-M9XDA-P2RWT-8HTNB";

/** The redeem copy in English, built from the catalogue the console ships. */
const { CHOOSE, doneCopy, outcomeSentence, refusalScreen } = redeemCopy(
	(await getTranslations("gifts.redeem")) as unknown as RedeemT,
	"en-GB",
);

/** A context with everything a screen may name. */
function ctx(kind: "gift" | "pass", over: Partial<RefusalContext> = {}): RefusalContext {
	return {
		kind,
		expiresAt: "2026-12-28T10:00:00.000Z",
		sender: kind === "pass" ? "Ana" : null,
		org: { name: "Lumen", slug: "lumen" },
		until: "2027-01-15T00:00:00.000Z",
		canChooseAgain: true,
		...over,
	};
}

describe("refusal screens", () => {
	it("lists nineteen reasons, each once", () => {
		expect(new Set(REDEEM_SCREEN_REASONS).size).toBe(REDEEM_SCREEN_REASONS.length);
		expect(REDEEM_SCREEN_REASONS).toHaveLength(19);
	});

	for (const kind of ["gift", "pass"] as const) {
		for (const reason of REDEEM_SCREEN_REASONS) {
			it(`${kind}: ${reason} has a screen`, () => {
				for (const c of [ctx(kind), ctx(kind, { org: null, sender: null, expiresAt: null, until: null, canChooseAgain: false })]) {
					const screen = refusalScreen(reason, c);
					expect(screen.title.length).toBeGreaterThan(0);
					expect(screen.body.length).toBeGreaterThan(0);
					expect(screen.actions.length).toBeGreaterThan(0);
					expect(new Set(screen.actions.map((a) => a.label)).size).toBe(screen.actions.length);
					expect(screen.title).not.toMatch(/!/);
					expect(screen.body).not.toMatch(/undefined|null/);
					const hrefs = screen.actions.map((action) => ({ stays: action.to === "choose_again" || action.to === "retry", href: actionHref(action, kind, CODE) }));
					expect(hrefs.filter((h) => h.stays).every((h) => h.href === null)).toBe(true);
					expect(hrefs.filter((h) => !h.stays).every((h) => h.href !== null && /^(\/|mailto:)/.test(h.href))).toBe(true);
				}
			});
		}
	}

	it("uses the design's words for the designed states", () => {
		expect(refusalScreen("expired", ctx("gift")).title).toBe("This gift expired on 28 Dec 2026");
		expect(refusalScreen("revoked", ctx("gift")).title).toBe("This gift was withdrawn");
		expect(refusalScreen("revoked", ctx("pass")).body).toBe("Ana cancelled it before it was used. Ask them for a new one.");
		expect(refusalScreen("person_has_paid", ctx("pass")).title).toBe("This pass is for someone new to Alethia");
		expect(refusalScreen("person_already_redeemed", ctx("pass")).title).toBe("You've already used a guest pass");
		const paid = refusalScreen("org_pays_for_pro", ctx("gift"));
		expect(paid.title).toBe("Lumen already pays for Pro");
		expect(paid.body).toBe("Use this gift on another organization, or ask us to apply it as credit. It hasn't been used up.");
		expect(paid.actions.map((a) => a.to)).toEqual(["choose_again", "support", "org"]);
		expect(outcomeSentence("gift", "Lumen", { kind: "blocked", reason: "org_pays_for_pro", until: null })).toBe(
			"Lumen already pays for Pro. Use this gift on another organization, or ask us to apply it as credit.",
		);
		const ent = refusalScreen("org_on_enterprise", ctx("gift"));
		expect(ent.title).toBe("Lumen is on Enterprise");
		expect(ent.contact).toBe(true);
		expect(ent.body).toContain("It hasn't been used up");
	});

	it("tells the person their own redemption apart from someone else's", () => {
		const mine = refusalScreen("already_redeemed", ctx("gift", { mine: { orgName: "Acme Cloud", orgSlug: "acme", endsAt: "2027-02-28T00:00:00.000Z" } }));
		expect(mine.title).toBe("You already redeemed this gift");
		expect(mine.body).toBe("Acme Cloud has Pro until 28 Feb 2027.");
		expect(refusalScreen("already_redeemed", ctx("gift")).title).toBe("This gift has already been used");
	});

	it("offers to choose again when there is another organization, or a new one to create (#8020)", () => {
		const link = { kind: "gift" as const, code: CODE, termDays: 90, termMonths: 3, expiresAt: "2026-12-28T00:00:00.000Z", sender: null };
		const a = { orgId: "a", name: "A", slug: "a", plan: "hobby" as const, outcome: { kind: "granted" as const, startsAt: "x", endsAt: "y", replacesPass: false } };
		const b = { ...a, orgId: "b", name: "B" };
		expect(refusalContextFor(link, [a], a, false).canChooseAgain).toBe(false);
		expect(refusalContextFor(link, [a, b], a, false).canChooseAgain).toBe(true);
		// The chooser's "Create a new organization" row is always somewhere to go back to.
		expect(refusalContextFor(link, [a], a).canChooseAgain).toBe(true);
	});
});

describe("outcome and done copy", () => {
	it("says what redeeming does in each case", () => {
		expect(outcomeSentence("gift", "Acme", { kind: "granted", endsAt: "2027-02-28T00:00:00.000Z", replacesPass: false })).toBe(
			"Pro starts now and runs until 28 Feb 2027.",
		);
		expect(outcomeSentence("gift", "Kestrel", { kind: "granted", endsAt: "2027-02-28T00:00:00.000Z", replacesPass: true })).toBe(
			"Replaces the guest pass from today. Pro runs until 28 Feb 2027.",
		);
		expect(
			outcomeSentence("gift", "Orbit", { kind: "extended", startsAt: "2027-01-15T00:00:00.000Z", endsAt: "2027-04-15T00:00:00.000Z", after: "gift" }),
		).toBe("Already on a gift until 15 Jan 2027. This one starts then and runs until 15 Apr 2027.");
		expect(
			outcomeSentence("gift", "Nimbus", { kind: "renewal_deferred", startsAt: "2026-12-12T00:00:00.000Z", endsAt: "2027-03-12T00:00:00.000Z" }),
		).toBe("Stays on Pro. Your next renewal moves from 12 Dec 2026 to 12 Mar 2027.");
		expect(outcomeSentence("gift", "Fjord", { kind: "blocked", reason: "not_owner_or_admin", until: null })).toBe(
			"Your role in Fjord can't change billing. Ask an owner to redeem it.",
		);
		expect(outcomeSentence("pass", "Wren", { kind: "blocked", reason: "org_has_gift", until: "2027-01-15T00:00:00.000Z" })).toBe(
			"Wren is on a gift until 15 Jan 2027, so a guest pass can't go here.",
		);
	});

	it("names the result on the done screen", () => {
		expect(doneCopy({ link: "gift", applied: "extended", org: "Orbit Labs", startsAt: "2027-01-15T00:00:00.000Z", endsAt: "2027-04-15T00:00:00.000Z" }).title).toBe(
			"Orbit Labs's gift is queued",
		);
		expect(doneCopy({ link: "gift", applied: "renewal_deferred", org: "Nimbus", endsAt: "2027-03-12T00:00:00.000Z", termMonths: 3 }).lede).toBe(
			"Three months of Pro, as credit. Nothing changes today, and you won't be charged until 12 Mar 2027.",
		);
		expect(doneCopy({ link: "pass", applied: "granted", org: "Side project", endsAt: "2026-12-12T00:00:00.000Z" }).eyebrow).toBe("Guest pass applied");
	});
});

describe("readTypedCode", () => {
	it("reads a code however it was typed", () => {
		expect(readTypedCode("gift 7k3qd m9xda p2rwt 8htnb")).toEqual({ kind: "gift", code: CODE });
		expect(readTypedCode("PASS7K3QDM9XDAP2RWT8HTNB")).toEqual({ kind: "pass", code: "PASS-7K3QD-M9XDA-P2RWT-8HTNB" });
	});

	it("refuses the wrong shape", () => {
		expect(readTypedCode("K7Q2-M9XD")).toBeNull();
		expect(readTypedCode("GIFT-7K3QD")).toBeNull();
		expect(readTypedCode("")).toBeNull();
	});
});

describe("creating an organization from the chooser (#8020)", () => {
	const link = { kind: "gift" as const, code: CODE, termDays: 90, termMonths: 3, expiresAt: "2026-12-28T00:00:00.000Z", sender: null };

	it("is a Hobby row the code applies to from now, for its term", () => {
		const now = new Date("2026-11-28T00:00:00.000Z");
		expect(newOrgChoice({ id: "org-1", name: "Kestrel", slug: "kestrel" }, link, now)).toEqual({
			orgId: "org-1",
			name: "Kestrel",
			slug: "kestrel",
			plan: "hobby",
			outcome: { kind: "granted", startsAt: now.toISOString(), endsAt: "2027-02-26T00:00:00.000Z", replacesPass: false },
		});
	});

	it("reads a create error as the create-a-team sheet does: reserved, taken, else a failure", () => {
		expect(createOrgFailure({ code: "ORG_SLUG_RESERVED", message: "That slug is reserved" }, "ORG_SLUG_RESERVED")).toBe("slug_reserved");
		expect(createOrgFailure({ message: "Organization already exists" }, "ORG_SLUG_RESERVED")).toBe("slug_taken");
		expect(createOrgFailure({ message: "Internal error" }, "ORG_SLUG_RESERVED")).toBe("failed");
		expect(createOrgFailure(null, "ORG_SLUG_RESERVED")).toBe("failed");
	});

	it("uses the design's words for the row", () => {
		expect(CHOOSE.createRow).toBe("Create a new organization");
		expect(CHOOSE.createNote).toBe("You'll be its owner. Pro starts as soon as you create it.");
		expect(CHOOSE.createApply("Kestrel")).toBe("Create Kestrel with Pro");
		expect(CHOOSE.noOrgsLede).toBe("You're only in your personal organization, which stays on Hobby. Create an organization for Pro.");
	});
});
