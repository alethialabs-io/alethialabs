// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// WHOSE MARK THE BELL MOVES. The bell's read mark is one row per (org, person) in `activity_last_seen`,
// and its store (lib/events/last-seen.ts) runs on the service pool: the scope it is handed is the only
// thing between one person's mark and another's. So the claim pinned here is about that scope, at all
// three doors — the reader, the read procedure and the Mark all read action:
//   · the scope that reaches the store is exactly the request's actor's org and person, never a value
//     from the input — the action takes no input beyond an empty object, and refuses any other key, so
//     a caller cannot name another person or another org;
//   · a credential that is not a person's own browser session (a CLI session, an agent, a service
//     token) is refused before the store is reached, so an automation cannot move a person's mark;
//   · each door asks the actor of the ADDRESSED org (`authorizeQuiet`), which the tenancy suite
//     (tests/integration/rpc-tenancy/fixtures/notifications.ts) proves resolves to the addressed org.

import { createRouterClient, ORPCError } from "@orpc/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Actor, CredentialKind } from "@/lib/authz/types";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/authz/guard", () => ({ authorizeQuiet: vi.fn() }));
vi.mock("@/lib/events/last-seen", () => ({ readLastSeen: vi.fn(), markSeen: vi.fn() }));
vi.mock("@/lib/i18n/request-sentences", () => ({
	requestLocale: vi.fn(async () => "en"),
	localizeForRequest: vi.fn(async (_locale: unknown, text: string) => text),
}));

import { markAllNotificationsRead } from "@/app/server/actions/notifications";
import { authorizeQuiet } from "@/lib/authz/guard";
import { markSeen, readLastSeen } from "@/lib/events/last-seen";
import { markBellRead, readBellMark } from "@/lib/notifications/read-mark";
import { notificationsRouter } from "@/lib/rpc/procedures/notifications";

const ME: Actor = { credential: "session", userId: "user-me", orgId: "org-mine" };
const SEEN = new Date("2026-12-31T11:00:00.000Z");
const NOT_A_PERSON: CredentialKind[] = ["cli_session", "agent_oauth", "agent_in_app", "service_token"];

beforeEach(() => {
	vi.mocked(authorizeQuiet).mockReset();
	vi.mocked(authorizeQuiet).mockResolvedValue(ME);
	vi.mocked(readLastSeen).mockReset();
	vi.mocked(readLastSeen).mockResolvedValue({ lastSeenActivityId: null, seenAt: SEEN });
	vi.mocked(markSeen).mockReset();
	vi.mocked(markSeen).mockResolvedValue({ lastSeenActivityId: null, seenAt: SEEN });
});

describe("the bell read mark — the scope is the actor's, and only a person's", () => {
	it("reads the actor's own mark in the actor's org, on the notifications surface", async () => {
		expect(await readBellMark(ME)).toEqual({ seenAt: SEEN.toISOString() });
		expect(readLastSeen).toHaveBeenCalledWith({ userId: "user-me", orgId: "org-mine" }, "notifications");
	});

	it("a person with no mark yet reads null (first visit)", async () => {
		vi.mocked(readLastSeen).mockResolvedValue(null);
		expect(await readBellMark(ME)).toEqual({ seenAt: null });
	});

	it("moves the actor's own mark, keeping no activity id (the bell keeps a time)", async () => {
		expect(await markBellRead(ME)).toEqual({ seenAt: SEEN.toISOString() });
		expect(markSeen).toHaveBeenCalledWith(
			{ userId: "user-me", orgId: "org-mine" },
			{ surface: "notifications", lastSeenActivityId: null },
		);
	});

	it.each(NOT_A_PERSON)("refuses a %s credential before the store is reached", async (credential) => {
		const actor: Actor = { ...ME, credential };
		await expect(readBellMark(actor)).rejects.toMatchObject({ name: "ForbiddenError" });
		await expect(markBellRead(actor)).rejects.toMatchObject({ name: "ForbiddenError" });
		expect(readLastSeen).not.toHaveBeenCalled();
		expect(markSeen).not.toHaveBeenCalled();
	});
});

describe("notifications.mark — the read procedure", () => {
	const client = () => createRouterClient(notificationsRouter, { context: { actor: ME } });

	it("answers the addressed org's actor's mark", async () => {
		expect(await client().mark()).toEqual({ seenAt: SEEN.toISOString() });
		expect(authorizeQuiet).toHaveBeenCalledWith("view", { type: "org" });
		expect(readLastSeen).toHaveBeenCalledWith({ userId: "user-me", orgId: "org-mine" }, "notifications");
	});

	it("a token caller is FORBIDDEN on the wire", async () => {
		vi.mocked(authorizeQuiet).mockResolvedValue({ ...ME, credential: "service_token" });
		const failure = await client().mark().catch((error: unknown) => error);
		expect(failure).toBeInstanceOf(ORPCError);
		expect(failure).toMatchObject({ code: "FORBIDDEN" });
		expect(readLastSeen).not.toHaveBeenCalled();
	});
});

describe("markAllNotificationsRead — the Mark all read action", () => {
	it("moves the actor's mark and answers the new moment", async () => {
		expect(await markAllNotificationsRead({})).toEqual({ ok: true, data: { seenAt: SEEN.toISOString() } });
		expect(markSeen).toHaveBeenCalledWith(
			{ userId: "user-me", orgId: "org-mine" },
			{ surface: "notifications", lastSeenActivityId: null },
		);
	});

	it("cannot be pointed at another person or another org: any key in the input is refused", async () => {
		for (const input of [{ userId: "user-other" }, { orgId: "org-other" }, { userId: "user-other", orgId: "org-other" }]) {
			// The action's input type is the empty object; the wire is not bound by it.
			const call: (raw: unknown) => ReturnType<typeof markAllNotificationsRead> = (raw) =>
				Reflect.apply(markAllNotificationsRead, undefined, [raw]);
			expect(await call(input)).toMatchObject({ ok: false, error: { kind: "validation" } });
		}
		expect(markSeen).not.toHaveBeenCalled();
	});

	it("a non-person credential is refused as forbidden, and the mark does not move", async () => {
		vi.mocked(authorizeQuiet).mockResolvedValue({ ...ME, credential: "agent_oauth" });
		expect(await markAllNotificationsRead({})).toMatchObject({ ok: false, error: { kind: "forbidden" } });
		expect(markSeen).not.toHaveBeenCalled();
	});
});
