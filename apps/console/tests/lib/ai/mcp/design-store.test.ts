// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The revision and idempotency reads of the MCP design tools (lib/ai/mcp/design-store.ts), over a
// stood-in transaction: every read runs in the actor's RLS scope, an absent row reads as revision 0
// or null, and a key hash is bound to the caller's organisation and person.

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/db", () => ({ withActorScope: vi.fn() }));
vi.mock("@/lib/cli/resolve-project", () => ({ resolveCliWriteEnvironment: vi.fn() }));

import {
	designKeyHash,
	designRequestHash,
	findKeyedDesignWrite,
	findKeyedProjectCreate,
	findProjectByName,
	readCreatedProject,
	readDesignRevision,
	readEnvironmentDesignRevision,
} from "@/lib/ai/mcp/design-store";
import { resolveCliWriteEnvironment } from "@/lib/cli/resolve-project";
import type { Actor } from "@/lib/authz/types";
import { withActorScope } from "@/lib/db";
import { txAnswering } from "./tx-stub";

const ACTOR: Actor = { userId: "user-1", orgId: "org-1", credential: "agent_oauth", credentialRef: "client-1" };

/** Runs the scoped callback against a transaction answering `rowSets`. */
function scopeTo(...rowSets: unknown[][]) {
	const tx = txAnswering(...rowSets);
	vi.mocked(withActorScope).mockImplementation(((_actor: unknown, cb: (t: unknown) => unknown) => cb(tx)) as never);
	return tx;
}

beforeEach(() => vi.clearAllMocks());

describe("designKeyHash", () => {
	it("is a SHA-256 hex that differs by organisation, person and key", () => {
		const hash = designKeyHash(ACTOR, "key-1");
		expect(hash).toMatch(/^[0-9a-f]{64}$/);
		expect(designKeyHash(ACTOR, "key-1")).toBe(hash);
		expect(designKeyHash({ ...ACTOR, userId: "user-2" }, "key-1")).not.toBe(hash);
		expect(designKeyHash({ ...ACTOR, orgId: "org-2" }, "key-1")).not.toBe(hash);
		expect(designKeyHash(ACTOR, "key-2")).not.toBe(hash);
	});
});

describe("readDesignRevision", () => {
	it("reads the latest design-write row in the actor's scope, or 0", async () => {
		scopeTo([{ id: 42 }]);
		expect(await readDesignRevision(ACTOR, "p1", "e1")).toBe(42);
		expect(withActorScope).toHaveBeenCalledWith(ACTOR, expect.any(Function));
		scopeTo([]);
		expect(await readDesignRevision(ACTOR, "p1", "e1")).toBe(0);
	});
});

describe("readEnvironmentDesignRevision", () => {
	it("reads the revision of the environment the write would resolve, or 0 when there is none", async () => {
		vi.mocked(resolveCliWriteEnvironment).mockResolvedValueOnce({ ok: true, id: "e-default", name: "" });
		scopeTo([{ id: 7 }]);
		expect(await readEnvironmentDesignRevision(ACTOR, "p1", undefined)).toBe(7);
		expect(resolveCliWriteEnvironment).toHaveBeenCalledWith("p1", undefined);

		vi.mocked(resolveCliWriteEnvironment).mockResolvedValueOnce({ ok: false, reason: "not-found", requested: "nope" });
		expect(await readEnvironmentDesignRevision(ACTOR, "p1", "nope")).toBe(0);
	});
});

describe("findKeyedDesignWrite", () => {
	it("answers the revision of the row that recorded the key, or null", async () => {
		scopeTo([{ id: 9 }]);
		expect(await findKeyedDesignWrite(ACTOR, "p1", "h")).toBe(9);
		scopeTo([]);
		expect(await findKeyedDesignWrite(ACTOR, "p1", "h")).toBeNull();
	});
});

describe("findProjectByName", () => {
	it("answers the organisation's project of that name, or null", async () => {
		scopeTo([{ id: "p1" }]);
		expect(await findProjectByName(ACTOR, " API ")).toBe("p1");
		scopeTo([]);
		expect(await findProjectByName(ACTOR, "web")).toBeNull();
	});
});

describe("designRequestHash", () => {
	it("is a SHA-256 hex that ignores member order and absent members, and sees every value", () => {
		const hash = designRequestHash({ name: "api", design: { a: 1, b: [1, 2] } });
		expect(hash).toMatch(/^[0-9a-f]{64}$/);
		expect(designRequestHash({ design: { b: [1, 2], a: 1, c: undefined }, name: "api" })).toBe(hash);
		expect(designRequestHash({ name: "api", design: { a: 1, b: [2, 1] } })).not.toBe(hash);
		expect(designRequestHash({ name: "web", design: { a: 1, b: [1, 2] } })).not.toBe(hash);
	});
});

describe("findKeyedProjectCreate", () => {
	it("answers the project the key created with what its row recorded, or null", async () => {
		scopeTo([{ id: 12, projectId: "p1", projectName: "api", requestHash: "r" }]);
		expect(await findKeyedProjectCreate(ACTOR, "h")).toEqual({ projectId: "p1", revision: 12, projectName: "api", requestHash: "r" });
		expect(withActorScope).toHaveBeenCalledWith(ACTOR, expect.any(Function));
		scopeTo([]);
		expect(await findKeyedProjectCreate(ACTOR, "h")).toBeNull();
	});
});

describe("readCreatedProject", () => {
	it("answers nothing for a project the actor's organization does not hold", async () => {
		const tx = scopeTo([]);
		expect(await readCreatedProject(ACTOR, "p1", ["j1"])).toEqual({ slug: null, orgSlug: null, environmentIds: [], proposalId: null });
		expect(tx.select).toHaveBeenCalledTimes(1);
	});

	it("answers the address and the environments, and reads no proposal without scans", async () => {
		const tx = scopeTo([{ slug: "api", orgSlug: "acme" }], [{ id: "e1" }, { id: "e2" }]);
		expect(await readCreatedProject(ACTOR, "p1", null)).toEqual({ slug: "api", orgSlug: "acme", environmentIds: ["e1", "e2"], proposalId: null });
		expect(tx.select).toHaveBeenCalledTimes(2);
	});

	it("answers the first proposal of exactly those scans, or null before one is attached", async () => {
		scopeTo([{ slug: "api", orgSlug: "acme" }], [{ id: "e1" }], [{ id: "pr1" }]);
		expect((await readCreatedProject(ACTOR, "p1", ["j1"])).proposalId).toBe("pr1");
		scopeTo([{ slug: "api", orgSlug: "acme" }], [{ id: "e1" }], []);
		expect((await readCreatedProject(ACTOR, "p1", ["j1"])).proposalId).toBeNull();
	});
});
