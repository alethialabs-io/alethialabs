// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The release-email contact backfill (scripts/release-contacts-backfill.ts), with the database and SES
// faked. What must hold: a dry run makes no SES call; it skips test-organization members and every
// address the default skips; it only ever creates a missing contact, never touching an existing one;
// it goes at most 2 accounts a second; it stops at the first SES error; and its output is counts,
// never an address.

import { describe, expect, it, vi } from "vitest";
import { RELEASES_TOPIC } from "@/lib/release-emails/subscription";
import {
	type AccountsDb,
	BACKFILL_INTERVAL_MS,
	type BackfillAccount,
	backfillReleaseContacts,
	formatCounts,
} from "../../scripts/release-contacts-backfill";
import { fakeContacts } from "../lib/release-emails/fake-contacts";

const ACCOUNTS: BackfillAccount[] = [
	{ id: "00000000-0000-0000-0000-000000000001", email: "ada@acme.io", inTestOrg: false },
	{ id: "00000000-0000-0000-0000-000000000002", email: "grace@acme.io", inTestOrg: false },
	{ id: "00000000-0000-0000-0000-000000000003", email: "staff@acme.io", inTestOrg: true },
	{ id: "00000000-0000-0000-0000-000000000004", email: "bot@mailinator.com", inTestOrg: false },
	{ id: "00000000-0000-0000-0000-000000000005", email: "e2e@e2e.test", inTestOrg: false },
	{ id: "00000000-0000-0000-0000-000000000006", email: "qa+e2e@acme.io", inTestOrg: false },
];

/** A database answering `accounts` in pages of `limit`, keyed by id. */
function db(accounts: BackfillAccount[]): AccountsDb {
	return {
		verifiedAccounts: vi.fn(async (cursor: string, limit: number) => accounts.filter((a) => a.id > cursor).slice(0, limit)),
	};
}

/** A fake clock whose sleep moves time on; records when each SES lookup happened. */
function fakeClock() {
	const clock = { t: 0, now: () => clock.t, sleep: async (ms: number) => void (clock.t += ms) };
	return clock;
}

describe("backfillReleaseContacts", () => {
	it("dry run: makes no SES call and counts what it would check and skip", async () => {
		const counts = await backfillReleaseContacts(db(ACCOUNTS), null, { batch: 2 });
		expect(counts).toEqual({
			scanned: 6,
			eligible: 2,
			created: 0,
			existing: 0,
			skipped: { malformed: 0, disposable: 1, "reserved-domain": 1, "test-alias": 1, "test-org": 1 },
		});
	});

	it("creates only missing contacts and never touches an existing one", async () => {
		const optedOut = { email: "grace@acme.io", unsubscribeAll: false, topics: [{ name: RELEASES_TOPIC, status: "OPT_OUT" as const }] };
		const ses = fakeContacts([optedOut]);
		const counts = await backfillReleaseContacts(db(ACCOUNTS), ses, { batch: 2, clock: fakeClock() });
		expect(counts.created).toBe(1);
		expect(counts.existing).toBe(1);
		expect(ses.store.get("ada@acme.io")?.topics).toEqual([{ name: RELEASES_TOPIC, status: "OPT_IN" }]);
		expect(ses.store.get("grace@acme.io")).toEqual(optedOut);
		expect([...ses.store.keys()].sort()).toEqual(["ada@acme.io", "grace@acme.io"]);
	});

	it("goes at most one account every 500 ms", async () => {
		const many = Array.from({ length: 5 }, (_, i) => ({
			id: `00000000-0000-0000-0000-00000000010${i}`,
			email: `person${i}@acme.io`,
			inTestOrg: false,
		}));
		const clock = fakeClock();
		const times: number[] = [];
		const ses = fakeContacts();
		vi.mocked(ses.getContact).mockImplementation(async () => {
			times.push(clock.t);
			return null;
		});
		await backfillReleaseContacts(db(many), ses, { batch: 10, clock });
		expect(times).toHaveLength(5);
		for (let i = 1; i < times.length; i++) expect((times[i] ?? 0) - (times[i - 1] ?? 0)).toBeGreaterThanOrEqual(BACKFILL_INTERVAL_MS);
	});

	it("stops at the first SES error", async () => {
		const ses = fakeContacts();
		vi.mocked(ses.getContact).mockRejectedValueOnce(new Error("ThrottlingException"));
		await expect(backfillReleaseContacts(db(ACCOUNTS), ses, { batch: 10, clock: fakeClock() })).rejects.toThrow();
		expect(ses.store.size).toBe(0);
	});
});

describe("formatCounts", () => {
	it("prints counts only, never an address", async () => {
		const counts = await backfillReleaseContacts(db(ACCOUNTS), null, { batch: 10 });
		const line = formatCounts(counts, true);
		expect(line).toContain("would check 2");
		expect(line).toContain("test-org 1");
		expect(line).not.toMatch(/@/);
	});
});
