// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// The pure half of Enterprise requests (lib/enterprise-plan/leads.ts): what the contact-sales form accepts,
// what a staff update may say, and that an update records only what it changed.

import { describe, expect, it } from "vitest";
import {
	contactSalesInput,
	hasControlCharacter,
	leadChanges,
	listLeadsInput,
	updateLeadInput,
} from "@/lib/enterprise-plan/leads";

const FORM = { name: "Jordan Ellis", company: "Halden Logistics", companySize: "51_200", need: "SSO and a pilot" };

describe("contactSalesInput", () => {
	it("accepts the form and trims it", () => {
		const parsed = contactSalesInput.parse({ ...FORM, name: "  Jordan Ellis  " });
		expect(parsed.name).toBe("Jordan Ellis");
	});

	it("takes no reply address from the form", () => {
		const parsed = contactSalesInput.parse({ ...FORM, email: "someone-else@example.com" });
		expect(parsed).not.toHaveProperty("email");
	});

	it.each([
		["an empty name", { name: "   " }],
		["a name over 200 characters", { name: "x".repeat(201) }],
		["a company with a line break", { company: "Halden\nBcc: x@example.com" }],
		["an unknown size band", { companySize: "huge" }],
		["an empty need", { need: "" }],
		["a need over 2000 characters", { need: "x".repeat(2001) }],
	])("refuses %s", (_what, over) => {
		expect(contactSalesInput.safeParse({ ...FORM, ...over }).success).toBe(false);
	});

	it("lets the need run over several lines", () => {
		expect(contactSalesInput.safeParse({ ...FORM, need: "SSO\naudit export" }).success).toBe(true);
	});
});

describe("hasControlCharacter", () => {
	it("finds C0 controls and DEL, and nothing else", () => {
		expect(hasControlCharacter("a\tb")).toBe(true);
		expect(hasControlCharacter("a\u007fb")).toBe(true);
		expect(hasControlCharacter("Halden Logistik GmbH — Zürich")).toBe(false);
	});
});

describe("listLeadsInput", () => {
	it("defaults the page size and accepts the owner filters", () => {
		expect(listLeadsInput.parse({}).limit).toBe(50);
		expect(listLeadsInput.parse({ owner: "unassigned" }).owner).toBe("unassigned");
		expect(listLeadsInput.parse({ owner: "dana@alethialabs.io" }).owner).toBe("dana@alethialabs.io");
	});

	it("refuses a page size over 100, a malformed cursor and an unknown status", () => {
		expect(listLeadsInput.safeParse({ limit: 101 }).success).toBe(false);
		expect(listLeadsInput.safeParse({ cursor: "not-a-cursor!" }).success).toBe(false);
		expect(listLeadsInput.safeParse({ status: "won" }).success).toBe(false);
		expect(listLeadsInput.safeParse({ owner: "dana" }).success).toBe(false);
	});
});

describe("updateLeadInput", () => {
	it("needs an owner or a status, and nothing else", () => {
		expect(updateLeadInput.safeParse({}).success).toBe(false);
		expect(updateLeadInput.safeParse({ status: "closed" }).success).toBe(true);
		expect(updateLeadInput.safeParse({ ownerEmail: null }).success).toBe(true);
		expect(updateLeadInput.safeParse({ status: "closed", note: "x" }).success).toBe(false);
	});
});

describe("leadChanges", () => {
	const current = { status: "new" as const, ownerEmail: null };

	it("records only what differs", () => {
		expect(leadChanges(current, { status: "pilot" })).toEqual({
			kind: "lead_updated",
			status: { from: "new", to: "pilot" },
		});
		expect(leadChanges(current, { ownerEmail: "Dana@AlethiaLabs.io" })).toEqual({
			kind: "lead_updated",
			ownerEmail: { from: null, to: "dana@alethialabs.io" },
		});
	});

	it("is null for an update that changes nothing", () => {
		expect(leadChanges(current, { status: "new", ownerEmail: null })).toBeNull();
		expect(leadChanges({ status: "pilot", ownerEmail: "dana@alethialabs.io" }, { ownerEmail: "DANA@alethialabs.io" })).toBeNull();
	});

	it("records an unassignment", () => {
		expect(leadChanges({ status: "new", ownerEmail: "dana@alethialabs.io" }, { ownerEmail: null })).toEqual({
			kind: "lead_updated",
			ownerEmail: { from: "dana@alethialabs.io", to: null },
		});
	});
});
