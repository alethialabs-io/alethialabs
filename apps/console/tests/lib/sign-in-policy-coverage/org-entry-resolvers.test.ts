// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// @vitest-environment node

// EVERY ORG-ENTRY RESOLVER IS ACCOUNTED FOR (EDN-S4c). A module that resolves an organization scope
// for a person — references `getActiveScope` or `resolveTurnActor` (./org-entry-census.ts says
// exactly what counts, and what it cannot see) — is in exactly one class of the ledger below:
//
//   ASKS_ITSELF  it references one of the sign-in policy gate's entry points (lib/auth/step-up.ts).
//   ASKED_BY     a NEIGHBOUR (a module it imports, or one that imports it) asks the gate on its behalf;
//                the neighbour is named, and both halves are checked: the edge and the asking.
//   NOT_ENTRY    it resolves a scope for no session at all (a webhook, a sweeper, a background
//                sender); the reason is the entry.
//   PENDING      a known gap, tracked by a named open issue.
//
// A new resolver fails the first test until it is classified, so it cannot skip the gate silently.
// An entry whose module no longer resolves fails the second, so the ledger cannot outlive the code.

import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { type CensusSource, GATE_MODULE, readConsoleSources, takeCensus } from "./org-entry-census";

/** Modules that ask the gate themselves. */
const ASKS_ITSELF: readonly string[] = [
	// The gate: `cliRequestOrg` resolves the CLI request's org in order to ask about it.
	"lib/auth/step-up.ts",
	// `currentActor()`, `authorizeInOrg()`, `authorizeCliOrg()` (EDN-S4b).
	"lib/authz/guard.ts",
	// A chat turn, about the request's session, for the org it runs and bills in (EDN-S4c).
	"lib/agent/turn-route.ts",
	// The realtime re-check, about the session its stream snapshotted (EDN-S4c).
	"lib/realtime/reauth.ts",
	// The routes that call `getActiveScope` themselves, about the request's session (EDN-S4c).
	"app/api/stream/jobs/[id]/route.ts",
	"app/api/stream/jobs/[id]/download/route.ts",
	"app/api/support/cases/[id]/attachments/route.ts",
	"app/api/support/attachments/[id]/route.ts",
	// The MCP consent screen leaves out an org whose policy the session does not meet (EDN-S4d).
	"lib/agents/consent-context.ts",
	// The draft-claim heartbeat, about the request's session, for the org it renews in (EDN-S4d).
	"app/api/elench/drafts/heartbeat/route.ts",
];

/** Modules a neighbour asks for, with that neighbour and why. */
const ASKED_BY: Readonly<Record<string, { by: string; why: string }>> = {
	"lib/ai/mcp/actor.ts": {
		by: "app/api/mcp/route.ts",
		why: "resolves an MCP token's actor; the route asks the gate about the session that approved the token (`sid`) before serving",
	},
	"app/api/jobs/route.ts": {
		by: "lib/cli/auth.ts",
		why: "a CLI route: `verifyCliToken` asks the gate for the request's org (its X-Alethia-Org header, else the default scope) on every use",
	},
	"lib/cli/providers.ts": {
		by: "lib/cli/auth.ts",
		why: "the CLI provider routes' guard: it calls `verifyCliToken`, which asks the gate for the request's org",
	},
	"lib/agents/cli-agent.ts": {
		by: "lib/cli/auth.ts",
		why: "the CLI agent-call gate, reached from `verifyCliToken`'s callers; the org it defaults to is the one `verifyCliToken` asked about",
	},
};

/** Modules that resolve a scope for no session. */
const NOT_ENTRY: Readonly<Record<string, string>> = {
	"lib/billing/payment-holds/sweeper.ts": "a background sweeper: acts for an org's billing, with no session",
	"lib/gifts/notice-sender.ts": "a background sender: resolves the recipient's scope to word a notice, with no session",
	"lib/git/pr-loop/loop-actor.ts": "a webhook loop: acts as the installation's `installed_by`, with no session",
};

/**
 * Known gaps, each with the open issue that closes it. Empty since EDN-S4d (#8728): every org-entry
 * resolver the census sees is accounted for. A new gap is added here only with an open issue.
 */
const PENDING: Readonly<Record<string, { issue: number; why: string }>> = {};

const sources = readConsoleSources(join(__dirname, "..", "..", ".."));
const census = takeCensus(sources);

/** The modules the census found resolving a scope. */
function resolverModules(): string[] {
	return [...census.modules].filter(([, facts]) => facts.resolves.length > 0).map(([path]) => path).sort();
}

/** Every module the ledger names, by class. */
const ledger = new Map<string, string>([
	...ASKS_ITSELF.map((p): [string, string] => [p, "ASKS_ITSELF"]),
	...Object.keys(ASKED_BY).map((p): [string, string] => [p, "ASKED_BY"]),
	...Object.keys(NOT_ENTRY).map((p): [string, string] => [p, "NOT_ENTRY"]),
	...Object.keys(PENDING).map((p): [string, string] => [p, "PENDING"]),
]);

describe("the org-entry resolvers", () => {
	it("reads the console (the census is not empty)", () => {
		// A boundary that read nothing would pass every test below.
		expect(sources.length).toBeGreaterThan(500);
		expect(census.modules.get(GATE_MODULE)?.asks).toContain("signInPolicyDecision");
	});

	it("are each classified in the ledger", () => {
		// A module listed here resolves an organization scope without being in the ledger: ask the
		// sign-in policy gate (lib/auth/step-up.ts) there, or classify it above.
		expect(resolverModules().filter((path) => !ledger.has(path))).toEqual([]);
	});

	it("names only modules that still resolve a scope, each in one class", () => {
		const resolving = new Set(resolverModules());
		expect([...ledger.keys()].filter((path) => !resolving.has(path))).toEqual([]);
		const named = [
			...ASKS_ITSELF,
			...Object.keys(ASKED_BY),
			...Object.keys(NOT_ENTRY),
			...Object.keys(PENDING),
		];
		expect(named.length).toBe(ledger.size);
	});

	it.each(ASKS_ITSELF)("%s asks the gate", (path) => {
		expect(census.modules.get(path)?.asks ?? []).not.toEqual([]);
	});

	it.each(Object.entries(ASKED_BY))("%s is asked for by its neighbour", (path, { by }) => {
		// The two share an import edge, and the neighbour asks the gate.
		expect(census.neighbours(path, by)).toBe(true);
		expect(census.modules.get(by)?.asks ?? []).not.toEqual([]);
	});

	it.each(Object.entries(NOT_ENTRY))("%s asks nothing, by design: %s", (path) => {
		// A module recorded as no entry that starts asking belongs in ASKS_ITSELF.
		expect(census.modules.get(path)?.asks ?? []).toEqual([]);
	});

	it("has no pending gaps left, and a pending entry would not yet ask", () => {
		// EDN-S4d closed the last two. A resolver that cannot ask yet is recorded with its open issue,
		// and the first expectation is relaxed in the same diff, so the gap is reviewed rather than
		// slipped in. Once an entry asks, it moves to ASKS_ITSELF.
		expect(Object.keys(PENDING)).toEqual([]);
		for (const [path, { issue }] of Object.entries(PENDING)) {
			expect(issue).toBeGreaterThan(8728);
			expect(census.modules.get(path)?.asks ?? []).toEqual([]);
		}
	});
});

// The instrument, on fixtures: what counts as a reference, and what does not. Each fixture is one
// mutation of the shape a real module could take.
describe("the census", () => {
	const scope: CensusSource = { path: "lib/auth/scope.ts", text: "export async function getActiveScope() {}" };
	const gate: CensusSource = {
		path: "lib/auth/step-up.ts",
		text: "export async function signInPolicyDecision() {}\nexport async function requestSignInPolicyDecision() {}",
	};
	const guard: CensusSource = { path: "lib/authz/guard.ts", text: "export async function resolveTurnActor() {}" };

	/** The census of one fixture module beside the resolver and gate modules. */
	function factsOf(text: string, path = "app/api/x/route.ts") {
		const facts = takeCensus([scope, gate, guard, { path, text }]).modules.get(path);
		if (!facts) throw new Error("fixture not read");
		return facts;
	}

	it("counts a call, an alias, a namespace member and a function handed on", () => {
		expect(factsOf('import { getActiveScope } from "@/lib/auth/scope";\nawait getActiveScope(u);').resolves).toEqual([
			"lib/auth/scope.ts#getActiveScope",
		]);
		expect(factsOf('import { getActiveScope as s } from "@/lib/auth/scope";\nawait s(u);').resolves).toHaveLength(1);
		expect(factsOf('import * as sc from "@/lib/auth/scope";\nawait sc.getActiveScope(u);').resolves).toHaveLength(1);
		expect(factsOf('import { getActiveScope } from "@/lib/auth/scope";\nconst d = { r: getActiveScope };').resolves).toHaveLength(1);
		expect(factsOf('import { resolveTurnActor } from "../../../lib/authz/guard";\nresolveTurnActor(u, o);').resolves).toEqual([
			"lib/authz/guard.ts#resolveTurnActor",
		]);
	});

	it("counts a re-export and a dynamic import", () => {
		expect(factsOf('export { getActiveScope } from "@/lib/auth/scope";').resolves).toHaveLength(1);
		expect(factsOf('export * from "@/lib/auth/scope";').resolves).toHaveLength(1);
		expect(factsOf('const m = await import("@/lib/auth/scope");').resolves).toHaveLength(1);
	});

	it("does not count a type position, a type-only import, a comment or a string", () => {
		expect(factsOf('import { getActiveScope } from "@/lib/auth/scope";\ntype F = typeof getActiveScope;').resolves).toEqual([]);
		expect(factsOf('import type { getActiveScope } from "@/lib/auth/scope";').resolves).toEqual([]);
		expect(factsOf("// getActiveScope(u)\nconst s = 'getActiveScope';").resolves).toEqual([]);
		expect(factsOf("function getActiveScope() {}\ngetActiveScope();").resolves).toEqual([]);
	});

	it("reads asking the gate the same way, and the gate module's own entry points", () => {
		expect(
			factsOf('import { requestSignInPolicyDecision as ask } from "@/lib/auth/step-up";\nawait ask(u, o);').asks,
		).toEqual(["requestSignInPolicyDecision"]);
		expect(factsOf('import { stepUpHref } from "@/lib/auth/step-up";\nstepUpHref();').asks).toEqual([]);
		expect(takeCensus([scope, gate]).modules.get("lib/auth/step-up.ts")?.asks).toEqual([]);
		const selfAsking: CensusSource = { ...gate, text: `${gate.text}\nexport async function x() { return signInPolicyDecision(); }` };
		expect(takeCensus([scope, selfAsking]).modules.get("lib/auth/step-up.ts")?.asks).toEqual(["signInPolicyDecision"]);
	});

	it("records import edges in both directions", () => {
		const c = takeCensus([scope, { path: "lib/a.ts", text: 'import { getActiveScope } from "./auth/scope";' }]);
		expect(c.neighbours("lib/a.ts", "lib/auth/scope.ts")).toBe(true);
		expect(c.neighbours("lib/auth/scope.ts", "lib/a.ts")).toBe(true);
		expect(c.neighbours("lib/a.ts", "lib/authz/guard.ts")).toBe(false);
	});
});
