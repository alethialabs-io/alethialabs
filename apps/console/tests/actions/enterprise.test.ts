// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// @vitest-environment node

// Who may send the contact-sales form (app/server/actions/enterprise.ts): a person in a browser
// session, on the hosted service. The lead itself (lib/enterprise-plan/leads.ts `createLead`) is mocked;
// what is asserted is the gate in front of it, and that the person and organization come from the
// actor — never from the input.

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/authz/guard", () => ({ currentActor: vi.fn() }));
vi.mock("@/lib/billing/config", () => ({ deploymentMode: vi.fn(() => "hosted") }));
vi.mock("@/lib/auth/owner", () => ({ getOwner: vi.fn(async () => null) }));
vi.mock("@/lib/db", () => ({ getServiceDb: () => ({}) }));
vi.mock("@/lib/enterprise-plan/leads", async (importOriginal) => {
	const real = await importOriginal<typeof import("@/lib/enterprise-plan/leads")>();
	return { ...real, createLead: vi.fn(async () => ({ ok: true, leadId: "l", replyTo: "jordan@halden.eu" })) };
});

import { sendContactSalesRequest } from "@/app/server/actions/enterprise";
import { currentActor } from "@/lib/authz/guard";
import type { Actor } from "@/lib/authz/types";
import { deploymentMode } from "@/lib/billing/config";
import { createLead } from "@/lib/enterprise-plan/leads";

const USER = "11111111-1111-4111-8111-111111111111";
const ORG = "22222222-2222-4222-8222-222222222222";
const FORM = { name: "Jordan Ellis", company: "Halden Logistics", companySize: "51_200", need: "SSO" };

/** A session actor in ORG, overridden by `over`. */
function actor(over: Partial<Actor> = {}): Actor {
	return { userId: USER, orgId: ORG, credential: "session", ...over };
}

beforeEach(() => {
	vi.clearAllMocks();
	vi.mocked(deploymentMode).mockReturnValue("hosted");
});

describe("sendContactSalesRequest", () => {
	it("refuses a self-managed deployment", async () => {
		vi.mocked(currentActor).mockResolvedValue(actor());
		vi.mocked(deploymentMode).mockReturnValue("self-managed");
		expect(await sendContactSalesRequest(FORM)).toEqual({ ok: false, reason: "not_hosted" });
		expect(createLead).not.toHaveBeenCalled();
	});

	it("refuses a credential that is not a person in a browser", async () => {
		vi.mocked(currentActor).mockResolvedValue(actor({ credential: "cli_session" }));
		expect(await sendContactSalesRequest(FORM)).toEqual({ ok: false, reason: "not_signed_in_browser" });
		expect(createLead).not.toHaveBeenCalled();
	});

	it("names the fields that failed", async () => {
		vi.mocked(currentActor).mockResolvedValue(actor());
		const result = await sendContactSalesRequest({ ...FORM, company: "" });
		expect(result).toMatchObject({ ok: false, reason: "invalid_input", issues: [{ field: "company" }] });
		expect(createLead).not.toHaveBeenCalled();
	});

	it("sends for the actor and their organization, ignoring any address in the input", async () => {
		vi.mocked(currentActor).mockResolvedValue(actor());
		const result = await sendContactSalesRequest({ ...FORM, email: "x@example.com", userId: ORG });
		expect(result).toEqual({ ok: true, leadId: "l", replyTo: "jordan@halden.eu" });
		expect(createLead).toHaveBeenCalledWith({ userId: USER, orgId: ORG }, FORM);
	});

	it("records no organization from the personal scope", async () => {
		vi.mocked(currentActor).mockResolvedValue(actor({ orgId: USER }));
		await sendContactSalesRequest(FORM);
		expect(createLead).toHaveBeenCalledWith({ userId: USER, orgId: null }, FORM);
	});
});
