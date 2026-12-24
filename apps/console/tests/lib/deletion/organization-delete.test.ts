// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Mocked-boundary test: `deleteOrganization` asks the ONE blocker list (lib/deletion/list.ts, #6927)
// for the addressed organization — environments of every project AND runners Alethia deployed — on
// the service client, after the PDP and before better-auth is asked to delete anything. The list is a
// stub here; its decision is pinned in list.test.ts.

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({
	headers: vi.fn(async () => new Headers({ cookie: "better-auth.session_token=s1" })),
}));
vi.mock("@/lib/auth", () => ({ auth: { handler: vi.fn() } }));
vi.mock("@/lib/authz/guard", () => ({ currentActor: vi.fn(), authorizeInOrg: vi.fn() }));
const { pdpCan } = vi.hoisted(() => ({ pdpCan: vi.fn() }));
vi.mock("@/lib/authz", () => ({ getPdp: () => ({ can: pdpCan }) }));
vi.mock("@/lib/alerts/emit", () => ({ emitActionEvent: vi.fn() }));
// `enforceDecision` keeps its real contract (a refusal throws); the recorder is a spy.
vi.mock("@/lib/authz/activity", async () => {
	const { ForbiddenError } = await import("@/lib/authz/types");
	return {
		recordActivity: vi.fn(),
		enforceDecision: vi.fn(
			(_actor: unknown, action: "edit", resource: { type: "org" }, decision: { allowed: boolean }) => {
				if (!decision.allowed) throw new ForbiddenError(action, resource);
			},
		),
	};
});
vi.mock("@/lib/db", () => ({ getServiceDb: vi.fn(() => "service-db") }));
vi.mock("@/lib/deletion/list", () => ({ listDeleteBlockers: vi.fn() }));
vi.mock("@/lib/deletion/organization-purge", () => ({ purgeDeletedOrganization: vi.fn(async () => null) }));

import { deleteOrganization } from "@/app/server/actions/org-settings";
import { emitActionEvent } from "@/lib/alerts/emit";
import { auth } from "@/lib/auth";
import { recordActivity } from "@/lib/authz/activity";
import { currentActor } from "@/lib/authz/guard";
import type { DeleteBlocker } from "@/lib/deletion/blockers";
import { listDeleteBlockers } from "@/lib/deletion/list";
import { purgeDeletedOrganization } from "@/lib/deletion/organization-purge";

const RUNNER: DeleteBlocker = {
	kind: "runner",
	ref: "eu-runner-1",
	runnerId: "r1",
	runnerName: "eu-runner-1",
	resources: 9,
	cloudIdentityId: "ci-1",
	resolve: ["destroy", "release"],
};

beforeEach(() => {
	vi.clearAllMocks();
	vi.mocked(currentActor).mockResolvedValue({ orgId: "org-1", userId: "user-1", credential: "session" } as never);
	pdpCan.mockResolvedValue({ allowed: true });
	vi.mocked(auth.handler).mockResolvedValue(Response.json({ id: "org-1" }, { status: 200 }));
});

describe("deleteOrganization asks the blocker list on confirm", () => {
	it("a deployed runner blocks: conflict with delete_blocked, and nothing is deleted or recorded", async () => {
		vi.mocked(listDeleteBlockers).mockResolvedValue([RUNNER]);
		expect(await deleteOrganization({})).toEqual({
			ok: false,
			error: {
				kind: "conflict",
				message: "eu-runner-1 blocks deleting this organization. Destroy or release it first.",
				code: "delete_blocked",
			},
		});
		expect(listDeleteBlockers).toHaveBeenCalledWith("service-db", { kind: "organization", orgId: "org-1" });
		expect(auth.handler).not.toHaveBeenCalled();
		expect(recordActivity).not.toHaveBeenCalled();
		expect(emitActionEvent).not.toHaveBeenCalled();
		expect(purgeDeletedOrganization).not.toHaveBeenCalled();
	});

	it("nothing blocks → the organization is deleted", async () => {
		vi.mocked(listDeleteBlockers).mockResolvedValue([]);
		expect(await deleteOrganization({})).toEqual({ ok: true, data: { deleted: true } });
		expect(auth.handler).toHaveBeenCalledTimes(1);
		// Its projects and runners carry no foreign key to the organization, so they are purged here.
		expect(purgeDeletedOrganization).toHaveBeenCalledWith("service-db", "org-1", undefined, "user-1");
	});

	it("purges nothing when better-auth refuses the delete (an admin, not the owner)", async () => {
		vi.mocked(listDeleteBlockers).mockResolvedValue([]);
		vi.mocked(auth.handler).mockResolvedValue(
			Response.json({ code: "YOU_ARE_NOT_ALLOWED_TO_DELETE_THIS_ORGANIZATION" }, { status: 403 }),
		);
		expect(await deleteOrganization({})).toMatchObject({ ok: false, error: { kind: "forbidden" } });
		expect(purgeDeletedOrganization).not.toHaveBeenCalled();
	});

	it("does not list what is in the organization for someone the PDP refuses", async () => {
		pdpCan.mockResolvedValue({ allowed: false });
		const result = await deleteOrganization({});
		expect(result).toMatchObject({ ok: false, error: { kind: "forbidden" } });
		expect(listDeleteBlockers).not.toHaveBeenCalled();
		expect(auth.handler).not.toHaveBeenCalled();
	});
});
