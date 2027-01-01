// SPDX-FileCopyrightText: 2027 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// A Design history entry's who / through what / under which approval (#10694, STD-07 E4): the surface a
// write surface says wins — so a CLI device login, which is bound as a plain session, is still "cli" —
// and without one the credential decides, conservatively.

import { describe, expect, it } from "vitest";
import type { Actor } from "@/lib/authz/types";
import { designActivityChanges, designChangeRecord, designSurfaceOf } from "@/lib/design-history/record";

/** An actor bound with `credential`. */
function actorWith(credential: Actor["credential"], extra: Partial<Actor> = {}): Actor {
	return { userId: "user-1", orgId: "org-1", credential, ...extra };
}

describe("designSurfaceOf", () => {
	it("a CLI device login (a plain session) is recorded as the CLI when the CLI route says so", () => {
		expect(designSurfaceOf(actorWith("session"), "cli")).toBe("cli");
	});

	it("the caller's word wins over the credential", () => {
		expect(designSurfaceOf(actorWith("agent_oauth"), "console")).toBe("console");
	});

	it("without a word, the credential decides", () => {
		expect(designSurfaceOf(actorWith("agent_oauth"), undefined)).toBe("mcp");
		expect(designSurfaceOf(actorWith("service_token"), undefined)).toBe("cli");
		expect(designSurfaceOf(actorWith("cli_session"), undefined)).toBe("cli");
	});

	it("a plain session with no word is the console; an unknown word is ignored", () => {
		expect(designSurfaceOf(actorWith("session"), undefined)).toBe("console");
		expect(designSurfaceOf(actorWith("session"), "telnet")).toBe("console");
	});
});

describe("designChangeRecord", () => {
	it("records the environment, the surface, the typed actor, the approval and the bounded diff", () => {
		const record = designChangeRecord(
			{ environmentId: "env-1", actor: actorWith("agent_oauth", { credentialRef: "client-1" }), surface: "mcp", approvalId: "appr-1" },
			[{ kind: "services", id: "s1", name: "api", op: "changed", fields: [{ field: "replicas", from: 2, to: 3 }] }],
		);
		expect(record).toEqual({
			environment_id: "env-1",
			surface: "mcp",
			actor: { kind: "agent", via: "mcp", credential_ref: "client-1" },
			approval_id: "appr-1",
			components: [{ kind: "services", id: "s1", name: "api", op: "changed", fields: [{ field: "replicas", from: 2, to: 3 }] }],
			truncated: 0,
		});
	});

	it("an approval nobody required is an explicit null", () => {
		expect(designChangeRecord({ environmentId: "env-1", actor: actorWith("session") }, []).approval_id).toBeNull();
	});
});

describe("designActivityChanges", () => {
	it("names each field under its component for the Activity event", () => {
		const record = designChangeRecord({ environmentId: "env-1", actor: actorWith("session") }, [
			{ kind: "services", id: "s1", name: "api", op: "changed", fields: [{ field: "replicas", from: 2, to: 3 }] },
			{ kind: "databases", id: "d1", name: "orders", op: "added", fields: [] },
			{ kind: "cluster", id: "c1", name: null, op: "removed", fields: [] },
		]);
		expect(designActivityChanges(record)).toEqual([
			{ field: "services.api.replicas", from: 2, to: 3 },
			{ field: "databases.orders", from: null, to: "added" },
			{ field: "cluster.cluster", from: "present", to: null },
		]);
	});
});
