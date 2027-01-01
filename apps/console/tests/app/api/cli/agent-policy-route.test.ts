// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// `GET /api/cli/agent-policy`, behind `alethia agent policy`. The route is thin: the CLI token's
// PDP check (`authorizeCli`, `org:view`, which holds a service token to its scopes), then the
// Settings › Agents page's OWN reader (`readAgentPolicyFor`) as the token's actor. What is held here:
//
//   · a caller the PDP refuses: the refusal returns and the policy is never read;
//   · the read runs as the token's actor — a person's or a service token's — and is answered on the
//     wire, flattened, carrying only what the page shows (no Enterprise-only fields);
//   · a ForbiddenError from the read is a 403, anything else a 500 with nothing of its own text;
//   · there is no write: the route exports GET and nothing else.

import { NextResponse } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const PERSON = { userId: "11111111-1111-4111-8111-111111111111", orgId: "22222222-2222-4222-8222-222222222222" };

const h = vi.hoisted(() => ({
	authorizeCli: vi.fn(),
	readAgentPolicyFor: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/authz/guard", () => ({ authorizeCli: h.authorizeCli }));
vi.mock("@/lib/rpc/procedures/agents", () => ({ readAgentPolicyFor: h.readAgentPolicyFor }));

import * as route from "@/app/api/cli/agent-policy/route";
import { ForbiddenError } from "@/lib/authz/types";

/** A GET of the route. */
function request(): Request {
	return new Request("https://console.local/api/cli/agent-policy", { method: "GET" });
}

/** The page's read: Rafael, who cannot change it, on Acme Cloud. */
const READ = {
	settings: {
		agentAccessEnabled: true,
		agentsMayNotApplyToProduction: true,
		approvalTtlMinutes: 60,
		requireDifferentApprover: true,
		allowedOauthClientIds: ["https://claude.ai/code/oauth/client.json"],
		updatedBy: { id: "u-dana", name: "Dana Okoye" },
		updatedAt: "2026-12-29T10:00:00.000Z",
	},
	canManage: false,
	ttlPresets: [15, 30, 60, 240, 1440],
	orgName: "Acme Cloud",
	entitled: true,
	managers: { names: ["Dana Okoye"], more: 0 },
};

beforeEach(() => {
	h.authorizeCli.mockReset().mockResolvedValue({ actor: PERSON, credential: "session", orgScope: [PERSON.orgId] });
	h.readAgentPolicyFor.mockReset().mockResolvedValue(READ);
});

describe("GET /api/cli/agent-policy", () => {
	it("asks the PDP for org:view, and a refusal reads nothing", async () => {
		h.authorizeCli.mockResolvedValue({ error: NextResponse.json({ error: "Forbidden" }, { status: 403 }) });
		const res = await route.GET(request());
		expect(res.status).toBe(403);
		expect(h.authorizeCli).toHaveBeenCalledWith(expect.any(Request), "view", { type: "org" });
		expect(h.readAgentPolicyFor).not.toHaveBeenCalled();
	});

	it("answers the page's read, as the token's actor, flattened to the wire", async () => {
		const res = await route.GET(request());
		expect(res.status).toBe(200);
		expect(h.readAgentPolicyFor).toHaveBeenCalledWith(PERSON);
		expect(await res.json()).toEqual({
			policy: {
				organization: "Acme Cloud",
				agent_access_enabled: true,
				agents_kept_off_production: true,
				approval_ttl_minutes: 60,
				enterprise_controls: true,
				can_manage: false,
				managed_by: { names: ["Dana Okoye"], more: 0 },
				updated_at: "2026-12-29T10:00:00.000Z",
				updated_by: "Dana Okoye",
			},
		});
	});

	it("reads as a service token's own actor, which carries its scope ceiling", async () => {
		const token = { ...PERSON, serviceTokenScopes: ["read"] };
		h.authorizeCli.mockResolvedValue({ actor: token, credential: "service_token", serviceTokenId: "st-1", orgScope: [PERSON.orgId] });
		const res = await route.GET(request());
		expect(res.status).toBe(200);
		expect(h.readAgentPolicyFor).toHaveBeenCalledWith(token);
	});

	it("a manager's answer names nobody", async () => {
		h.readAgentPolicyFor.mockResolvedValue({ ...READ, canManage: true, managers: null });
		const body = await (await route.GET(request())).json();
		expect(body.policy.can_manage).toBe(true);
		expect(body.policy.managed_by).toBeNull();
	});

	it("a refusal from the read is a 403; any other failure a 500 that says nothing of its own", async () => {
		h.readAgentPolicyFor.mockRejectedValue(new ForbiddenError("view", { type: "org" }));
		expect((await route.GET(request())).status).toBe(403);
		h.readAgentPolicyFor.mockRejectedValue(new Error("connection refused to 10.0.0.5"));
		const res = await route.GET(request());
		expect(res.status).toBe(500);
		expect(JSON.stringify(await res.json())).not.toContain("10.0.0.5");
	});

	it("is read-only: the route exports GET and no write method", () => {
		expect(Object.keys(route).filter((k) => ["POST", "PUT", "PATCH", "DELETE"].includes(k))).toEqual([]);
	});
});
