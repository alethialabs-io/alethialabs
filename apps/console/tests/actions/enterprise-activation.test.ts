// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// @vitest-environment node

// The admin contact's activation actions (app/server/actions/enterprise.ts, #8081): every act needs a
// person in a browser session on the hosted service, and passes the person the SESSION names — never
// one from the input — to lib/enterprise-plan/activate.ts, which is mocked here. Reading works signed
// out.

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/authz/guard", () => ({ currentActor: vi.fn() }));
vi.mock("@/lib/auth/owner", () => ({ getOwner: vi.fn(async () => null) }));
vi.mock("@/lib/billing/config", () => ({ deploymentMode: vi.fn(() => "hosted") }));
vi.mock("@/lib/enterprise-plan/activate", async (importOriginal) => {
	const real = await importOriginal<typeof import("@/lib/enterprise-plan/activate")>();
	return {
		...real,
		activationViewer: vi.fn(async (userId: string) => ({ userId, email: "jordan@halden.eu", emailVerified: true })),
		viewActivation: vi.fn(async () => null),
		bindActivationOrg: vi.fn(async () => ({ ok: true })),
		activateContract: vi.fn(async () => ({ ok: false, reason: "order_form_not_acknowledged" })),
		startPilot: vi.fn(async () => ({ ok: false, reason: "org_on_enterprise" })),
	};
});
vi.mock("@/lib/db", () => ({ getServiceDb: () => ({}) }));

import {
	activateEnterpriseContract,
	bindEnterpriseActivationOrg,
	getEnterpriseActivation,
	startEnterprisePilot,
} from "@/app/server/actions/enterprise";
import { getOwner } from "@/lib/auth/owner";
import { currentActor } from "@/lib/authz/guard";
import type { Actor } from "@/lib/authz/types";
import { deploymentMode } from "@/lib/billing/config";
import { activateContract, bindActivationOrg, startPilot, viewActivation } from "@/lib/enterprise-plan/activate";

const USER = "11111111-1111-4111-8111-111111111111";
const ORG = "22222222-2222-4222-8222-222222222222";
const TOKEN = "33333333-3333-4333-8333-333333333333.mac";

/** A session actor, overridden by `over`. */
function actor(over: Partial<Actor> = {}): Actor {
	return { userId: USER, orgId: ORG, credential: "session", ...over };
}

beforeEach(() => {
	vi.clearAllMocks();
	vi.mocked(deploymentMode).mockReturnValue("hosted");
	vi.mocked(currentActor).mockResolvedValue(actor());
});

describe("reading a link", () => {
	it("reads signed out, as nobody", async () => {
		await getEnterpriseActivation({ token: TOKEN });
		expect(viewActivation).toHaveBeenCalledWith(TOKEN, null);
	});

	it("reads as the session's person", async () => {
		vi.mocked(getOwner).mockResolvedValueOnce(USER);
		await getEnterpriseActivation({ token: TOKEN });
		expect(viewActivation).toHaveBeenCalledWith(TOKEN, { userId: USER, email: "jordan@halden.eu", emailVerified: true });
	});

	it("opens nothing off the hosted service or for a malformed input", async () => {
		expect(await getEnterpriseActivation({})).toBeNull();
		vi.mocked(deploymentMode).mockReturnValue("self-managed");
		expect(await getEnterpriseActivation({ token: TOKEN })).toBeNull();
		expect(viewActivation).not.toHaveBeenCalled();
	});
});

describe("acting on a link", () => {
	it("refuses a program's grant", async () => {
		vi.mocked(currentActor).mockResolvedValue(actor({ credential: "cli_session" }));
		expect(await startEnterprisePilot({ token: TOKEN })).toEqual({ ok: false, reason: "not_signed_in_browser" });
		expect(startPilot).not.toHaveBeenCalled();
	});

	it("refuses an unconfirmed binding", async () => {
		expect(await bindEnterpriseActivationOrg({ token: TOKEN, orgId: ORG })).toMatchObject({ ok: false, reason: "invalid_input" });
		expect(bindActivationOrg).not.toHaveBeenCalled();
	});

	it("binds as the session's person, never one from the input", async () => {
		await bindEnterpriseActivationOrg({ token: TOKEN, orgId: ORG, confirm: true, userId: ORG });
		expect(bindActivationOrg).toHaveBeenCalledWith(TOKEN, expect.objectContaining({ userId: USER }), ORG);
	});

	it("names the billing fields that failed", async () => {
		const result = await activateEnterpriseContract({ token: TOKEN, billing: { contactName: "", email: "x", legalEntity: "H", country: "NL" } });
		expect(result).toMatchObject({ ok: false, reason: "invalid_input" });
		expect(activateContract).not.toHaveBeenCalled();
	});

	it("passes the lib's refusal through", async () => {
		const billing = { contactName: "Jordan Ellis", email: "ap@halden.eu", legalEntity: "Halden BV", country: "NL" };
		expect(await activateEnterpriseContract({ token: TOKEN, billing })).toEqual({ ok: false, reason: "order_form_not_acknowledged" });
	});
});
