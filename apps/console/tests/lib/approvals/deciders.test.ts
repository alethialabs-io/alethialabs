// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Who can decide a request (lib/approvals/deciders.ts): asked of the PDP per active member; the viewer
// first when they can decide; the requester the different-approver rule refuses shown apart; and no
// name of anyone else to a viewer who may not see members (Jobs final design §4, S5).

import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
	members: [] as { id: string; name: string | null }[],
	/** Who holds the verb. */
	holders: new Set<string>(),
	/** Whether the viewer may see member names. */
	mayName: true,
}));

vi.mock("@/lib/db", () => ({
	getServiceDb: () => {
		const chain: Record<string, unknown> = {};
		Object.assign(chain, {
			select: () => chain,
			from: () => chain,
			innerJoin: () => chain,
			where: () => chain,
			orderBy: () => chain,
			limit: () => Promise.resolve(state.members),
		});
		return chain;
	},
}));
vi.mock("@/lib/authz", () => ({
	getPdp: () => ({
		can: async () => ({ allowed: state.mayName }),
		bulkCheck: async (actor: { userId: string }, checks: unknown[]) => checks.map(() => ({ allowed: state.holders.has(actor.userId) })),
	}),
}));

import { decidersFor } from "@/lib/approvals/deciders";
import type { Actor } from "@/lib/authz/types";

const ORG = "org-1";
/** The viewer, as the sheet's actor. */
function viewer(userId: string): Actor {
	return { credential: "session", userId, orgId: ORG };
}
const QUESTION = { key: "ap-1", action: "deploy" as const, resource: { type: "project" as const, id: "p-1" }, exclude: null };

beforeEach(() => {
	state.members = [
		{ id: "u-dana", name: "Dana Petrova" },
		{ id: "u-ivo", name: "Ivo Marinov" },
		{ id: "u-zoe", name: "Zoe Adams" },
		{ id: "u-mei", name: "Mei Lin" },
		{ id: "u-ana", name: "Ana Brandt" },
	];
	state.holders = new Set(["u-dana", "u-ivo", "u-zoe", "u-mei"]);
	state.mayName = true;
});

describe("decidersFor", () => {
	it("leads with the viewer when they can decide, then the others alphabetically", async () => {
		const out = (await decidersFor(viewer("u-zoe"), [QUESTION])).get("ap-1");
		expect(out).toEqual({ names: ["Zoe Adams", "Dana Petrova", "Ivo Marinov"], more: 1, partial: false, viewerAt: 0, refused: null });
	});

	it("does not mark a viewer who cannot decide, and names nobody who lacks the access", async () => {
		const out = (await decidersFor(viewer("u-ana"), [QUESTION])).get("ap-1");
		expect(out?.viewerAt).toBeNull();
		expect(out?.names).toEqual(["Dana Petrova", "Ivo Marinov", "Mei Lin"]);
		expect(out?.names).not.toContain("Ana Brandt");
	});

	it("leaves out the requester the different-approver rule refuses, and shows them apart", async () => {
		const out = (await decidersFor(viewer("u-ana"), [{ ...QUESTION, exclude: "u-dana" }])).get("ap-1");
		expect(out?.names).not.toContain("Dana Petrova");
		expect(out?.refused).toEqual({ name: "Dana Petrova", you: false });
		expect(out?.more).toBe(0);
	});

	it("marks the refused requester as the viewer when it is theirs", async () => {
		const out = (await decidersFor(viewer("u-dana"), [{ ...QUESTION, exclude: "u-dana" }])).get("ap-1");
		expect(out?.viewerAt).toBeNull();
		expect(out?.refused).toEqual({ name: "Dana Petrova", you: true });
	});

	it("shows nobody as refused when the requester does not hold the access anyway", async () => {
		const out = (await decidersFor(viewer("u-dana"), [{ ...QUESTION, exclude: "u-ana" }])).get("ap-1");
		expect(out?.refused).toBeNull();
	});

	it("lists a viewer with no name on record, first, so the page can say You", async () => {
		state.members = [{ id: "u-anon", name: null }, ...state.members];
		state.holders.add("u-anon");
		const out = (await decidersFor(viewer("u-anon"), [QUESTION])).get("ap-1");
		expect(out?.names[0]).toBe("");
		expect(out?.viewerAt).toBe(0);
	});

	it("names nobody else to a viewer who may not see members: their own name, and a count", async () => {
		state.mayName = false;
		const canDecide = (await decidersFor(viewer("u-zoe"), [{ ...QUESTION, exclude: "u-dana" }])).get("ap-1");
		expect(canDecide).toEqual({ names: ["Zoe Adams"], more: 2, partial: false, viewerAt: 0, refused: null });
		const cannot = (await decidersFor(viewer("u-ana"), [QUESTION])).get("ap-1");
		expect(cannot).toEqual({ names: [], more: 4, partial: false, viewerAt: null, refused: null });
	});
});
