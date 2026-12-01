// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Operator tool (#7985): flag the test organizations staff use to see each plan as a customer does.
//
//   1. flags an existing organization (TOVR by default) as a test organization;
//   2. creates — or, when the slug already exists, reuses — one organization per plan
//      (test-hobby, test-pro, test-enterprise), flags it, and switches it to its plan with the
//      AI Free tier and the `fresh` usage preset.
//
// Everything goes through the console's internal platform API, the only writer of the flag:
// POST /api/internal/platform/provision-org, /test-org and /test-org/switch. Each flag and switch
// is written to platform_audit with the staff member the Access token names. A new organization's
// owner is INVITED (provision-org never adds an account without consent); accept the invitation to
// see the organization in the console.
//
// Usage (from apps/console; the provisioning secret comes from the credential broker, never a shell
// variable you type):
//
//   pnpm creds <profile holding PLATFORM_PROVISION_SECRET> -- \
//     env STAFF_ACCESS_TOKEN="$(cloudflared access token -app=https://admin.alethialabs.io)" \
//     node scripts/seed-test-orgs.mjs --console https://app.alethialabs.io --owner you@alethialabs.io
//
// Flags:
//   --console <url>    the console origin (default: NEXT_PUBLIC_CONSOLE_URL)
//   --owner <email>    who is invited to own each created organization (required to create)
//   --flag <slug>      an existing organization to flag; repeatable (default: tovr)
//   --dry-run          print what would be called, call nothing
//
// Env: PLATFORM_PROVISION_SECRET (required), STAFF_ACCESS_TOKEN (the staff member's Cloudflare
// Access token for the staff app; required in production, where the console verifies it — outside
// production SUPPORT_ADMIN_DEV_EMAIL stands in). Neither value is ever printed.
//
// Re-running is safe: an existing slug is reused, flagging a flagged organization changes nothing,
// and a switch rewrites the same plan. An organization with a live paid subscription is refused by
// the console and reported, and the run continues with the next one.

import process from "node:process";

/** The per-plan test organizations. Plan ids are the `billing_plan` enum's. */
const PLAN_ORGS = [
	{ slug: "test-hobby", name: "Test · Hobby", plan: "community" },
	{ slug: "test-pro", name: "Test · Pro", plan: "pro" },
	{ slug: "test-enterprise", name: "Test · Enterprise", plan: "enterprise" },
];

const REASON = "Test organizations seed (#7985)";

/** Parses argv into the options above. */
function parseArgs(argv) {
	const opts = { console: process.env.NEXT_PUBLIC_CONSOLE_URL ?? "", owner: "", flag: [], dryRun: false };
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (a === "--console") opts.console = argv[++i] ?? "";
		else if (a === "--owner") opts.owner = argv[++i] ?? "";
		else if (a === "--flag") opts.flag.push(argv[++i] ?? "");
		else if (a === "--dry-run") opts.dryRun = true;
		else throw new Error(`Unknown argument: ${a}`);
	}
	if (opts.flag.length === 0) opts.flag = ["tovr"];
	return opts;
}

/** POSTs a JSON body to an internal platform route; answers `{ status, body }`. */
async function post(opts, path, body) {
	if (opts.dryRun) {
		console.log(`  (dry run) POST ${path} ${JSON.stringify(body)}`);
		return { status: 200, body: { ok: true, orgId: "(dry run)" } };
	}
	const headers = {
		"content-type": "application/json",
		authorization: `Bearer ${process.env.PLATFORM_PROVISION_SECRET}`,
	};
	if (process.env.STAFF_ACCESS_TOKEN) headers["x-alethia-staff-access-token"] = process.env.STAFF_ACCESS_TOKEN;
	const res = await fetch(new URL(path, opts.console), { method: "POST", headers, body: JSON.stringify(body) });
	const text = await res.text();
	let parsed = {};
	try {
		parsed = text ? JSON.parse(text) : {};
	} catch {
		parsed = { error: text.slice(0, 200) };
	}
	return { status: res.status, body: parsed };
}

/** Flags an organization named by slug; true when it is flagged afterwards. */
async function flag(opts, slug) {
	const r = await post(opts, "/api/internal/platform/test-org", { slug, isTestOrg: true, reason: REASON });
	if (r.status === 200) {
		console.log(`✓ ${slug}: flagged as a test organization`);
		return true;
	}
	console.error(`✗ ${slug}: not flagged (${r.status}: ${r.body.error ?? "no reason given"})`);
	return false;
}

/** Runs the seed. */
async function main() {
	const opts = parseArgs(process.argv.slice(2));
	if (!opts.console) throw new Error("Give the console origin with --console (or NEXT_PUBLIC_CONSOLE_URL).");
	if (!opts.dryRun && !process.env.PLATFORM_PROVISION_SECRET) {
		throw new Error("PLATFORM_PROVISION_SECRET is not set; run this under `pnpm creds <profile> --`.");
	}
	let failures = 0;

	for (const slug of opts.flag) {
		if (!(await flag(opts, slug))) failures++;
	}

	for (const org of PLAN_ORGS) {
		if (opts.owner) {
			const created = await post(opts, "/api/internal/platform/provision-org", {
				name: org.name,
				slug: org.slug,
				ownerEmail: opts.owner,
			});
			if (created.status === 201 || created.status === 200) {
				console.log(`✓ ${org.slug}: created; ${opts.owner} is invited to own it`);
			} else if (created.status === 409 && /taken/i.test(String(created.body.error ?? ""))) {
				console.log(`· ${org.slug}: already exists, reusing it`);
			} else {
				console.error(`✗ ${org.slug}: not created (${created.status}: ${created.body.error ?? "no reason given"})`);
				failures++;
				continue;
			}
		}
		if (!(await flag(opts, org.slug))) {
			failures++;
			continue;
		}
		const switched = await post(opts, "/api/internal/platform/test-org/switch", {
			slug: org.slug,
			plan: org.plan,
			aiTier: "ai_free",
			usage: "fresh",
			reason: REASON,
		});
		if (switched.status === 200) {
			console.log(`✓ ${org.slug}: on ${org.plan}, AI Free, fresh usage`);
		} else {
			console.error(`✗ ${org.slug}: not switched (${switched.status}: ${switched.body.error ?? "no reason given"})`);
			failures++;
		}
	}

	if (failures > 0) {
		console.error(`\n${failures} step(s) failed; the rest were applied. Re-running is safe.`);
		process.exit(1);
	}
}

main().catch((err) => {
	console.error(err instanceof Error ? err.message : String(err));
	process.exit(1);
});
