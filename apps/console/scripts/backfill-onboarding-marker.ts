// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// One-off backfill for #8270: sets `user.onboarding_completed_at` for every EXISTING user who
// belongs to at least one organization and has no marker, so sign-in (which lands on /dashboard)
// takes them to their org instead of /onboarding. Only users created before `--created-before` are
// touched, so a signup after the deploy, who belongs in /onboarding, is never marked.
//
// The marker is set to the user's own `created_at`, as the original onboarding backfill in
// lib/db/programmables.sql did.
//
// SAFE TO RE-RUN: a user is written only while their marker is still NULL, so a second run changes 0.
// `--dry-run` writes nothing and prints how many users WOULD be marked. Prints counts only, never an
// id or an email.
//
// Run: pnpm -C apps/console exec tsx scripts/backfill-onboarding-marker.ts \
//        --created-before=2026-12-01T00:00:00Z [--dry-run]
//      (needs ALETHIA_DATABASE_URL; batch size via ONBOARDING_BACKFILL_BATCH, default 500).

import { fileURLToPath } from "node:url";
import postgres from "postgres";

/** A user the backfill may mark: no marker yet and at least one membership. */
export interface BackfillCandidate {
	id: string;
	createdAt: Date;
}

/** The two database operations the backfill needs, so a test can stand in for Postgres. */
export interface MarkerDb {
	/**
	 * Up to `limit` users ordered by id, with id after `cursor`, created before `cutoff`, with a NULL
	 * marker and at least one `member` row.
	 */
	candidates(cutoff: Date, cursor: string, limit: number): Promise<BackfillCandidate[]>;
	/** Sets the user's marker to `at` while it is still NULL. Whether a row was written. */
	mark(userId: string, at: Date): Promise<boolean>;
}

/** Tally of one backfill pass. */
export interface BackfillCounts {
	/** Candidates the query returned. */
	scanned: number;
	/** Users whose marker was set (in a dry run: would be set). */
	marked: number;
	/** Candidates whose marker was set by someone else between the read and the write. */
	raced: number;
	/** Candidates created at or after the cutoff, refused here even if the query returned them. */
	refused: number;
}

/** Options for {@link backfillOnboardingMarker}. */
export interface BackfillOptions {
	/** Only users created strictly before this instant are marked. */
	createdBefore: Date;
	/** Count what would change and write nothing. */
	dryRun: boolean;
	/** Candidates per query. */
	batch: number;
}

const ZERO_UUID = "00000000-0000-0000-0000-000000000000";

/** Sets the marker for every eligible existing user, batched by id (keyset, so a re-run resumes). */
export async function backfillOnboardingMarker(
	db: MarkerDb,
	options: BackfillOptions,
): Promise<BackfillCounts> {
	const counts: BackfillCounts = { scanned: 0, marked: 0, raced: 0, refused: 0 };
	const cutoff = options.createdBefore.getTime();
	let cursor = ZERO_UUID;
	for (;;) {
		const rows = await db.candidates(options.createdBefore, cursor, options.batch);
		if (rows.length === 0) break;
		for (const row of rows) {
			cursor = row.id;
			counts.scanned++;
			// The query already filters on the cutoff; this second check is what guarantees a signup
			// after the deploy is never marked, whatever the query returned.
			if (row.createdAt.getTime() >= cutoff) {
				counts.refused++;
				continue;
			}
			if (options.dryRun) {
				counts.marked++;
				continue;
			}
			if (await db.mark(row.id, row.createdAt)) counts.marked++;
			else counts.raced++;
		}
		if (rows.length < options.batch) break;
	}
	return counts;
}

/** The `--created-before=<ISO>` instant from argv, or null when missing or not a valid date. */
export function parseCreatedBefore(argv: readonly string[]): Date | null {
	const arg = argv.find((a) => a.startsWith("--created-before="));
	if (!arg) return null;
	const value = arg.slice("--created-before=".length);
	const at = new Date(value);
	return value !== "" && Number.isFinite(at.getTime()) ? at : null;
}

/** Minimal typed handle for the postgres-js client. */
type Sql = ReturnType<typeof postgres>;

/** {@link MarkerDb} over a postgres-js client. */
export function postgresMarkerDb(sql: Sql): MarkerDb {
	return {
		async candidates(cutoff, cursor, limit) {
			const rows = await sql<{ id: string; created_at: Date }[]>`
				select u.id, u.created_at from "user" u
				 where u.id > ${cursor}
				   and u.onboarding_completed_at is null
				   and u.created_at < ${cutoff}
				   and exists (select 1 from member m where m.user_id = u.id)
				 order by u.id limit ${limit}`;
			return rows.map((r) => ({ id: r.id, createdAt: r.created_at }));
		},
		async mark(userId, at) {
			const written = await sql`
				update "user" set onboarding_completed_at = ${at}
				 where id = ${userId} and onboarding_completed_at is null`;
			return written.count === 1;
		},
	};
}

/** Runs the backfill against ALETHIA_DATABASE_URL and prints the tally. */
async function main(): Promise<void> {
	const url = process.env.ALETHIA_DATABASE_URL;
	if (!url) {
		console.error("✗ ALETHIA_DATABASE_URL is not set (see .env.example).");
		process.exit(1);
	}
	const createdBefore = parseCreatedBefore(process.argv);
	if (!createdBefore) {
		console.error("✗ --created-before=<ISO timestamp> is required (e.g. 2026-12-01T00:00:00Z).");
		process.exit(1);
	}
	const dryRun = process.argv.includes("--dry-run");
	const batch = Number(process.env.ONBOARDING_BACKFILL_BATCH || "500") || 500;
	console.log(
		`→ onboarding marker backfill for members created before ${createdBefore.toISOString()}` +
			`${dryRun ? " (dry run, nothing is written)" : ""}, batch ${batch}…`,
	);
	const sql = postgres(url, { max: 1, onnotice: () => {} });
	try {
		const c = await backfillOnboardingMarker(postgresMarkerDb(sql), { createdBefore, dryRun, batch });
		console.log(
			`  user: scanned ${c.scanned}, ${dryRun ? "would mark" : "marked"} ${c.marked}, ` +
				`raced ${c.raced}, refused ${c.refused}`,
		);
		await sql.end();
		console.log(dryRun ? "✓ dry run complete" : "✓ onboarding markers backfilled");
		process.exit(0);
	} catch (err) {
		console.error("\n✗ backfill failed:\n");
		console.error(err instanceof Error ? err.message : "unknown error");
		await sql.end({ timeout: 1 }).catch(() => {});
		process.exit(1);
	}
}

// Only run the DB pass when invoked directly, not when a test imports the functions above.
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
	void main();
}
