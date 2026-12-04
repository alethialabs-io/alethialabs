// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The REAL authorization guard (lib/authz/guard.ts). Mocked boundary: the PDP (getPdp),
// scope/owner resolution, the injected-actor seam, and the CLI token verifier. Asserts
// the actor-resolution precedence (injected > session), the personal-scope fallback,
// enforce/can wiring + arguments, and every ForbiddenError → 403 branch.

import { beforeEach, describe, expect, it, vi } from "vitest";

// A build with no sign-in policy gate: this suite is not about the gate (tests/lib/sign-in-policy-coverage/ is).
// Partial: the suite's other reads of the edition stay real; only the gate's lookup answers "none".
vi.mock("@/lib/enterprise", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/enterprise")>()),
	getEnterprise: () => null,
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/auth/owner", () => ({ getOwnerScope: vi.fn() }));
// The sign-in policy gate the enterprise build registers (lib/auth/step-up.ts) has its own suites
// (tests/lib/sign-in-policy-gate/); here every entry passes it, as in a build with no gate.
vi.mock("@/lib/auth/step-up", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/auth/step-up")>()),
	enforceOrgEntry: async () => {},
	cliOrgSignInPolicyRefusal: async () => null,
}));
vi.mock("@/lib/auth/scope", () => ({ getActiveScope: vi.fn() }));
vi.mock("@/lib/authz", () => ({ getPdp: vi.fn() }));
vi.mock("@/lib/authz/actor-context", () => ({ getInjectedActor: vi.fn() }));
vi.mock("@/lib/cli/auth", () => ({ verifyCliToken: vi.fn() }));

// `isActiveOrgMember` reads the `member` table, and the service-token branch below calls it on EVERY
// request. vi.hoisted because the factory is hoisted above every const in this file. `dbWhere`
// records each predicate, so a test can ask whether the query counted only an ACTIVE row.
const { dbLimit, dbWhere } = vi.hoisted(() => ({ dbLimit: vi.fn(), dbWhere: vi.fn() }));
vi.mock("@/lib/db", () => ({
	getServiceDb: () => ({
		select: () => ({
			from: () => ({
				where: (predicate: unknown) => {
					dbWhere(predicate);
					return { limit: dbLimit };
				},
			}),
		}),
	}),
}));

import { getOwnerScope } from "@/lib/auth/owner";
import { getActiveScope } from "@/lib/auth/scope";
import { getPdp } from "@/lib/authz";
import { getInjectedActor } from "@/lib/authz/actor-context";
import { verifyCliToken } from "@/lib/cli/auth";
import { ForbiddenError, type Actor } from "@/lib/authz/types";
import { PgDialect } from "drizzle-orm/pg-core";
import { type SQL } from "drizzle-orm";

import {
	assertMintingProfileStillMember,
	authorize,
	authorizeCli,
	authorizeCliOrg,
	authorizeCliQuiet,
	ensureCliOrgAccess,
	orgScopeFor,
	userIdIsTheCaller,
	authorizeQuiet,
	authorizeUserId,
	currentActor,
} from "@/lib/authz/guard";

const SESSION_ACTOR: Actor = { credential: "session", userId: "u-session", orgId: "org-session" };
const INJECTED_ACTOR: Actor = { credential: "session", userId: "u-mcp", orgId: "org-mcp" };
const CLI_ACTOR: Actor = { credential: "session", userId: "u-cli", orgId: "org-cli" };

const enforce = vi.fn();
const can = vi.fn();

beforeEach(() => {
	vi.clearAllMocks();
	// Default PDP: allows everything.
	enforce.mockResolvedValue(undefined);
	can.mockResolvedValue({ allowed: true });
	vi.mocked(getPdp).mockReturnValue({
		enforce,
		can,
		bulkCheck: vi.fn(),
		listAccessible: vi.fn(),
	});
	// Default: no injected actor → session resolution path.
	vi.mocked(getInjectedActor).mockReturnValue(undefined);
	vi.mocked(getOwnerScope).mockResolvedValue({
		userId: "u-session",
		activeOrgId: "org-session",
	} as never);
	vi.mocked(getActiveScope).mockResolvedValue(SESSION_ACTOR);
});

describe("currentActor", () => {
	it("returns the injected actor without touching session resolution", async () => {
		vi.mocked(getInjectedActor).mockReturnValue(INJECTED_ACTOR);

		const actor = await currentActor();

		expect(actor).toBe(INJECTED_ACTOR);
		expect(getOwnerScope).not.toHaveBeenCalled();
		expect(getActiveScope).not.toHaveBeenCalled();
	});

	it("resolves from owner scope → getActiveScope(userId, activeOrgId) when not injected", async () => {
		const actor = await currentActor();

		// A fresh object carrying the session credential, built from the resolved scope.
		expect(actor).toEqual(SESSION_ACTOR);
		expect(getOwnerScope).toHaveBeenCalledTimes(1);
		expect(getActiveScope).toHaveBeenCalledWith("u-session", "org-session");
	});

	it("passes through an undefined activeOrgId (personal-scope fallback)", async () => {
		vi.mocked(getOwnerScope).mockResolvedValue({
			userId: "u-personal",
			activeOrgId: undefined,
		} as never);
		const personal: Actor = { credential: "session", userId: "u-personal", orgId: "u-personal" };
		vi.mocked(getActiveScope).mockResolvedValue(personal);

		const actor = await currentActor();

		// Personal org === userId in community.
		expect(actor.orgId).toBe(actor.userId);
		expect(getActiveScope).toHaveBeenCalledWith("u-personal", undefined);
	});
});

describe("authorize", () => {
	it("resolves the actor, enforces the verb with the exact ResourceRef, and returns the actor", async () => {
		const actor = await authorize("manage_connectors", {
			type: "connector",
			id: "c-1",
		});

		// A fresh object carrying the session credential, built from the resolved scope.
		expect(actor).toEqual(SESSION_ACTOR);
		expect(enforce).toHaveBeenCalledWith(SESSION_ACTOR, "manage_connectors", {
			type: "connector",
			id: "c-1",
		});
		expect(can).not.toHaveBeenCalled();
	});

	it("omits id (undefined) for create/list-style refs", async () => {
		await authorize("manage_connectors", { type: "connector" });

		expect(enforce).toHaveBeenCalledWith(SESSION_ACTOR, "manage_connectors", {
			type: "connector",
			id: undefined,
		});
	});

	it("propagates ForbiddenError from the PDP", async () => {
		const denial = new ForbiddenError(
			"manage_connectors",
			{ type: "connector" },
			"no_grant",
		);
		enforce.mockRejectedValueOnce(denial);

		await expect(
			authorize("manage_connectors", { type: "connector" }),
		).rejects.toBe(denial);
	});
});

describe("authorizeQuiet", () => {
	it("uses can() (never enforce) and returns the actor when allowed", async () => {
		const actor = await authorizeQuiet("manage_connectors", {
			type: "connector",
			id: "c-2",
		});

		// A fresh object carrying the session credential, built from the resolved scope.
		expect(actor).toEqual(SESSION_ACTOR);
		expect(can).toHaveBeenCalledWith(SESSION_ACTOR, "manage_connectors", {
			type: "connector",
			id: "c-2",
		});
		expect(enforce).not.toHaveBeenCalled();
	});

	it("throws ForbiddenError (carrying the decision reason) when denied", async () => {
		can.mockResolvedValueOnce({ allowed: false, reason: "no_grant" });

		const err = await authorizeQuiet("manage_connectors", {
			type: "connector",
			id: "c-3",
		}).catch((e) => e);

		expect(err).toBeInstanceOf(ForbiddenError);
		expect(err.reason).toBe("no_grant");
		expect(err.action).toBe("manage_connectors");
		expect(err.resource).toEqual({ type: "connector", id: "c-3" });
	});
});

// The tenancy boundary, as one table rather than one ternary per route. #4154 was not a defect in
// the SHAPE of a predicate — it was which values were in the list — so the values get a test.
describe("orgScopeFor", () => {
	it("pins a service token to its org and nothing else", () => {
		expect(
			orgScopeFor({ credential: "service_token", userId: "u-minter", orgId: "org-t" }, "service_token"),
		).toEqual(["org-t"]);
	});

	it("lets a session see its own personal org, where pre-#3942 runner jobs still live", () => {
		expect(
			orgScopeFor({ credential: "session", userId: "u-cli", orgId: "org-team" }, "session"),
		).toEqual(["org-team", "u-cli"]);
	});

	it("does not list one org twice when the session's scope IS the personal org", () => {
		expect(orgScopeFor({ credential: "session", userId: "u-cli", orgId: "u-cli" }, "session")).toEqual(
			["u-cli"],
		);
	});

	// The reason it is a non-empty tuple: drizzle renders `inArray(col, [])` as `false`, so an
	// empty scope is a boundary that matches nothing — as wrong as one that matches too much, and
	// the only one of the two that no test would notice.
	it("is never empty, for either credential", () => {
		for (const credential of ["session", "service_token"] as const) {
			expect(
				orgScopeFor({ credential, userId: "u", orgId: "o" }, credential).length,
			).toBeGreaterThan(0);
		}
	});

	// The minter's personal org is the value #4154 was about: a token must never carry it.
	it("never gives a token the minter's personal org", () => {
		expect(
			orgScopeFor({ credential: "service_token", userId: "u-minter", orgId: "org-t" }, "service_token"),
		).not.toContain("u-minter");
	});
});

// #4298. `ensureCliOrgAccess` and `assertMintingProfileStillMember` were ONE function, and the merge
// was the defect underneath the defect: the two callers ask different questions of the same
// arguments. These describes pin both answers, and — the part that matters — pin that splitting them
// did not delete the offboarding control.
//
// `dbLimit` is the mocked `isOrgMember` read: `[{ id: … }]` is "a member", `[]` is "not".
// #4298. The three reads that scope on the caller's own `user_id` as well as their org — the org
// list and the two agent-identity reads — ask this ONE question, and it is a named predicate rather
// than `credential === "service_token"` at each site for the reason `orgScopeFor`'s own doc gives: a
// ternary's else-arm is the WIDE one, so a third credential kind would inherit "this is a human" at
// three call sites at once.
describe("userIdIsTheCaller", () => {
	it("is true for a session — the id IS the human asking", () => {
		expect(userIdIsTheCaller("session")).toBe(true);
	});

	it("is false for a service token — the id is the minting profile", () => {
		expect(userIdIsTheCaller("service_token")).toBe(false);
	});

	// The predicate has to SEPARATE the two, or every call site collapses to one arm and the reads
	// are back to where #4154 found them.
	it("separates the two credentials", () => {
		expect(userIdIsTheCaller("session")).not.toBe(
			userIdIsTheCaller("service_token"),
		);
	});
});

describe("ensureCliOrgAccess", () => {
	const MANAGE = ["manage_members", { type: "member" }] as const;

	it("admits a service token to the org it is pinned to", async () => {
		expect(
			await ensureCliOrgAccess(
				{ credential: "service_token", userId: "u-minter", orgId: "org-t" },
				"service_token",
				"org-t",
				...MANAGE,
			),
		).toBeNull();
		expect(dbLimit).not.toHaveBeenCalled();
	});

	// THE DEFECT. A token pinned to org T, minted by someone who is also in org U, used to reach
	// org U because the membership fall-through asked about the MINTER.
	it("refuses a service token an org its minter belongs to but its pin does not name", async () => {
		dbLimit.mockResolvedValue([{ id: "m-minter-in-org-u" }]);
		const denied = await ensureCliOrgAccess(
			{ credential: "service_token", userId: "u-minter", orgId: "org-t" },
			"service_token",
			"org-u",
			...MANAGE,
		);
		expect(denied?.status).toBe(403);
	});

	// …and it must not even ASK. A membership query whose answer is ignored is a query that the
	// next edit will start trusting.
	it("does not consult membership or the PDP at all for a service token", async () => {
		dbLimit.mockResolvedValue([{ id: "m-minter-in-org-u" }]);
		await ensureCliOrgAccess(
			{ credential: "service_token", userId: "u-minter", orgId: "org-t" },
			"service_token",
			"org-u",
			...MANAGE,
		);
		expect(dbLimit).not.toHaveBeenCalled();
		expect(can).not.toHaveBeenCalled();
	});

	it("admits a session to its own resolved org without a query", async () => {
		expect(
			await ensureCliOrgAccess(CLI_ACTOR, "session", "org-cli", ...MANAGE),
		).toBeNull();
		expect(dbLimit).not.toHaveBeenCalled();
	});

	it("admits a session to another org where it is an active member holding the permission", async () => {
		dbLimit.mockResolvedValue([{ id: "m-1" }]);
		const inOther: Actor = { credential: "session", userId: "u-cli", orgId: "org-other" };
		vi.mocked(getActiveScope).mockResolvedValue(inOther);
		expect(await ensureCliOrgAccess(CLI_ACTOR, "session", "org-other", ...MANAGE)).toBeNull();
		// The permission is asked of the PATH org's scope, not of the caller's resolved one.
		expect(getActiveScope).toHaveBeenCalledWith("u-cli", "org-other");
		expect(can).toHaveBeenCalledWith(inOther, "manage_members", {
			type: "member",
			id: undefined,
		});
	});

	// #5479. A member row was the whole test, so the route's permission was checked in one org and
	// the write landed in another.
	it("refuses a session member of another org who lacks the permission there", async () => {
		dbLimit.mockResolvedValue([{ id: "m-viewer" }]);
		vi.mocked(getActiveScope).mockResolvedValue({ userId: "u-cli", orgId: "org-other" });
		can.mockResolvedValue({ allowed: false });
		const denied = await ensureCliOrgAccess(CLI_ACTOR, "session", "org-other", ...MANAGE);
		expect(denied?.status).toBe(403);
	});

	// The shape the defect was reached by: a caller in their PERSONAL scope, where they own
	// everything, naming an org they are an ordinary member of.
	it("does not let a personal-scope caller carry its own-org permission into another org", async () => {
		const personal: Actor = { credential: "session", userId: "u-p", orgId: "u-p" };
		dbLimit.mockResolvedValue([{ id: "m-viewer" }]);
		vi.mocked(getActiveScope).mockResolvedValue({ userId: "u-p", orgId: "org-b" });
		can.mockImplementation(async (a: Actor) => ({ allowed: a.orgId === "u-p" }));
		const denied = await ensureCliOrgAccess(personal, "session", "org-b", ...MANAGE);
		expect(denied?.status).toBe(403);
	});

	it("refuses a session with no ACTIVE member row in that org, without asking the PDP", async () => {
		dbLimit.mockResolvedValue([]);
		const denied = await ensureCliOrgAccess(CLI_ACTOR, "session", "org-other", ...MANAGE);
		expect(denied?.status).toBe(403);
		expect(can).not.toHaveBeenCalled();
	});

	it("refuses when the scope resolver lands on a different org than the path names", async () => {
		dbLimit.mockResolvedValue([{ id: "m-1" }]);
		vi.mocked(getActiveScope).mockResolvedValue({ userId: "u-cli", orgId: "org-third" });
		const denied = await ensureCliOrgAccess(CLI_ACTOR, "session", "org-other", ...MANAGE);
		expect(denied?.status).toBe(403);
		expect(can).not.toHaveBeenCalled();
	});

	it("admits a session to its own personal org with no member row", async () => {
		vi.mocked(getActiveScope).mockResolvedValue({ userId: "u-cli", orgId: "u-cli" });
		expect(await ensureCliOrgAccess(CLI_ACTOR, "session", "u-cli", ...MANAGE)).toBeNull();
		expect(dbLimit).not.toHaveBeenCalled();
	});
});

describe("authorizeCliOrg", () => {
	it("returns the actor scoped to the PATH org for a cross-org session", async () => {
		dbLimit.mockResolvedValue([{ id: "m-1" }]);
		const inOther: Actor = { credential: "session", userId: "u-cli", orgId: "org-other" };
		vi.mocked(getActiveScope).mockResolvedValue(inOther);
		expect(
			await authorizeCliOrg(CLI_ACTOR, "session", "org-other", "manage_members", {
				type: "member",
			}),
		).toEqual({ actor: inOther });
	});
});

/** Whether a recorded `member` predicate requires `status = 'active'`. */
function requiresActive(predicate: SQL): boolean {
	const { sql, params } = new PgDialect().sqlToQuery(predicate);
	return /"member"\."status" = \$\d+/.test(sql) && params.includes("active");
}

/**
 * A member row that is SUSPENDED: a status-blind membership query finds it, a query that counts
 * only active rows does not. This is the row the scope resolver stopped landing on in #5484.
 */
function suspendedRow(): void {
	dbLimit.mockImplementation(async () => {
		const last = dbWhere.mock.calls.at(-1)?.[0];
		return last && requiresActive(last) ? [] : [{ id: "m-suspended" }];
	});
}

describe("membership checks count only an ACTIVE member row (#5484)", () => {
	// The minter is suspended in the pinned org. Their default scope is another org (the resolver
	// no longer lands on a suspended row), so the fast path does not fire and the query decides.
	it("assertMintingProfileStillMember refuses a minter SUSPENDED in the pinned org", async () => {
		suspendedRow();
		const denied = await assertMintingProfileStillMember(
			{ userId: "u-minter", orgId: "org-other" },
			"org-t",
		);
		expect(denied?.status).toBe(403);
	});

	it("authorizeCli refuses a service token whose minter is SUSPENDED in the pinned org", async () => {
		suspendedRow();
		vi.mocked(verifyCliToken).mockResolvedValue({
			payload: {
				sub: "u-minter",
				type: "access",
				service_token_org_id: "org-A",
				service_token_id: "tok-1",
			},
			error: null,
		});
		vi.mocked(getActiveScope).mockResolvedValue({ userId: "u-minter", orgId: "org-A" });
		const result = await authorizeCli(new Request("https://example.test/api/cli"), "manage_tokens", {
			type: "org",
		});
		expect("error" in result && result.error.status).toBe(403);
		expect(enforce).not.toHaveBeenCalled();
	});

	it("authorizeCli refuses an X-Alethia-Org header naming an org the caller is SUSPENDED in", async () => {
		suspendedRow();
		vi.mocked(verifyCliToken).mockResolvedValue({
			payload: { sub: "u-cli", type: "access" },
			error: null,
		});
		vi.mocked(getActiveScope).mockResolvedValue({ userId: "u-cli", orgId: "org-susp" });
		const result = await authorizeCli(
			new Request("https://example.test/api/cli", { headers: { "X-Alethia-Org": "org-susp" } }),
			"view",
			{ type: "org" },
		);
		expect("error" in result && result.error.status).toBe(403);
		expect(enforce).not.toHaveBeenCalled();
	});

	it("an ACTIVE row still passes, so the checks did not become refuse-all", async () => {
		dbLimit.mockResolvedValue([{ id: "m-active" }]);
		expect(
			await assertMintingProfileStillMember({ userId: "u-minter", orgId: "org-other" }, "org-t"),
		).toBeNull();
		expect(requiresActive(dbWhere.mock.calls.at(-1)?.[0])).toBe(true);
	});
});

describe("assertMintingProfileStillMember", () => {
	// The offboarding case, and the whole reason this is a separate function: the token keeps
	// working after its author leaves, because revoking tokens is not part of removing a person.
	it("refuses a pinned org whose minting profile has been removed", async () => {
		dbLimit.mockResolvedValue([]);
		const denied = await assertMintingProfileStillMember(
			{ userId: "u-departed", orgId: "org-their-remaining" },
			"org-t",
		);
		expect(denied?.status).toBe(403);
		expect(dbLimit).toHaveBeenCalled();
	});

	// THE REGRESSION THE SPLIT EXISTS TO AVOID. This is the normal, overwhelming case for a service
	// token: still a member, but the default scope is some OTHER org. `ensureCliOrgAccess`'s token
	// arm — equality alone — would 403 it, which would have broken every scripted `connector` call.
	it("admits a still-member whose default scope is a different org", async () => {
		dbLimit.mockResolvedValue([{ id: "m-still" }]);
		expect(
			await assertMintingProfileStillMember(
				{ userId: "u-minter", orgId: "org-default" },
				"org-t",
			),
		).toBeNull();
	});

	it("takes the fast path when the default scope already IS the pin", async () => {
		expect(
			await assertMintingProfileStillMember(
				{ userId: "u-minter", orgId: "org-t" },
				"org-t",
			),
		).toBeNull();
		expect(dbLimit).not.toHaveBeenCalled();
	});
});

describe("authorizeCli", () => {
	const req = new Request("https://example.test/api/cli");

	it("returns the verifier's error Response when the token is invalid", async () => {
		const errorResponse = new Response("nope", { status: 401 });
		vi.mocked(verifyCliToken).mockResolvedValue({
			payload: null,
			error: errorResponse,
		} as never);

		const result = await authorizeCli(req, "manage_connectors", {
			type: "connector",
		});

		expect(result).toEqual({ error: errorResponse });
		expect("actor" in result).toBe(false);
		expect(getActiveScope).not.toHaveBeenCalled();
	});

	it("returns a 400 Response when the token payload has no subject", async () => {
		vi.mocked(verifyCliToken).mockResolvedValue({
			payload: {},
			error: undefined,
		} as never);

		const result = await authorizeCli(req, "manage_connectors", {
			type: "connector",
		});

		expect("error" in result).toBe(true);
		const { error } = result as { error: Response };
		expect(error.status).toBe(400);
		await expect(error.json()).resolves.toEqual({
			error: "Invalid token payload",
		});
	});

	it("resolves the actor from the token sub, enforces, and returns the actor", async () => {
		vi.mocked(verifyCliToken).mockResolvedValue({
			payload: { sub: "u-cli" },
			error: undefined,
		} as never);
		vi.mocked(getActiveScope).mockResolvedValue(CLI_ACTOR);

		const result = await authorizeCli(req, "manage_connectors", {
			type: "connector",
			id: "c-9",
		});

		expect(getActiveScope).toHaveBeenCalledWith("u-cli");
		expect(enforce).toHaveBeenCalledWith(CLI_ACTOR, "manage_connectors", {
			type: "connector",
			id: "c-9",
		});
		expect(result).toEqual({
			actor: CLI_ACTOR,
			credential: "session",
			orgScope: orgScopeFor(CLI_ACTOR, "session"),
		});
	});

	it("maps a ForbiddenError to a 403 Response", async () => {
		vi.mocked(verifyCliToken).mockResolvedValue({
			payload: { sub: "u-cli" },
			error: undefined,
		} as never);
		vi.mocked(getActiveScope).mockResolvedValue(CLI_ACTOR);
		enforce.mockRejectedValueOnce(
			new ForbiddenError(
				"manage_connectors",
				{ type: "connector" },
				"no_grant",
			),
		);

		const result = await authorizeCli(req, "manage_connectors", {
			type: "connector",
		});

		expect("error" in result).toBe(true);
		const { error } = result as { error: Response };
		expect(error.status).toBe(403);
		await expect(error.json()).resolves.toEqual({ error: "Forbidden" });
	});

	it("rethrows non-Forbidden errors", async () => {
		vi.mocked(verifyCliToken).mockResolvedValue({
			payload: { sub: "u-cli" },
			error: undefined,
		} as never);
		vi.mocked(getActiveScope).mockResolvedValue(CLI_ACTOR);
		const boom = new Error("pdp down");
		enforce.mockRejectedValueOnce(boom);

		await expect(
			authorizeCli(req, "manage_connectors", { type: "connector" }),
		).rejects.toBe(boom);
	});
});

// #5670: the quiet CLI variant asks the SAME question with can(), and never enforce() — which is the
// call that records. tests/kubeconfig-mint/cli-poll-entry-recording.test.ts drives both through the
// real PDP recording path; this pins the wiring.
describe("authorizeCliQuiet", () => {
	const req = new Request("https://example.test/api/cli");

	beforeEach(() => {
		vi.mocked(verifyCliToken).mockResolvedValue({ payload: { sub: "u-cli" }, error: null });
		vi.mocked(getActiveScope).mockResolvedValue(CLI_ACTOR);
	});

	it("asks can() with the exact ref, never enforce(), and answers like authorizeCli", async () => {
		const result = await authorizeCliQuiet(req, "access_readonly", { type: "cluster", id: "k-1" });

		expect(can).toHaveBeenCalledWith(CLI_ACTOR, "access_readonly", { type: "cluster", id: "k-1" });
		expect(enforce).not.toHaveBeenCalled();
		expect(result).toEqual({
			actor: CLI_ACTOR,
			credential: "session",
			orgScope: orgScopeFor(CLI_ACTOR, "session"),
		});
	});

	it("maps a denied decision to the same 403 Response", async () => {
		can.mockResolvedValueOnce({ allowed: false, reason: "no_grant" });

		const result = await authorizeCliQuiet(req, "access_readonly", { type: "cluster", id: "k-1" });

		expect("actor" in result).toBe(false);
		if (!("error" in result)) throw new Error("expected a refusal");
		expect(result.error.status).toBe(403);
		await expect(result.error.json()).resolves.toEqual({ error: "Forbidden" });
		expect(enforce).not.toHaveBeenCalled();
	});

	it("propagates a PDP failure instead of turning it into an allow or a denial", async () => {
		const boom = new Error("pdp down");
		can.mockRejectedValueOnce(boom);

		await expect(authorizeCliQuiet(req, "access_readonly", { type: "cluster" })).rejects.toBe(boom);
	});
});

// ── X-Alethia-Org: THE SCOPE SERVED IS THE SCOPE NAMED (#3863). ──
//
// `isOrgMember` returns true when orgId === userId — a personal org's id IS the user id, so it
// has no `member` row and needs none. That made the header check pass for a value every caller
// can supply about themselves; the scope resolver then found no member row for it and fell back
// to the caller's EARLIEST membership, so `X-Alethia-Org: <own user id>` was answered with a TEAM
// org's rows. Not an escalation — the fallback lands on an org they belong to — but the request
// was answered from a scope it never named, and `jobs cancel --latest` resolves through the same
// list.
//
// Two halves close it, and this file owns the second: ee/src/scope.ts resolves a personal org to
// itself (ee/src/scope.test.ts), and authorizeCli refuses ANY scope that is not the org the header
// named, rather than serving the substitute.
describe("authorizeCli with an X-Alethia-Org header", () => {
	/** A request from an ordinary (non-service) CLI token, carrying an org header. */
	function headerReq(headerOrg: string): Request {
		const headers = new Headers({ "X-Alethia-Org": headerOrg });
		return new Request("https://example.test/api/cli", { headers });
	}

	beforeEach(() => {
		vi.mocked(verifyCliToken).mockResolvedValue({
			payload: { sub: "u-cli", type: "access" },
			error: undefined,
		} as never);
	});

	// THE ONE THAT MATTERS. The header names the caller's own user id — the personal org — and
	// resolution comes back pointing at a team org. That is exactly the #3863 sequence, and the
	// answer is a refusal.
	it("REFUSES when resolution lands on an org other than the one the header named", async () => {
		// The member check passes on the personal-org branch without touching the database: if
		// this ever needs a row, the branch under test has moved.
		vi.mocked(getActiveScope).mockResolvedValue({
			userId: "u-cli",
			orgId: "org-team",
		});

		const result = await authorizeCli(headerReq("u-cli"), "manage_connectors", {
			type: "connector",
		});

		expect("error" in result).toBe(true);
		expect((result as { error: Response }).error.status).toBe(403);
		// The 403 came from the scope check and from NOTHING ELSE. Without this the same status
		// would be produced by a PDP denial, an invalid token or a missing member row, and the
		// test would pass while measuring a mechanism it is not about.
		expect(getActiveScope).toHaveBeenCalledWith("u-cli", "u-cli");
		expect(enforce).not.toHaveBeenCalled();
		expect(dbLimit).not.toHaveBeenCalled();
	});

	// The other side of the same branch: the header IS honoured when resolution agrees with it,
	// so the refusal above is not simply "personal-org headers are rejected".
	it("scopes to the caller's PERSONAL org when the header names it and resolution agrees", async () => {
		vi.mocked(getActiveScope).mockResolvedValue({
			userId: "u-cli",
			orgId: "u-cli",
		});

		const result = await authorizeCli(headerReq("u-cli"), "manage_connectors", {
			type: "connector",
		});

		expect(result).toEqual({
			actor: { userId: "u-cli", orgId: "u-cli", credential: "session" },
			credential: "session",
			orgScope: ["u-cli"],
		});
		// The literal, not `actor.userId`: the team org the old fallback served was "org-team".
		expect((result as { actor: Actor }).actor.orgId).toBe("u-cli");
		expect(enforce).toHaveBeenCalledWith(
			{ userId: "u-cli", orgId: "u-cli", credential: "session" },
			"manage_connectors",
			{
				type: "connector",
				id: undefined,
			},
		);
	});

	it("honours a header naming a team org the caller is a member of", async () => {
		dbLimit.mockResolvedValue([{ id: "m-1" }]);
		vi.mocked(getActiveScope).mockResolvedValue({
			userId: "u-cli",
			orgId: "org-team",
		});

		const result = await authorizeCli(
			headerReq("org-team"),
			"manage_connectors",
			{
				type: "connector",
			},
		);

		expect(result).toEqual({
			actor: { userId: "u-cli", orgId: "org-team", credential: "session" },
			credential: "session",
			orgScope: ["org-team", "u-cli"],
		});
		expect(getActiveScope).toHaveBeenCalledWith("u-cli", "org-team");
	});

	it("REFUSES a header naming an org with no member row, resolving no scope at all", async () => {
		dbLimit.mockResolvedValue([]);

		const result = await authorizeCli(
			headerReq("org-stranger"),
			"manage_connectors",
			{
				type: "connector",
			},
		);

		expect("error" in result).toBe(true);
		expect((result as { error: Response }).error.status).toBe(403);
		expect(getActiveScope).not.toHaveBeenCalled();
		expect(enforce).not.toHaveBeenCalled();
	});

	// AN ERROR IS NOT AN ABSENCE. A failed membership read must not render as "not a member" —
	// that is one blip away from a 403 storm indistinguishable from a real denial, and one
	// inverted branch away from the silent wrong scope this whole describe block is about.
	it("propagates a member-lookup failure instead of turning it into a denial", async () => {
		const boom = new Error("connection terminated");
		dbLimit.mockRejectedValue(boom);

		await expect(
			authorizeCli(headerReq("org-team"), "manage_connectors", {
				type: "connector",
			}),
		).rejects.toBe(boom);
	});

	it("propagates a scope-resolution failure instead of turning it into a denial", async () => {
		const boom = new Error("connection terminated");
		dbLimit.mockResolvedValue([{ id: "m-1" }]);
		vi.mocked(getActiveScope).mockRejectedValue(boom);

		await expect(
			authorizeCli(headerReq("org-team"), "manage_connectors", {
				type: "connector",
			}),
		).rejects.toBe(boom);
	});

	// The no-header path has no named org to compare against — resolving the caller's default
	// scope IS the intent there, so it must not acquire a refusal it never asked for.
	it("leaves the header-less path resolving the default scope", async () => {
		vi.mocked(getActiveScope).mockResolvedValue(CLI_ACTOR);

		const result = await authorizeCli(
			new Request("https://example.test/api/cli"),
			"manage_connectors",
			{ type: "connector" },
		);

		expect(result).toEqual({
			actor: CLI_ACTOR,
			credential: "session",
			orgScope: orgScopeFor(CLI_ACTOR, "session"),
		});
		expect(getActiveScope).toHaveBeenCalledWith("u-cli");
	});
});

// ── SERVICE-ACCOUNT TOKENS: the organization pin. ──
//
// A service token's org is fixed when it is minted. An interactive session picks its org with an
// `X-Alethia-Org` header, which is safe because a human's own memberships bound it; a machine
// credential has no human behind it, so honouring that header would let a token issued to one tenant
// act on another. CLI routes query via getServiceDb() with NO RLS beneath them, so this branch IS the
// tenancy boundary for anything driven from a pipeline.
//
// Asserted here as BEHAVIOUR rather than as source text: the Go-side equivalent was caught by the
// anti-vacuity tripwire for scanning source and executing none of the code, and this is the same
// property on the other side of the wire.
describe("authorizeCli with a service-account token", () => {
	const SERVICE_ACTOR: Actor = { credential: "session", userId: "u-minter", orgId: "org-A" };

	/** A request carrying a service-token payload, optionally scoped by an org header. */
	function serviceReq(headerOrg?: string): Request {
		const headers = new Headers();
		if (headerOrg) headers.set("X-Alethia-Org", headerOrg);
		return new Request("https://example.test/api/cli", { headers });
	}

	beforeEach(() => {
		vi.mocked(verifyCliToken).mockResolvedValue({
			payload: {
				sub: "u-minter",
				type: "access",
				service_token_org_id: "org-A",
				service_token_id: "tok-1",
				service_token_scopes: ["read", "design", "plan", "apply", "destroy"],
				service_token_project_ids: null,
			},
			error: undefined,
		} as never);
		vi.mocked(getActiveScope).mockResolvedValue(SERVICE_ACTOR);
		// The minting profile is a member of org-A by default.
		dbLimit.mockResolvedValue([{ id: "m-1" }]);
	});

	it("scopes to the token's own org when no header is sent", async () => {
		const result = await authorizeCli(serviceReq(), "manage_tokens", {
			type: "org",
		});

		// The PINNED org, not `getActiveScope(userId)` — which would resolve whichever org that
		// PERSON last had active, i.e. somebody's session state standing in for a machine's scope.
		expect(getActiveScope).toHaveBeenCalledWith("u-minter", "org-A");
		expect(result).toEqual({
			// Marked on the actor itself, so a server action reached through runWithActor can tell
			// the minter is not the caller (lib/authz/actor-credential.ts).
			actor: {
				...SERVICE_ACTOR,
				credential: "service_token",
				ceiling: { scopes: ["read", "design", "plan", "apply", "destroy"], projectIds: null },
				// Which token, so an approval can be bound to it (lib/approvals).
				credentialRef: "tok-1",
			},
			credential: "service_token",
			serviceTokenId: "tok-1",
			orgScope: [SERVICE_ACTOR.orgId],
		});
	});

	it("accepts a header that AGREES with the token's org", async () => {
		const result = await authorizeCli(serviceReq("org-A"), "manage_tokens", {
			type: "org",
		});

		expect(getActiveScope).toHaveBeenCalledWith("u-minter", "org-A");
		expect(result).toEqual({
			// Marked on the actor itself, so a server action reached through runWithActor can tell
			// the minter is not the caller (lib/authz/actor-credential.ts).
			actor: {
				...SERVICE_ACTOR,
				credential: "service_token",
				ceiling: { scopes: ["read", "design", "plan", "apply", "destroy"], projectIds: null },
				// Which token, so an approval can be bound to it (lib/approvals).
				credentialRef: "tok-1",
			},
			credential: "service_token",
			serviceTokenId: "tok-1",
			orgScope: [SERVICE_ACTOR.orgId],
		});
	});

	// #5310: a route that binds state to the calling credential reads the token's OWN id. A payload
	// carrying the org pin with no id is not one verifyCliToken produces, so it is refused rather than
	// handed on as an anonymous token every other token of that profile would be indistinguishable from.
	it("hands the route the token's own id, and refuses a pinned payload that has none", async () => {
		const ok = await authorizeCli(serviceReq(), "manage_tokens", { type: "org" });
		expect(ok).toMatchObject({ credential: "service_token", serviceTokenId: "tok-1" });
		enforce.mockClear();

		vi.mocked(verifyCliToken).mockResolvedValue({
			payload: { sub: "u-minter", type: "access", service_token_org_id: "org-A" },
			error: undefined,
		} as never);
		const refused = await authorizeCli(serviceReq(), "manage_tokens", { type: "org" });
		expect("error" in refused && refused.error.status).toBe(403);
		expect(enforce).not.toHaveBeenCalled();
	});

	// THE ONE THAT MATTERS. Refused, never ignored: ignoring it would let a pipeline believe it is
	// writing to org B while every write lands in org A — a wrong answer that looks like a right one.
	it("REFUSES a header naming a different org, and resolves no scope at all", async () => {
		const result = await authorizeCli(serviceReq("org-B"), "manage_tokens", {
			type: "org",
		});

		expect("error" in result).toBe(true);
		expect((result as { error: Response }).error.status).toBe(403);
		expect(getActiveScope).not.toHaveBeenCalled();
		expect(enforce).not.toHaveBeenCalled();
	});

	// Membership is re-checked on EVERY request rather than trusted from mint time — otherwise
	// revoking somebody's access would leave their tokens live, which is the offboarding hole
	// long-lived credentials are known for.
	it("REFUSES when the minting profile is no longer a member of the token's org", async () => {
		dbLimit.mockResolvedValue([]);

		const result = await authorizeCli(serviceReq(), "manage_tokens", {
			type: "org",
		});

		expect("error" in result).toBe(true);
		expect((result as { error: Response }).error.status).toBe(403);
		expect(enforce).not.toHaveBeenCalled();
	});

	// The pin is a NAMED org exactly as a header is, so it gets the same #3863 treatment: the scope
	// served must BE the pinned org. A token pinned to its minter's personal org would otherwise
	// resolve through the same missing-member-row fallback and drive a pipeline against a team org
	// nobody named — the "writing to org B while every write lands in org A" failure this block
	// already refuses in its header form.
	it("REFUSES when the pinned org resolves to a different scope", async () => {
		vi.mocked(getActiveScope).mockResolvedValue({
			userId: "u-minter",
			orgId: "org-B",
		});

		const result = await authorizeCli(serviceReq(), "manage_tokens", {
			type: "org",
		});

		expect("error" in result).toBe(true);
		expect((result as { error: Response }).error.status).toBe(403);
		// From the scope check, not from the PDP or the membership re-check.
		expect(dbLimit).toHaveBeenCalled();
		expect(getActiveScope).toHaveBeenCalledWith("u-minter", "org-A");
		expect(enforce).not.toHaveBeenCalled();
	});

	// The pin decides SCOPE; it does not grant permission. The PDP still rules on the action, and a
	// denial is a 403 like any other — a service token is not a way around authorization.
	it("still defers to the PDP, mapping a ForbiddenError to 403", async () => {
		enforce.mockRejectedValueOnce(
			new ForbiddenError("manage_tokens", { type: "org" }, "no_grant"),
		);

		const result = await authorizeCli(serviceReq(), "manage_tokens", {
			type: "org",
		});

		expect("error" in result).toBe(true);
		expect((result as { error: Response }).error.status).toBe(403);
	});

	it("rethrows a non-Forbidden PDP error rather than turning it into a denial", async () => {
		const boom = new Error("pdp down");
		enforce.mockRejectedValueOnce(boom);

		await expect(
			authorizeCli(serviceReq(), "manage_tokens", { type: "org" }),
		).rejects.toBe(boom);
	});
});

describe("authorizeUserId", () => {
	it("resolves the actor, enforces, and returns null when allowed", async () => {
		vi.mocked(getActiveScope).mockResolvedValue(CLI_ACTOR);

		const result = await authorizeUserId("u-cli", "manage_connectors", {
			type: "connector",
			id: "c-7",
		});

		expect(result).toBeNull();
		expect(getActiveScope).toHaveBeenCalledWith("u-cli");
		expect(enforce).toHaveBeenCalledWith(CLI_ACTOR, "manage_connectors", {
			type: "connector",
			id: "c-7",
		});
	});

	it("returns a 403 Response on ForbiddenError", async () => {
		vi.mocked(getActiveScope).mockResolvedValue(CLI_ACTOR);
		enforce.mockRejectedValueOnce(
			new ForbiddenError(
				"manage_connectors",
				{ type: "connector" },
				"no_grant",
			),
		);

		const result = await authorizeUserId("u-cli", "manage_connectors", {
			type: "connector",
		});

		expect(result).not.toBeNull();
		expect(result?.status).toBe(403);
		await expect(result?.json()).resolves.toEqual({ error: "Forbidden" });
	});

	it("rethrows non-Forbidden errors", async () => {
		vi.mocked(getActiveScope).mockResolvedValue(CLI_ACTOR);
		const boom = new Error("pdp down");
		enforce.mockRejectedValueOnce(boom);

		await expect(
			authorizeUserId("u-cli", "manage_connectors", { type: "connector" }),
		).rejects.toBe(boom);
	});
});
