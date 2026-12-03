// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// One-off backfill: applies the release-email default to accounts that existed before it. For every
// user with a VERIFIED email, it creates the SES contact (list ALETHIA_SES_CONTACT_LIST, topic
// `releases` OPT_IN) only when SES has none for that address, exactly as sign-in does
// (lib/release-emails/subscription.ts, ensureReleaseContact). An existing contact is never changed,
// so nobody who opted out or unsubscribed is subscribed again.
//
// THE SES ACCOUNT COMES FIRST. Its production access took months, and every address added here is
// mailed at the next release, where a bounce counts against it. So:
//   · DRY RUN BY DEFAULT. Without --apply it makes no SES call at all and prints what it would do.
//   · SKIPS anything that cannot or should not get mail (lib/release-emails/eligibility.ts: temporary
//     inboxes, reserved and documentation domains, `+e2e`-style test aliases) and every member of a
//     staff-flagged test organization.
//   · SLOW: at most 2 accounts per second, each a GetContact and at most one CreateContact.
//   · STOPS at the first SES error; nothing retries. A re-run resumes safely (existing contacts are
//     skipped by SES's own answer).
//   · COUNTS ONLY: it never prints an address or an id.
//
// Run on the box, in /opt/alethia, with the `migrate` image (it carries the full console toolchain,
// as deploy/selfhost/rotate-secret.sh uses it) and the box's .env (database URL, ALETHIA_SES_*):
//
//   printf 'services:\n  migrate:\n    env_file: [.env]\n' > /tmp/release-backfill.yml
//   docker compose -f docker-compose.yml -f deploy/prod/docker-compose.prod.yml -f deploy/prod/docker-compose.tunnel.yml \
//     -f /tmp/release-backfill.yml run --rm --no-deps migrate node_modules/.bin/tsx scripts/release-contacts-backfill.ts
//   # read the counts; then the same command with --apply at the end writes
//
// Needs ALETHIA_DATABASE_URL, ALETHIA_SES_REGION, ALETHIA_SES_ACCESS_KEY_ID,
// ALETHIA_SES_SECRET_ACCESS_KEY and ALETHIA_SES_CONTACT_LIST (default `alethia`). Batch size via
// RELEASE_BACKFILL_BATCH, default 200.

import { fileURLToPath } from "node:url";
import postgres from "postgres";
import { releaseEmailSkipReason, type SkipReason } from "../lib/release-emails/eligibility";
import { createReleaseContacts, releaseEmailsSesClient } from "../lib/release-emails/ses";
import { ensureReleaseContact, type ReleaseContacts } from "../lib/release-emails/subscription";

/** One account the backfill looks at. */
export interface BackfillAccount {
	id: string;
	email: string;
	/** Whether the user belongs to a staff-flagged test organization. */
	inTestOrg: boolean;
}

/** The one query the backfill needs, so a test can stand in for Postgres. */
export interface AccountsDb {
	/** Up to `limit` users with a verified email, ordered by id, with id after `cursor`. */
	verifiedAccounts(cursor: string, limit: number): Promise<BackfillAccount[]>;
}

/** The tally of one pass. */
export interface ReleaseBackfillCounts {
	scanned: number;
	/** Accounts that would be (dry run) or were checked against SES. */
	eligible: number;
	created: number;
	existing: number;
	skipped: Record<SkipReason | "test-org", number>;
}

/** The throttle's clock; a test passes a fake one. */
export interface BackfillClock {
	now(): number;
	sleep(ms: number): Promise<void>;
}

/** At most 2 accounts per second. */
export const BACKFILL_INTERVAL_MS = 500;

const ZERO_UUID = "00000000-0000-0000-0000-000000000000";

const realClock: BackfillClock = {
	now: () => Date.now(),
	sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

/** A fresh tally. */
function emptyCounts(): ReleaseBackfillCounts {
	return {
		scanned: 0,
		eligible: 0,
		created: 0,
		existing: 0,
		skipped: { malformed: 0, disposable: 0, "reserved-domain": 0, "test-alias": 0, "test-org": 0 },
	};
}

/**
 * Walks every verified account. `contacts` null is a dry run: nothing is sent to SES and `eligible`
 * counts the accounts that would be checked. With contacts, each eligible account is ensured, at most
 * one every {@link BACKFILL_INTERVAL_MS}; the first SES error ends the run by throwing.
 */
export async function backfillReleaseContacts(
	db: AccountsDb,
	contacts: ReleaseContacts | null,
	options: { batch: number; clock?: BackfillClock },
): Promise<ReleaseBackfillCounts> {
	const clock = options.clock ?? realClock;
	const counts = emptyCounts();
	let cursor = ZERO_UUID;
	let last = Number.NEGATIVE_INFINITY;
	for (;;) {
		const rows = await db.verifiedAccounts(cursor, options.batch);
		if (rows.length === 0) break;
		for (const row of rows) {
			cursor = row.id;
			counts.scanned++;
			if (row.inTestOrg) {
				counts.skipped["test-org"]++;
				continue;
			}
			const reason = releaseEmailSkipReason(row.email);
			if (reason) {
				counts.skipped[reason]++;
				continue;
			}
			counts.eligible++;
			if (!contacts) continue;
			const wait = last + BACKFILL_INTERVAL_MS - clock.now();
			if (wait > 0) await clock.sleep(wait);
			last = clock.now();
			const outcome = await ensureReleaseContact(contacts, row.email.trim().toLowerCase());
			if (outcome === "created") counts.created++;
			else counts.existing++;
		}
		if (rows.length < options.batch) break;
	}
	return counts;
}

/** The tally as one line. Counts only. */
export function formatCounts(c: ReleaseBackfillCounts, dryRun: boolean): string {
	const skipped = Object.entries(c.skipped)
		.map(([k, v]) => `${k} ${v}`)
		.join(", ");
	const action = dryRun ? `would check ${c.eligible}` : `checked ${c.eligible}: created ${c.created}, already there ${c.existing}`;
	return `scanned ${c.scanned}, ${action}; skipped: ${skipped}`;
}

/** Minimal typed handle for the postgres-js client. */
type Sql = ReturnType<typeof postgres>;

/** {@link AccountsDb} over a postgres-js client. */
export function postgresAccountsDb(sql: Sql): AccountsDb {
	return {
		async verifiedAccounts(cursor, limit) {
			const rows = await sql<{ id: string; email: string; in_test_org: boolean }[]>`
				select u.id, u.email,
				       exists (
				         select 1 from member m
				           join test_organization t on t.organization_id = m.organization_id
				          where m.user_id = u.id
				       ) as in_test_org
				  from "user" u
				 where u.id > ${cursor} and u.email_verified = true
				 order by u.id limit ${limit}`;
			return rows.map((r) => ({ id: r.id, email: r.email, inTestOrg: r.in_test_org }));
		},
	};
}

/** Runs the backfill against the database and, with --apply, SES. Prints counts only. */
async function main(): Promise<void> {
	const url = process.env.ALETHIA_DATABASE_URL;
	if (!url) {
		console.error("✗ ALETHIA_DATABASE_URL is not set.");
		process.exit(1);
	}
	const apply = process.argv.includes("--apply");
	const batch = Number(process.env.RELEASE_BACKFILL_BATCH || "200") || 200;
	let contacts: ReleaseContacts | null = null;
	if (apply) {
		const region = process.env.ALETHIA_SES_REGION?.trim();
		const accessKeyId = process.env.ALETHIA_SES_ACCESS_KEY_ID?.trim();
		const secretAccessKey = process.env.ALETHIA_SES_SECRET_ACCESS_KEY?.trim();
		const contactList = process.env.ALETHIA_SES_CONTACT_LIST?.trim() || "alethia";
		if (!region || !accessKeyId || !secretAccessKey) {
			console.error("✗ --apply needs ALETHIA_SES_REGION, ALETHIA_SES_ACCESS_KEY_ID and ALETHIA_SES_SECRET_ACCESS_KEY.");
			process.exit(1);
		}
		contacts = createReleaseContacts(releaseEmailsSesClient({ contactList, region, accessKeyId, secretAccessKey }), contactList);
	}
	console.log(`→ release-email contact backfill${apply ? "" : " (dry run: no SES call, nothing written)"}, batch ${batch}…`);
	const sql = postgres(url, { max: 1, onnotice: () => {} });
	try {
		const counts = await backfillReleaseContacts(postgresAccountsDb(sql), contacts, { batch });
		console.log(`  ${formatCounts(counts, !apply)}`);
		await sql.end();
		console.log(apply ? "✓ backfill complete" : "✓ dry run complete; run again with --apply to write");
		process.exit(0);
	} catch (err) {
		// The SES or database error's name only: its message can carry an address.
		console.error(`\n✗ stopped: ${err instanceof Error ? err.name : "unknown error"}`);
		await sql.end({ timeout: 1 }).catch(() => {});
		process.exit(1);
	}
}

// Only run when invoked directly, not when a test imports the functions above.
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
	void main();
}
