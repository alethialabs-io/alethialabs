// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The REAL `authorizeCliDeferred` (lib/authz/guard.ts): `authorizeCli` whose allow the route
// records. Mocked boundary: the PDP, the scope resolver, the CLI token verifier and the activity
// recorder. What it pins: an allow asks `can()` and records NOTHING (the route records the event
// under its own name, after the write); a denial goes through `enforceDecision` — the record-and-
// emit path `enforce()` takes — and answers the same 403 `authorizeCli` does.

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/enterprise", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/enterprise")>()),
	getEnterprise: () => null,
}));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/auth/owner", () => ({ getOwnerScope: vi.fn() }));
vi.mock("@/lib/auth/scope", () => ({ getActiveScope: vi.fn() }));
vi.mock("@/lib/authz", () => ({ getPdp: vi.fn() }));
vi.mock("@/lib/authz/actor-context", () => ({ getInjectedActor: vi.fn() }));
vi.mock("@/lib/cli/auth", () => ({ verifyCliToken: vi.fn() }));
vi.mock("@/lib/authz/activity", () => ({ enforceDecision: vi.fn() }));
vi.mock("@/lib/db", () => ({ getServiceDb: vi.fn() }));

import { getActiveScope } from "@/lib/auth/scope";
import { getPdp } from "@/lib/authz";
import { enforceDecision } from "@/lib/authz/activity";
import { getInjectedActor } from "@/lib/authz/actor-context";
import { authorizeCliDeferred, orgScopeFor } from "@/lib/authz/guard";
import type { Resource } from "@/lib/authz/registry";
import { ForbiddenError, type Actor } from "@/lib/authz/types";
import { verifyCliToken } from "@/lib/cli/auth";

const CLI_ACTOR: Actor = { credential: "session", userId: "u-cli", orgId: "org-cli" };
const RUNNER: { type: Resource; id: string } = { type: "runner", id: "r-1" };

const enforce = vi.fn();
const can = vi.fn();
const req = new Request("https://example.test/api/cli/runners/r-1/rotate-token", { method: "POST" });

beforeEach(() => {
	vi.clearAllMocks();
	can.mockResolvedValue({ allowed: true });
	vi.mocked(getPdp).mockReturnValue({ enforce, can, bulkCheck: vi.fn(), listAccessible: vi.fn() });
	vi.mocked(getInjectedActor).mockReturnValue(undefined);
	vi.mocked(verifyCliToken).mockResolvedValue({ payload: { sub: "u-cli" }, error: null });
	vi.mocked(getActiveScope).mockResolvedValue(CLI_ACTOR);
	// The real enforceDecision records the denial and throws; the record is its own suite's.
	vi.mocked(enforceDecision).mockImplementation((_actor, action, resource, decision) => {
		if (!decision.allowed) throw new ForbiddenError(action, resource, decision.reason);
	});
});

describe("authorizeCliDeferred", () => {
	it("allows through can() with the exact ref, and records nothing for the allow", async () => {
		const result = await authorizeCliDeferred(req, "destroy", RUNNER);

		expect(can).toHaveBeenCalledWith(CLI_ACTOR, "destroy", RUNNER);
		expect(enforce).not.toHaveBeenCalled();
		expect(enforceDecision).not.toHaveBeenCalled();
		expect(result).toEqual({
			actor: CLI_ACTOR,
			credential: "session",
			orgScope: orgScopeFor(CLI_ACTOR, "session"),
		});
	});

	it("records a denial through enforceDecision and answers 403, as authorizeCli does", async () => {
		const denied = { allowed: false, reason: "no_grant" };
		can.mockResolvedValueOnce(denied);

		const result = await authorizeCliDeferred(req, "destroy", RUNNER);

		expect(enforceDecision).toHaveBeenCalledWith(CLI_ACTOR, "destroy", RUNNER, denied);
		if (!("error" in result)) throw new Error("expected a refusal");
		expect(result.error.status).toBe(403);
		await expect(result.error.json()).resolves.toEqual({ error: "Forbidden" });
	});

	it("still refuses if enforceDecision ever stops throwing on a deny (fail closed)", async () => {
		can.mockResolvedValueOnce({ allowed: false, reason: "no_grant" });
		vi.mocked(enforceDecision).mockImplementationOnce(() => undefined);

		const result = await authorizeCliDeferred(req, "destroy", RUNNER);

		expect("error" in result && result.error.status).toBe(403);
	});

	it("propagates a PDP failure instead of turning it into an allow or a denial", async () => {
		const boom = new Error("pdp down");
		can.mockRejectedValueOnce(boom);

		await expect(authorizeCliDeferred(req, "destroy", RUNNER)).rejects.toBe(boom);
	});
});
