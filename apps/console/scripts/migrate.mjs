// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// DB migrate runner — replaces the drizzle-kit CLI (whose spinner swallows
// errors). Applies the generated schema migrations, then the idempotent
// programmables (functions/triggers/RLS) via .unsafe(), then sets the app role's
// login password, then seals any plaintext linked-account OAuth token (the app
// no longer reads one, #7278). Prints full errors and exits non-zero on failure.
// Before any of that it refuses a database whose schema is AHEAD of this image
// (a migration applied by a newer release): rollback is restore, never an older
// console on a newer schema.

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";

const here = dirname(fileURLToPath(import.meta.url));
const migrationsFolder = join(here, "../lib/db/migrations");
const programmablesPath = join(here, "../lib/db/programmables.sql");
const connectorsSeedPath = join(here, "../lib/db/seed/connectors.generated.sql");

const url = process.env.ALETHIA_DATABASE_URL;
if (!url) {
	console.error("✗ ALETHIA_DATABASE_URL is not set (see .env.example).");
	process.exit(1);
}

/** Escapes a string for use as a single-quoted SQL literal. */
function sqlLiteral(value) {
	return `'${value.replace(/'/g, "''")}'`;
}

/**
 * Postgres NOTICEs that are routine and would drown the ones that matter.
 *
 * `IF NOT EXISTS` / `IF EXISTS` DDL emits one per object, every run, forever. They were the reason
 * `onnotice` was stubbed out entirely — which also discarded every `RAISE NOTICE` a migration wrote
 * ON PURPOSE.
 */
const ROUTINE_NOTICE = /(already exists, skipping|does not exist, skipping)/i;

// FORWARD NOTICES. A migration that rewrites user data says so with `RAISE NOTICE`, and
// `onnotice: () => {}` sent that to the floor: 0150 renames project names a person chose, name by
// name, and the deploy that applied it would have left NO record anywhere of which ones. postgres-js
// surfaces NOTICEs nowhere else, so the stub was the difference between an audit trail and a
// sentence in a migration file claiming one.
const sql = postgres(url, {
	max: 1,
	onnotice: (notice) => {
		const message = typeof notice?.message === "string" ? notice.message : String(notice);
		if (ROUTINE_NOTICE.test(message)) return;
		console.log(`  notice: ${message}`);
	},
});

/**
 * The sealed-token prefix, as lib/auth/oauth-token-crypto.ts defines SEALED_TOKEN_PREFIX. This file is
 * plain JavaScript and cannot import that module; tests/lib/auth/oauth-token-crypto-migrate.test.ts
 * holds the two equal.
 */
const SEALED_TOKEN_PREFIX = "$aenc$1$";

/** The OAuth token sealing pass, run with tsx (the migrate image is the full `build` install). */
const sealingPassPath = join(here, "encrypt-oauth-tokens.ts");

/** Counts `account` rows holding at least one token that is not in the sealed form. */
async function countPlaintextTokenRows() {
	const [row] = await sql`
		select count(*)::int as n from account
		 where (access_token <> '' and not starts_with(access_token, ${SEALED_TOKEN_PREFIX}))
		    or (refresh_token <> '' and not starts_with(refresh_token, ${SEALED_TOKEN_PREFIX}))
		    or (id_token <> '' and not starts_with(id_token, ${SEALED_TOKEN_PREFIX}))`;
	return Number(row?.n ?? 0);
}

/**
 * Seals every plaintext linked-account OAuth token before the app starts, because the app reads a
 * plaintext token as "no token". A no-op (no key needed) when none exists, which is the steady state.
 * Throws — failing the migrate — when plaintext exists and no credential key is configured, when the
 * pass fails, or when plaintext is still there afterwards. Never prints a token: it prints counts.
 */
async function sealPlaintextOAuthTokens() {
	const before = await countPlaintextTokenRows();
	if (before === 0) {
		console.log("→ OAuth tokens: none stored unencrypted, nothing to seal");
		return;
	}
	if (!process.env.ALETHIA_CRED_ENCRYPTION_KEY) {
		throw new Error(
			`${before} linked account(s) still hold an unencrypted OAuth token, and ALETHIA_CRED_ENCRYPTION_KEY ` +
				"is not set for the migrate step, so the sealing pass cannot run. Give the migrate service the " +
				"same ALETHIA_CRED_ENCRYPTION_KEY (and ALETHIA_CRED_ENCRYPTION_KID) the app uses, then run it again. " +
				"The app reads an unencrypted token as no token at all.",
		);
	}
	console.log(`→ sealing the OAuth tokens of ${before} linked account(s) stored unencrypted…`);
	const tsxCli = createRequire(import.meta.url).resolve("tsx/cli");
	const pass = spawnSync(process.execPath, [tsxCli, sealingPassPath, "--plaintext-only"], {
		cwd: join(here, ".."),
		env: process.env,
		stdio: "inherit",
	});
	if (pass.status !== 0) {
		throw new Error(`the OAuth token sealing pass failed (exit ${pass.status ?? pass.signal ?? "unknown"})`);
	}
	const after = await countPlaintextTokenRows();
	if (after > 0) {
		throw new Error(
			`${after} linked account(s) still hold an unencrypted OAuth token after the sealing pass ` +
				"(rewritten by a running app mid-pass). Run the migrate step again.",
		);
	}
}

/**
 * Finds the migrations this database has applied that are newer than every migration this image
 * ships, and returns them (empty when the schema is not ahead, or the database was never migrated).
 *
 * WHY: drizzle's migrator compares only the newest applied `created_at` with each migration's journal
 * time and applies the ones after it. Run by an OLDER image against a schema a newer release
 * migrated, it applies nothing and reports success, and the older console then starts on a schema it
 * was never built for. The self-host upgrade policy (deploy/selfhost/README.md) already says rollback
 * is restore; this is what enforces it, for compose and Helm alike, since both run this file.
 * "Newer" is by journal time, the same key the migrator orders by, not by hash: a migration file
 * edited after it was applied changes its hash but is not a schema this image does not know.
 */
async function findMigrationsAheadOfImage() {
	const [table] = await sql`select to_regclass('drizzle.__drizzle_migrations')::text as name`;
	if (!table?.name) return { ahead: [], newestKnown: 0 };
	const applied = await sql`select hash, created_at from drizzle.__drizzle_migrations`;
	const shipped = readMigrationFiles({ migrationsFolder });
	const newestKnown = shipped.reduce((max, m) => Math.max(max, m.folderMillis), 0);
	const ahead = applied
		.filter((row) => Number(row.created_at) > newestKnown)
		.sort((a, b) => Number(b.created_at) - Number(a.created_at));
	return { ahead, newestKnown };
}

/** Renders a drizzle journal time (epoch milliseconds) as an ISO timestamp, for the refusal message. */
function journalTime(millis) {
	const n = Number(millis);
	return Number.isFinite(n) ? new Date(n).toISOString() : String(millis);
}

// Postgres "already exists" error classes: duplicate_object (enum/type),
// duplicate_table, duplicate_column. They mean the schema is already present but
// the drizzle migration journal is out of sync — typically after regenerating
// the baseline migration over a populated volume.
const ALREADY_EXISTS_CODES = new Set(["42710", "42P07", "42712"]);

/**
 * Best-effort: report a migration failure to PostHog Error Tracking. The migrate one-shot is NOT the
 * Next app — it never loads instrumentation.ts — so without this its failures are invisible on any
 * dashboard and you'd have to read the container logs on the box. No-ops without
 * NEXT_PUBLIC_POSTHOG_KEY and never throws (telemetry must not change the migrate exit path). Mirrors
 * the client shape in apps/console/lib/analytics/server.ts (real cloud host, flush-per-capture).
 */
async function reportMigrateFailure(error, phase) {
	const key = process.env.NEXT_PUBLIC_POSTHOG_KEY;
	if (!key) return;
	try {
		const { PostHog } = await import("posthog-node");
		const rawHost = process.env.NEXT_PUBLIC_POSTHOG_HOST;
		const host =
			rawHost && rawHost.startsWith("http")
				? rawHost.replace(/\/$/, "")
				: "https://eu.i.posthog.com";
		const ph = new PostHog(key, { host, flushAt: 1, flushInterval: 0 });
		ph.captureException(error, `migrate:${process.env.ALETHIA_DEPLOYMENT_MODE || "local"}`, {
			source: "console-migrate",
			phase,
		});
		await ph.flush();
		await ph.shutdown();
	} catch {
		/* telemetry must never break the migrate exit path */
	}
}

// Which step is running — attached to the PostHog report so a failure is triaged without the logs.
let phase = "startup";

try {
	phase = "schema-version-check";
	const { ahead, newestKnown } = await findMigrationsAheadOfImage();
	if (ahead.length > 0) {
		const newest = ahead[0];
		const message =
			`the database holds ${ahead.length} migration(s) newer than this console image knows ` +
			`(newest applied: ${journalTime(newest.created_at)}, hash ${String(newest.hash).slice(0, 12)}; ` +
			`newest in this image: ${journalTime(newestKnown)})`;
		console.error(
			`\n✗ Refusing to migrate: ${message}.\n` +
				"  This image is OLDER than the schema, so a newer release migrated this database. Running an\n" +
				"  older console on a newer schema is not supported: rollback is restore, never a downgrade\n" +
				"  (deploy/selfhost/README.md). Either run the release that migrated this database (or a newer\n" +
				"  one), or restore the backup taken before the upgrade and then run this release.\n",
		);
		await reportMigrateFailure(new Error(message), "schema-version-check:schema-ahead");
		await sql.end({ timeout: 1 }).catch(() => {});
		process.exit(1);
	}

	phase = "schema-migrations";
	console.log("→ applying schema migrations…");
	try {
		await migrate(drizzle(sql), { migrationsFolder });
	} catch (migrateErr) {
		if (ALREADY_EXISTS_CODES.has(migrateErr?.cause?.code ?? migrateErr?.code)) {
			console.error(
				"\n✗ Schema objects already exist but the migration journal is out of sync\n" +
					"  (this happens when the baseline migration was regenerated over an existing volume).\n" +
					"  Run `pnpm db:reset` for a clean slate, or drop the conflicting objects.\n",
			);
			await reportMigrateFailure(migrateErr, "schema-migrations:journal-conflict");
			await sql.end({ timeout: 1 }).catch(() => {});
			process.exit(1);
		}
		throw migrateErr;
	}

	phase = "programmables";
	console.log("→ applying programmables (functions, triggers, RLS)…");
	await sql.unsafe(readFileSync(programmablesPath, "utf8"));

	phase = "connectors-seed";
	console.log("→ seeding connectors catalog (pluggable connectors)…");
	await sql.unsafe(readFileSync(connectorsSeedPath, "utf8"));

	const appPassword = process.env.ALETHIA_APP_DB_PASSWORD;
	if (appPassword) {
		phase = "app-role-password";
		console.log("→ setting app role login password…");
		await sql.unsafe(
			`ALTER ROLE alethia_app LOGIN PASSWORD ${sqlLiteral(appPassword)}`,
		);
	} else {
		console.warn(
			"⚠ ALETHIA_APP_DB_PASSWORD unset — alethia_app stays NOLOGIN (RLS-enforced app connection won't authenticate).",
		);
	}

	// The operator read role (alethia_readonly, lib/db/programmables.sql) signs in only where the
	// instance gives it a password; everywhere else it stays NOLOGIN, so an unset value REVOKES a
	// login an earlier run granted rather than leaving it behind.
	phase = "readonly-role-password";
	const readonlyPassword = process.env.ALETHIA_READONLY_DB_PASSWORD;
	if (readonlyPassword) {
		console.log("→ setting operator read role login password…");
		await sql.unsafe(
			`ALTER ROLE alethia_readonly LOGIN PASSWORD ${sqlLiteral(readonlyPassword)}`,
		);
	} else {
		await sql.unsafe("ALTER ROLE alethia_readonly NOLOGIN PASSWORD NULL");
	}

	phase = "oauth-token-sealing";
	await sealPlaintextOAuthTokens();

	console.log("✓ database migrated");
	await sql.end();
	process.exit(0);
} catch (err) {
	console.error(`\n✗ migration failed (phase: ${phase}):\n`);
	console.error(err);
	await reportMigrateFailure(err, phase);
	await sql.end({ timeout: 1 }).catch(() => {});
	process.exit(1);
}
