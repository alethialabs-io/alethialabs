// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// GET /api/cli/alerts/deliveries — the read-only CLI parity of the Alerts page's delivery history.
// What is held here is the BOUNDARY: the guard's refusal is the answer; the org read is the
// authorized actor's, never one the request names; the filters reach the read; a value outside a
// filter's closed set is refused, not dropped; a destination is named only from the actor's org.

import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ names: [] as { id: string; name: string }[] }));
vi.mock("@/lib/authz/guard", () => ({ authorizeCli: vi.fn() }));
vi.mock("@/lib/queries/alerts-lists", () => ({ queryAlertDeliveriesPage: vi.fn() }));
vi.mock("@/lib/db", () => ({
	getServiceDb: () => ({
		select: () => ({ from: () => ({ where: async () => db.names }) }),
	}),
}));

import { GET } from "@/app/api/cli/alerts/deliveries/route";
import { authorizeCli } from "@/lib/authz/guard";
import { queryAlertDeliveriesPage } from "@/lib/queries/alerts-lists";

const ORG = "11111111-1111-4111-8111-111111111111";
const CHANNEL = "22222222-2222-4222-8222-222222222222";

/** A delivery as the console read returns it. */
const delivery = {
	id: "d1",
	event_key: "system.deploy.failed",
	status: "dead" as const,
	title: "Deploy failed",
	attempts: 5,
	last_error: "410 Gone",
	created_at: "2026-12-26T09:00:00.000Z",
	sent_at: null,
	channel_id: CHANNEL,
};

/** A request to `path`. */
function req(path: string): Request {
	return new Request(`http://console.test${path}`, { headers: { authorization: "Bearer t" } });
}

beforeEach(() => {
	vi.clearAllMocks();
	db.names = [];
	vi.mocked(authorizeCli).mockResolvedValue({
		actor: { credential: "session", userId: "u1", orgId: ORG },
		credential: "session",
		orgScope: [ORG],
	} as never);
});

describe("GET /api/cli/alerts/deliveries", () => {
	it("answers the guard's refusal as it is, and reads nothing", async () => {
		vi.mocked(authorizeCli).mockResolvedValueOnce({ error: new Response("forbidden", { status: 403 }) } as never);
		const res = await GET(req("/api/cli/alerts/deliveries"));
		expect(res.status).toBe(403);
		expect(authorizeCli).toHaveBeenCalledWith(expect.anything(), "view_alerts", { type: "alert" });
		expect(queryAlertDeliveriesPage).not.toHaveBeenCalled();
	});

	it("reads the actor's org with the filters, and names each destination", async () => {
		db.names = [{ id: CHANNEL, name: "On-call" }];
		vi.mocked(queryAlertDeliveriesPage).mockResolvedValue({ rows: [delivery], nextCursor: "next", facets: null, universeEmpty: null });
		const res = await GET(req(`/api/cli/alerts/deliveries?status=failed,dead&channel=${CHANNEL}&limit=5`));
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({
			deliveries: [
				{
					id: "d1",
					event: "system.deploy.failed",
					title: "Deploy failed",
					status: "dead",
					attempts: 5,
					last_error: "410 Gone",
					created_at: "2026-12-26T09:00:00.000Z",
					sent_at: null,
					channel_id: CHANNEL,
					channel: "On-call",
				},
			],
			next_cursor: "next",
		});
		expect(queryAlertDeliveriesPage).toHaveBeenCalledWith(
			ORG,
			{ status: ["failed", "dead"], channel: CHANNEL },
			{ cursor: undefined, limit: 5 },
		);
	});

	it("a destination since deleted, or not the org's, is named by nobody", async () => {
		vi.mocked(queryAlertDeliveriesPage).mockResolvedValue({
			rows: [delivery, { ...delivery, id: "d2", channel_id: null }],
			nextCursor: null,
			facets: null,
			universeEmpty: null,
		});
		const body = await (await GET(req("/api/cli/alerts/deliveries"))).json();
		expect(body.deliveries.map((d: { channel: string | null }) => d.channel)).toEqual([null, null]);
		expect(vi.mocked(queryAlertDeliveriesPage).mock.lastCall?.[1]).toEqual({ status: undefined, channel: undefined });
	});

	it("refuses a status outside the set, a channel that is not an id and a limit above 100", async () => {
		for (const q of ["?status=daed", "?channel=on-call", "?limit=500", "?cursor=garbage"]) {
			const res = await GET(req(`/api/cli/alerts/deliveries${q}`));
			expect({ q, status: res.status }).toEqual({ q, status: 400 });
		}
		expect(queryAlertDeliveriesPage).not.toHaveBeenCalled();
	});
});
