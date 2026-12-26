// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/runners/snapshot-sig", () => ({ signSnapshot: () => "sig" }));

import { runWithActor } from "@/lib/authz/actor-context";
import type { Actor } from "@/lib/authz/types";
import { signedJob } from "@/lib/db/signed-job";
import { requestedViaNow, requestedViaOf } from "@/lib/jobs/requested-via";

const base = { userId: "u", orgId: "o" };

describe("requestedViaOf (Jobs S4)", () => {
	it("names the CLI for a CLI login and a service token", () => {
		expect(requestedViaOf({ credential: "cli_session" })).toBe("cli");
		expect(requestedViaOf({ credential: "service_token", credentialRef: "tok" })).toBe("cli");
	});

	it("names a connected agent by its OAuth client, and nothing without one", () => {
		expect(requestedViaOf({ credential: "agent_oauth", credentialRef: "claude-code-123" })).toBe("mcp:claude-code-123");
		expect(requestedViaOf({ credential: "agent_oauth" })).toBeNull();
		// A client id the column would refuse to read back is not written.
		expect(requestedViaOf({ credential: "agent_oauth", credentialRef: "bad\nid" })).toBeNull();
	});

	it("records nothing for the console and the in-app agent", () => {
		expect(requestedViaOf({ credential: "session" })).toBeNull();
		expect(requestedViaOf({ credential: "agent_in_app", credentialRef: "conv" })).toBeNull();
	});
});

describe("signedJob stamps the surface from the bound actor", () => {
	const values = { user_id: "u", job_type: "PLAN" as const, config_snapshot: {} };

	it("adds nothing outside a bound request", () => {
		expect(requestedViaNow()).toBeNull();
		expect(signedJob(values)).toEqual({ ...values, config_snapshot_sig: "sig" });
	});

	it("stamps the CLI for a request a CLI route bound", async () => {
		const actor: Actor = { ...base, credential: "cli_session" };
		const out = await runWithActor(actor, async () => signedJob(values));
		expect(out.requested_via).toBe("cli");
	});

	it("keeps a value the caller wrote, null included", async () => {
		const actor: Actor = { ...base, credential: "agent_oauth", credentialRef: "cursor" };
		const kept = await runWithActor(actor, async () => signedJob({ ...values, requested_via: "cli" }));
		expect(kept.requested_via).toBe("cli");
		const none = await runWithActor(actor, async () => signedJob({ ...values, requested_via: null }));
		expect(none.requested_via).toBeNull();
	});
});
