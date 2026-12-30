// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// `finishOnboarding` (WIZ-W6, #6929): the one server call behind the onboarding form.
//
// What is pinned here:
//   - the server decides where setup stands FIRST: a finished setup, or a live plan with only the
//     completion write missing, writes nothing new;
//   - every refusal is a VALUE through the mutation contract, under the field it is about;
//   - nothing is written before the check that writes nothing (the terms box);
//   - onboarding starts no trial and declares no payer: every org starts on Hobby, and the plan and
//     the payer facts are asked at purchase time (first-run design 2026-12-29);
//   - completion is the LAST write.
// And `suggestOrgSlug`, the free address offered beside a taken one.

import { beforeEach, describe, expect, it, vi } from "vitest";

const calls: string[] = [];

vi.mock("@/lib/auth/owner", () => ({ getOwner: vi.fn() }));
vi.mock("@/lib/auth/onboarding", () => ({
	getPrimaryOrg: vi.fn(),
	completeOnboarding: vi.fn(),
	resolveOnboarding: vi.fn(),
}));
vi.mock("@/lib/authz/guard", () => ({ currentActor: vi.fn() }));
vi.mock("@/lib/db", () => ({ getServiceDb: vi.fn() }));
vi.mock("@/app/server/actions/legal", () => ({ acceptLegalDocuments: vi.fn() }));
vi.mock("@/app/server/actions/workspace", () => ({ setActiveOrganization: vi.fn() }));
vi.mock("@/lib/billing/eligibility", () => ({ hasAcceptedCurrentDocuments: vi.fn() }));
const { cookieSet } = vi.hoisted(() => ({ cookieSet: vi.fn() }));
vi.mock("next/headers", () => ({ cookies: async () => ({ set: cookieSet }) }));

import { acceptLegalDocuments } from "@/app/server/actions/legal";
import {
	finishOnboarding,
	type FinishOnboardingInput,
	suggestOrgSlug,
} from "@/app/server/actions/onboarding";
import { setActiveOrganization } from "@/app/server/actions/workspace";
import { ACCEPTED_DOCUMENTS } from "@/components/legal/terms-acceptance-copy";
import { completeOnboarding, getPrimaryOrg, resolveOnboarding } from "@/lib/auth/onboarding";
import { getOwner } from "@/lib/auth/owner";
import { hasAcceptedCurrentDocuments } from "@/lib/billing/eligibility";
import { getServiceDb } from "@/lib/db";

const ORG = { id: "org-1", name: "Acme's Org", slug: "acme", logo: null, role: "owner" };

/** The documents the box shows today, at their current versions. */
const SHOWN = ACCEPTED_DOCUMENTS.map((d) => ({ id: d.id, version: d.version }));

/** A drizzle-ish chain: every read answers `rows`, and writes record themselves. */
function mockDb(rows: unknown[] = []) {
	const db: Record<string, unknown> = {};
	Object.assign(db, {
		select: () => db,
		from: () => db,
		where: () => db,
		limit: () => db,
		update: () => {
			calls.push("rename");
			return db;
		},
		set: () => db,
		then: (resolve: (v: unknown) => void) => resolve(rows),
	});
	vi.mocked(getServiceDb).mockReturnValue(db as never);
}

/** A submission with the terms box ticked. */
function hobby(overrides: Partial<FinishOnboardingInput> = {}): FinishOnboardingInput {
	return {
		name: "Acme Cloud",
		slug: "acme-cloud",
		acceptedDocuments: SHOWN,
		clientTimestamp: "2026-11-22T10:00:00.000Z",
		...overrides,
	};
}

beforeEach(() => {
	vi.clearAllMocks();
	calls.length = 0;
	vi.mocked(getOwner).mockResolvedValue("user-1");
	vi.mocked(getPrimaryOrg).mockResolvedValue(ORG);
	vi.mocked(resolveOnboarding).mockResolvedValue({ kind: "not-started", org: ORG });
	vi.mocked(hasAcceptedCurrentDocuments).mockResolvedValue(false);
	vi.mocked(acceptLegalDocuments).mockImplementation(async () => {
		calls.push("accept");
		return { accepted: 1 };
	});
	vi.mocked(setActiveOrganization).mockImplementation(async () => {
		calls.push("scope");
		return { ok: true };
	});
	vi.mocked(completeOnboarding).mockImplementation(async () => {
		calls.push("complete");
	});
	mockDb();
});

describe("finishOnboarding — the server decides first", () => {
	it("writes nothing for a setup that is already complete", async () => {
		vi.mocked(resolveOnboarding).mockResolvedValue({ kind: "complete" });

		expect(await finishOnboarding(hobby())).toEqual({ ok: true, data: { slug: "acme" } });
		expect(calls).toEqual([]);
	});

	it("finishes a setup whose plan is already live, writing only completion", async () => {
		vi.mocked(resolveOnboarding).mockResolvedValue({ kind: "settled", org: ORG });

		expect(await finishOnboarding(hobby())).toEqual({ ok: true, data: { slug: "acme" } });
		expect(calls).toEqual(["complete"]);
	});

	it("refuses while a payment is unconfirmed, writing nothing", async () => {
		vi.mocked(resolveOnboarding).mockResolvedValue({ kind: "in-flight", org: ORG });

		const result = await finishOnboarding(hobby());
		expect(result).toMatchObject({ ok: false, error: { kind: "conflict" } });
		expect(calls).toEqual([]);
	});

	it("never reads an unreadable state as not started", async () => {
		vi.mocked(resolveOnboarding).mockResolvedValue({ kind: "unknown" });

		expect(await finishOnboarding(hobby())).toMatchObject({ ok: false, error: { kind: "unexpected" } });
		expect(calls).toEqual([]);
	});

	it("is unauthenticated with no session", async () => {
		vi.mocked(getOwner).mockResolvedValue(null);

		expect(await finishOnboarding(hobby())).toEqual({ ok: false, error: { kind: "unauthenticated" } });
	});
});

describe("finishOnboarding — a page from before the plan question moved", () => {
	it("still finishes on Hobby, and leaves the note that opens Start Pro next", async () => {
		expect(await finishOnboarding(hobby({ plan: "pro" }))).toEqual({ ok: true, data: { slug: "acme-cloud" } });
		expect(cookieSet).toHaveBeenCalledWith("alethia_start_pro", "acme-cloud", expect.objectContaining({ httpOnly: true }));
	});

	it("leaves no note for a current page", async () => {
		await finishOnboarding(hobby());
		expect(cookieSet).not.toHaveBeenCalled();
	});
});

describe("finishOnboarding — every org starts on Hobby", () => {
	it("names the org, records the acceptance, scopes the session, then completes", async () => {
		expect(await finishOnboarding(hobby())).toEqual({ ok: true, data: { slug: "acme-cloud" } });
		expect(calls).toEqual(["rename", "accept", "scope", "complete"]);
		expect(acceptLegalDocuments).toHaveBeenCalledWith({
			documentIds: ACCEPTED_DOCUMENTS.map((d) => d.id),
			locale: "en",
			clientTimestamp: "2026-11-22T10:00:00.000Z",
		});
		expect(setActiveOrganization).toHaveBeenCalledWith("org-1");
	});

	it("records no acceptance when the current terms are already accepted", async () => {
		vi.mocked(hasAcceptedCurrentDocuments).mockResolvedValue(true);

		await finishOnboarding(hobby({ acceptedDocuments: [] }));
		expect(calls).toEqual(["rename", "scope", "complete"]);
	});
});

describe("finishOnboarding — the terms box", () => {
	it("refuses an unticked box under its field, before anything is written", async () => {
		const result = await finishOnboarding(hobby({ acceptedDocuments: [] }));

		expect(result).toMatchObject({
			ok: false,
			error: { kind: "validation", fields: { acceptTerms: [expect.stringMatching(/Tick the box/)] } },
		});
		expect(calls).toEqual([]);
	});

	it("refuses an acceptance of a version the page did not show", async () => {
		const stale = SHOWN.map((d) => ({ ...d, version: "1999-01-01" }));
		const result = await finishOnboarding(hobby({ acceptedDocuments: stale }));

		expect(result).toMatchObject({
			ok: false,
			error: { kind: "validation", fields: { acceptTerms: [expect.stringMatching(/changed/)] } },
		});
		expect(calls).toEqual([]);
	});
});

describe("finishOnboarding — the org's name and slug (A-23)", () => {
	it("puts a taken slug under the slug field", async () => {
		mockDb([{ id: "someone-else" }]);

		const result = await finishOnboarding(hobby());
		expect(result).toMatchObject({
			ok: false,
			error: { kind: "validation", fields: { slug: [expect.stringMatching(/taken/)] } },
		});
		expect(calls).toEqual([]);
	});

	it("puts a short name under the name field", async () => {
		const result = await finishOnboarding(hobby({ name: "A" }));
		expect(result).toMatchObject({
			ok: false,
			error: { kind: "validation", fields: { name: [expect.stringMatching(/name/)] } },
		});
	});
});

describe("finishOnboarding — no plan, no payer", () => {
	it("ignores a plan or payer a stale client still sends", async () => {
		const stale = { ...hobby(), plan: "pro", payer: { capacity: "organization", billingCountry: "de" } };
		expect(await finishOnboarding(stale)).toEqual({ ok: true, data: { slug: "acme-cloud" } });
		expect(calls).toEqual(["rename", "accept", "scope", "complete"]);
	});
});

describe("suggestOrgSlug — a free address beside a taken one", () => {
	it("offers the first free suffix when another org holds the address", async () => {
		mockDb([{ slug: "acme" }, { slug: "acme-cloud" }]);
		expect(await suggestOrgSlug({ slug: "acme" })).toEqual({ taken: true, suggestion: "acme-hq" });
	});

	it("says nothing is taken when no other org holds it", async () => {
		mockDb([]);
		expect(await suggestOrgSlug({ slug: "acme" })).toEqual({ taken: false, suggestion: null });
	});

	it("offers nothing for an address of the wrong shape", async () => {
		expect(await suggestOrgSlug({ slug: "Not A Slug!" })).toEqual({ taken: false, suggestion: null });
	});

	it("offers nothing to a non-owner, and refuses with no session", async () => {
		vi.mocked(getPrimaryOrg).mockResolvedValue({ ...ORG, role: "member" });
		expect(await suggestOrgSlug({ slug: "acme" })).toEqual({ taken: false, suggestion: null });
		vi.mocked(getOwner).mockResolvedValue(null);
		await expect(suggestOrgSlug({ slug: "acme" })).rejects.toThrow();
	});
});
