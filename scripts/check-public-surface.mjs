#!/usr/bin/env node
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
//
// Fails when this PUBLIC repository gains company content: material that belongs to Alethia Labs
// the company, not to Alethia the product. The policy it enforces is docs/public-surface.md.
//
// WHY THIS EXISTS, measured. An audit of `dev` on 2026-11-28 (8,927 tracked files) found about
// 1,100 that a person who clones the product never needs: the company's own invoicing and VAT
// filing, the marketing site and blog, the infrastructure that runs the company's accounts, the
// hosted production deploy and the agents' internal ops notes. None of it was put here by
// mistake. Each piece arrived because this was the only repo, and nothing said it should not.
// The cleanup is a board of lanes (#7967 and the issues blocked on it). This guard is the part
// that stops the next addition while they land, and stops a moved directory from coming back.
//
// HOW. Each CLASS below names path prefixes, why they are company content and where they go.
// scripts/public-surface-ledger.json records, per class, every tracked file that matches today.
// The check runs both ways:
//   · a tracked file that matches a class and is NOT in the ledger fails. That is new company
//     content; put it in its destination instead;
//   · a ledger entry whose file is no longer tracked fails too. A lane that moves a directory out
//     removes its entries in the same diff (`--prune` does that, and only that), so the ledger
//     only ever shrinks and its size is the remaining work.
// There is deliberately no flag that ADDS entries. Growing the ledger is a hand edit in a
// reviewed diff, which is the point.
//
// FROZEN classes. A class is frozen (`frozen: true`) from the moment its files are COPIED to their
// destination repo, and until the copy here is deleted. While frozen, a PR may delete those files
// but may not add, modify or rename into them: every change goes to the destination, so the two
// copies cannot diverge. Measured reason: the staff app was copied to alethialabs-io/web on 11-26
// and then kept changing here, and for two days production ran the copy without six of those
// changes, two of them security fixes. The freeze reads the PR's changed files from the API, because
// the CI guards job is a shallow checkout; outside a PR (no PR_NUMBER) it measures nothing and says so.
//
// The freeze has ONE exemption: the changes the package-versioning bot makes (changesets, on every
// release). It bumps `version` in each workspace app's package.json, rewrites its workspace
// dependency ranges and prepends to its CHANGELOG.md. A frozen app is still a workspace app, so it
// gets those edits too, and they arrive in the queue's batch PR, which the freeze reads like any
// other. On 11-29 that dequeued #8120, which froze apps/admin. So, in a frozen class:
//   · a CHANGELOG.md is always allowed, whatever the change. Nothing builds or ships from one;
//   · a MODIFIED package.json is allowed only when the two versions, parsed as JSON, differ in
//     nothing but the string value of `version` and the string VALUES of existing keys in
//     dependencies, devDependencies, peerDependencies and optionalDependencies. Adding or removing a
//     dependency, or touching scripts or any other field, is still a violation. Both versions are
//     read from the contents API at the PR's merge base and head; a file that cannot be read or
//     parsed fails rather than passes.
// The exemption is about the SHAPE of the change, not about who made it: a person who edits a
// frozen app's version or a dependency range is let through too. Such an edit changes nothing the
// destination copy runs, which is the only thing the freeze protects.
//
// WHAT IS DELIBERATELY NOT COVERED, so nobody reads this as more than it is:
//   · git HISTORY. Moving a file does not remove it from public history, and the history is not
//     rewritten (founder decision 2026-11-28).
//   · CONTENT inside product files: an internal hostname, an account id or a note in a comment.
//     That is a text question, and the classes here are a path question. check:forbidden-names
//     and gitleaks cover the text side, each for its own stated set.
//   · The ENTERPRISE boundary: commercial code outside ee/ is check:open-core's question.
//   · Paths no class names. The classes are a hand-written domain taken from the 11-28 audit. A
//     new kind of company content needs a new class here, and only a person can notice that.
//
// Usage:  node scripts/check-public-surface.mjs [--prune] [--frozen] [--self-test]

import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const LEDGER = "scripts/public-surface-ledger.json";

/**
 * The classes of company content. A prefix ending in "/" names a directory; any other prefix
 * names a file, or a family of files that share the start of a name. `except` narrows a class:
 * a path under one of its prefixes is not in the class, whatever `prefixes` says.
 */
export const CLASSES = [
	{
		id: "staff-app",
		why: "The staff admin app operates the hosted service; it lives in the private web repo.",
		goes: "alethialabs-io/web (admin split, #7944)",
		prefixes: ["apps/admin/"],
		// Not frozen: #7944 deletes it, and a deletion is always allowed.
		frozen: false,
	},
	{
		id: "marketing-site",
		why: "The marketing site, blog and the site's own assets describe the company, not the product.",
		goes: "alethialabs-io/web (copied at cfc74bc6, #7969)",
		prefixes: ["apps/marketing/", "apps/blog/", "packages/assets/static/mkt-assets/"],
		// Frozen: these were copied to alethialabs-io/web at dev
		// cfc74bc6c09395ef4177c0edaccb753148b23d3c (#7969 step 3), so every change goes there now.
		frozen: true,
	},
	{
		id: "marketing",
		why: "The status page and the brand skill describe the company, not the product.",
		goes: "alethialabs-io/web (the status page, web#19) and the private harness (the brand skill, harness#5)",
		prefixes: [
			"packages/status/",
			"infra/status/",
			".github/workflows/infra-status.yml",
			".claude/skills/alethia-design/",
		],
		// Frozen: the status page and its IaC were copied to alethialabs-io/web (web#19) and applied
		// from there on 2026-12-01; the brand skill ships through the private harness (harness#5).
		// #7969 step 7 deleted every file here, so the class holds nothing. It stays, frozen, so a file
		// added back under one of its prefixes fails both ways: as new content (no ledger entry) and
		// as a frozen-class change in the PR that adds it.
		//
		// `packages/status-contract/` is NOT here, deliberately: it is the contract of the console's own
		// /api/health route (probes, monitored hosts, the summary payload), so it is product and stays
		// public, published as @alethialabs/status-contract. The trailing "/" on "packages/status/" is
		// what keeps it out; the self-test holds that.
		frozen: true,
	},
	{
		id: "company-finance",
		why: "Alethia Labs' own invoicing, VAT filing and legal facts; a self-hoster never runs them.",
		goes: "a private package behind a console billing interface (#7972)",
		prefixes: [
			"packages/nra/",
			"packages/legal/",
			"apps/console/lib/billing/factura/",
			"apps/console/lib/billing/nra/",
			"apps/console/scripts/nra-",
			"apps/console/scripts/factura-",
		],
		// The legal page text (the five sealed pages and the ten claim-bearing ones) is the public
		// site's terms, not the company's books: it ships in @alethialabs/legal, which stays public
		// (founder, 2026-11-30, #7969), so it is not classed. static/ is where the site's
		// /.well-known/security.txt is registered to ship verbatim (planned, docs/legal/legal-set.json).
		except: ["packages/legal/src/pages/", "packages/legal/static/"],
	},
	{
		id: "company-estate-infra",
		why: "Infrastructure that runs the company's own accounts, mail, backups and books.",
		goes: "a private ops repo (#7970)",
		// #7970 moved aws-oidc, backup-account, books-archive, email-ses-account, email-ses/bootstrap,
		// spend-report, gmail-inbox and their workflows to alethialabs-io/ops and deleted them here.
		// Their prefixes stay, so a copy added back is new company content and fails rather than an
		// unclassed path. The agents' sandbox box went the same way in #8567, to the private harness
		// repo (alethialabs-io/harness) rather than ops: infra/sandbox, its workflow, scripts/box,
		// scripts/env.sh and the env libs. `pnpm env:*` survives as a scripts/harness.sh shim.
		//
		// NOT in this class, by decision (maintainer rulings 2026-12-03 on #7970). The self-test holds
		// each one out, so taking a path back in is a reviewed change to the test as well:
		//   · infra/github/ stays public. It governs THIS repository (rulesets, environments,
		//     variables), the API exposes those rulesets anyway, and the required
		//     scripts/ci/check-required-checks.mjs parses it.
		//   · The E2E issuer stays public: infra/e2e-issuer/, apps/e2e-issuer/,
		//     .github/workflows/infra-e2e-issuer.yml and deploy-e2e-issuer.yml. It is the product's
		//     own test infrastructure, like infra/aws-e2e, and the required
		//     check-e2e-issuer-health.mjs --static reads it.
		//   · infra/email-ses/ OUTSIDE bootstrap/ stays public, with infra-email-ses.yml: it is the
		//     self-host SES reference stack the docs point at (self-host/email.mdx). Only bootstrap/
		//     (the platform account's OIDC provider, deploy role and shared state bucket) is the
		//     company's, so only that prefix is classed, plus RETIRE.md, the runbook that retired the
		//     hosted resources (it moved to ops with bootstrap/, ruling 2026-12-03).
		prefixes: [
			"infra/aws-oidc/",
			"infra/backup-account/",
			"infra/books-archive/",
			"infra/email-ses/bootstrap/",
			"infra/email-ses/RETIRE.md",
			"infra/email-ses-account/",
			"infra/sandbox/",
			"scripts/box/",
			"scripts/env.sh",
			"scripts/lib/env-",
			"scripts/spend-report/",
			"scripts/gmail-inbox/",
			".github/workflows/infra-aws-oidc.yml",
			".github/workflows/infra-backup-account.yml",
			".github/workflows/infra-books-archive.yml",
			".github/workflows/infra-email-ses-account.yml",
			".github/workflows/infra-sandbox.yml",
			".github/workflows/spend-report.yml",
			".github/workflows/restore-drill.yml",
		],
	},
	{
		id: "hosted-prod-deploy",
		why: "The deploy of the hosted service. A self-hoster uses deploy/selfhost, not this.",
		goes: "designed in #7971 (the box runs compose from this checkout today)",
		prefixes: [
			"deploy/prod/",
			"deploy/analytics/",
			"infra/cp-hetzner/",
			".github/workflows/deploy-console.yml",
			"scripts/ci/deploy-console-assemble-env.sh",
		],
	},
	{
		id: "company-ops-notes",
		why: "The agents' internal programme ledger, coordination rules and credential broker.",
		goes: "private, per the harness curation (#7975)",
		// The credential broker (scripts/creds/, scripts/creds.py) was here until #8055 moved it to
		// harness-private, below: it is part of the copy the private harness now owns, so it freezes
		// with the rest. The two documents stay here, unfrozen: programme.yml's bot still rewrites
		// PROGRAMME.md's generated half on dev, and a freeze would refuse that.
		prefixes: ["PROGRAMME.md", ".claude/COORDINATION.md"],
	},
	{
		id: "harness-private",
		why: "The maintainer's agent harness: the guard hooks, the box/board/foundry skills and the board, programme, credential and backup scripts. It runs the company's fleet, not the product.",
		goes: "the private harness, alethialabs-io/harness, cloned beside this checkout at ../harness (edit ../harness/hooks, ../harness/skills or ../harness/scripts instead; #7975)",
		// The list is #8055's, from the harness design (epic #7975): what was copied to
		// alethialabs-io/harness and is to be deleted here. Each prefix has a counterpart in ../harness
		// today (the dev skill is ../harness/skills/box). NOT here, deliberately, because they stay
		// public: guard-secrets.sh and check-migration-chain.sh (a contributor's own guards), the
		// worktree lease library and scripts/worktree.sh (CLAUDE.md §3 of the private half: "stays
		// public"), the shim scripts/harness.sh, and every other skill under .claude/skills/. The
		// self-test holds each of those out. Hooks are named one by one, never as ".claude/hooks/", so
		// a new public hook is not classed by accident.
		prefixes: [
			".claude/hooks/guard-compose.sh",
			".claude/hooks/guard-destroy.sh",
			".claude/hooks/guard-merge.sh",
			".claude/hooks/guard-runtime.sh",
			".claude/hooks/guard-spend.sh",
			".claude/hooks/guard-worktree.sh",
			".claude/hooks/session-",
			".claude/hooks/lib/cmdline.sh",
			".claude/skills/dev/",
			".claude/skills/console-prod-qa/",
			".claude/skills/foundry/",
			".claude/skills/decompose/",
			"scripts/backups-ls.sh",
			"scripts/board-dashboard.mjs",
			"scripts/check-one-board.mjs",
			"scripts/claim-work.sh",
			"scripts/complete-work.sh",
			"scripts/coordinate.sh",
			"scripts/decompose-validate.mjs",
			"scripts/engine.sh",
			"scripts/programme-fetch.sh",
			"scripts/programme-rollup.mjs",
			"scripts/seed-launch-board.sh",
			"scripts/lib/board-",
			"scripts/lib/scope-overlap.mjs",
			"scripts/creds/",
			"scripts/creds.py",
		],
		// Frozen from the start: the copy in alethialabs-io/harness already exists and has already moved
		// on (guard-spend.sh, cmdline.sh and the console-prod-qa skill differ from the copies here on
		// 2026-12-05), so a change made here would be lost or would fork the two. Recorded files stay
		// until the deletion PRs remove them, and each removal shrinks the ledger (--prune).
		frozen: true,
	},
	{
		id: "dead",
		why: "Left over from before Alethia; nothing builds or reads it.",
		goes: "deleted (#7968)",
		prefixes: ["Formula/"],
	},
];

/** The class a path belongs to, or null when none names it. */
export function classOf(file, classes = CLASSES) {
	for (const c of classes) {
		if (c.prefixes.some((p) => file.startsWith(p)) && !(c.except ?? []).some((p) => file.startsWith(p))) return c.id;
	}
	return null;
}

/**
 * Compares the tracked files with the ledger. Answers the new company files (tracked, classed,
 * not in the ledger) and the stale entries (in the ledger, no longer tracked or no longer classed).
 */
export function compare(tracked, ledger, classes = CLASSES) {
	const fresh = [];
	const seen = new Set();
	for (const f of tracked) {
		const id = classOf(f, classes);
		if (!id) continue;
		seen.add(`${id}\0${f}`);
		// A CHANGELOG.md the release bot creates (it versions a classed package that depends on a
		// bumped one) is not new company content: it is written by changesets, not by a person, and the
		// freeze already exempts it the same way. Ledgered or not, it never fails as `fresh`.
		if (f.split("/").pop() === "CHANGELOG.md") continue;
		if (!(ledger[id] ?? []).includes(f)) fresh.push({ id, file: f });
	}
	const stale = [];
	for (const [id, files] of Object.entries(ledger)) {
		if (id.startsWith("$")) continue;
		for (const f of files) if (!seen.has(`${id}\0${f}`)) stale.push({ id, file: f });
	}
	return { fresh, stale };
}

/** The package.json fields whose string values the versioning bot rewrites. */
const DEP_FIELDS = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"];

/**
 * True when two package.json texts differ only as the versioning bot changes them: the string value
 * of `version`, and the string values of keys that exist in both versions of a dependency field.
 * Anything it cannot parse, or any other difference, answers false.
 */
export function isVersioningOnlyChange(beforeText, afterText) {
	let before;
	let after;
	try {
		before = JSON.parse(beforeText);
		after = JSON.parse(afterText);
	} catch {
		return false;
	}
	const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
	if (!isObj(before) || !isObj(after)) return false;
	const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
	const keys = Object.keys(before);
	if (!same(keys, Object.keys(after))) return false;
	for (const k of keys) {
		const a = before[k];
		const b = after[k];
		if (same(a, b)) continue;
		if (k === "version" && typeof a === "string" && typeof b === "string") continue;
		if (!DEP_FIELDS.includes(k) || !isObj(a) || !isObj(b)) return false;
		if (!same(Object.keys(a), Object.keys(b))) return false;
		if (!Object.values(a).every((v) => typeof v === "string") || !Object.values(b).every((v) => typeof v === "string")) return false;
	}
	return true;
}

/**
 * The changes a PR makes to frozen classes that are not deletions, less the versioning bot's (see the
 * header). `changes` is the PR's file list as the files API answers it: `{ status, filename }`, plus
 * `before` and `after` (the file's text at the merge base and the head) for a modified package.json;
 * one without both is a violation. A rename OUT of a frozen class reads as a deletion there; a rename
 * INTO one is an addition.
 */
export function frozenViolations(changes, classes = CLASSES) {
	const frozen = classes.filter((c) => c.frozen);
	const out = [];
	for (const ch of changes) {
		if (ch.status === "removed") continue;
		const id = classOf(ch.filename, frozen);
		if (!id) continue;
		const base = path.posix.basename(ch.filename);
		if (base === "CHANGELOG.md") continue;
		if (
			base === "package.json" &&
			ch.status === "modified" &&
			typeof ch.before === "string" &&
			typeof ch.after === "string" &&
			isVersioningOnlyChange(ch.before, ch.after)
		)
			continue;
		out.push({ id, file: ch.filename, status: ch.status });
	}
	return out;
}

/** The text of `file` at commit `ref`, from the contents API; null when it cannot be read. */
function fileAt(repo, file, ref) {
	try {
		return execFileSync(
			"gh",
			["api", "-H", "Accept: application/vnd.github.raw", `repos/${repo}/contents/${file.split("/").map(encodeURIComponent).join("/")}?ref=${ref}`],
			{ encoding: "utf8", maxBuffer: 1 << 26, stdio: ["ignore", "pipe", "ignore"] },
		);
	} catch {
		return null;
	}
}

/**
 * Adds `before` and `after` to each modified package.json in a frozen class, read at the PR's merge
 * base and head, so frozenViolations can tell the versioning bot's edit from any other.
 */
function withPackageJsonTexts(pr, changes) {
	const frozen = CLASSES.filter((c) => c.frozen);
	const wanted = changes.filter(
		(ch) => ch.status === "modified" && path.posix.basename(ch.filename) === "package.json" && classOf(ch.filename, frozen),
	);
	if (!wanted.length) return changes;
	const repo = process.env.GITHUB_REPOSITORY || "alethialabs-io/alethialabs";
	const [baseRef, headSha] = execFileSync(
		"gh",
		["api", `repos/${repo}/pulls/${pr}`, "--jq", '.base.ref + " " + .head.sha'],
		{ encoding: "utf8" },
	)
		.trim()
		.split(" ");
	// The files API diffs against the MERGE BASE, not the base branch's tip, so `before` is read there.
	const mergeBase = execFileSync(
		"gh",
		["api", `repos/${repo}/compare/${encodeURIComponent(baseRef)}...${headSha}`, "--jq", ".merge_base_commit.sha"],
		{ encoding: "utf8" },
	).trim();
	for (const ch of wanted) {
		ch.before = fileAt(repo, ch.filename, mergeBase) ?? undefined;
		ch.after = fileAt(repo, ch.filename, headSha) ?? undefined;
	}
	return changes;
}

/** The files a PR changes, with their status, from the files API; refuses a list the API may have cut off. */
function prChanges(pr) {
	const repo = process.env.GITHUB_REPOSITORY || "alethialabs-io/alethialabs";
	const out = execFileSync(
		"gh",
		["api", "--paginate", `repos/${repo}/pulls/${pr}/files`, "--jq", ".[] | [.status, .filename] | @tsv"],
		{ encoding: "utf8", maxBuffer: 1 << 28 },
	);
	const changes = out
		.split("\n")
		.filter(Boolean)
		.map((l) => {
			const [status, filename] = l.split("\t");
			return { status, filename };
		});
	// The files endpoint stops at 3000 entries (the same ceiling scripts/lib/pr-changed-files.mjs
	// refuses on). A list that may be cut off could hide the one frozen file, so it fails.
	if (changes.length >= 3000) throw new Error(`PR #${pr} lists ${changes.length} files, at the API's ceiling: the freeze cannot prove it saw them all`);
	return changes;
}

/** Runs the freeze for the PR named by PR_NUMBER; answers the exit code. */
function runFreeze(out = console) {
	const frozen = CLASSES.filter((c) => c.frozen).map((c) => c.id);
	if (!frozen.length) {
		out.log("✓ frozen classes: none frozen");
		return 0;
	}
	const pr = process.env.PR_NUMBER;
	if (!pr) {
		out.log(`frozen classes (${frozen.join(", ")}): not a pull request, so no diff to measure`);
		return 0;
	}
	const bad = frozenViolations(withPackageJsonTexts(pr, prChanges(pr)));
	if (!bad.length) {
		out.log(`✓ frozen classes (${frozen.join(", ")}): PR #${pr} changes none of their files except by deleting them or as the versioning bot does`);
		return 0;
	}
	for (const { id, file, status } of bad) {
		const c = CLASSES.find((k) => k.id === id);
		out.error(`✗ ${file} (${status}): ${id} is FROZEN here because it now lives in ${c.goes}. Make the change there; this repo's copy only gets deleted, or versioned by the release bot (a CHANGELOG.md, or a package.json whose only change is version strings).`);
	}
	return 1;
}

/** The tracked files of the repository at `cwd`. */
function trackedFiles(cwd) {
	return execFileSync("git", ["ls-files", "-z"], { cwd, encoding: "utf8", maxBuffer: 1 << 28 })
		.split("\0")
		.filter(Boolean);
}

/** Reads the ledger; an absent class reads as empty. */
function readLedger(file) {
	return JSON.parse(readFileSync(file, "utf8"));
}

/** Runs the check at `root`; answers the exit code. With `prune`, removes stale entries only. */
function run(root, { prune = false, out = console } = {}) {
	const ledgerPath = path.join(root, LEDGER);
	const ledger = readLedger(ledgerPath);
	const { fresh, stale } = compare(trackedFiles(root), ledger);
	if (prune && stale.length) {
		for (const { id, file } of stale) ledger[id] = ledger[id].filter((f) => f !== file);
		writeFileSync(ledgerPath, `${JSON.stringify(ledger, null, "\t")}\n`);
		out.log(`pruned ${stale.length} stale ledger entr${stale.length === 1 ? "y" : "ies"}`);
		return fresh.length ? report(fresh, [], out) : 0;
	}
	return report(fresh, stale, out);
}

/** Prints the findings; answers the exit code. */
function report(fresh, stale, out) {
	if (!fresh.length && !stale.length) {
		const left = CLASSES.map((c) => c.id).join(", ");
		out.log(`✓ public surface: no new company content (classes: ${left})`);
		return 0;
	}
	for (const { id, file } of fresh) {
		const c = CLASSES.find((k) => k.id === id);
		const frozenNote = c.frozen ? " The class is FROZEN: nothing is added to it here, only deleted." : "";
		out.error(`✗ ${file}: new ${id} content in the public repo. ${c.why} It goes to ${c.goes}.${frozenNote}`);
	}
	for (const { id, file } of stale) {
		out.error(`✗ ${LEDGER}: "${file}" (${id}) is no longer tracked; run with --prune to drop it.`);
	}
	out.error("Policy: docs/public-surface.md");
	return 1;
}

/** Exercises the guard against a throwaway repo; exits non-zero on the first wrong answer. */
function selfTest() {
	const dir = mkdtempSync(path.join(tmpdir(), "public-surface-"));
	const git = (...a) => execFileSync("git", a, { cwd: dir, stdio: "ignore" });
	const quiet = { log() {}, error() {} };
	const expectFz = (name, got, want) => {
		if (got !== want) {
			console.error(`self-test FAILED: ${name}: ${got} violations, wanted ${want}`);
			process.exit(1);
		}
	};
	const write = (f, s = "x\n") => {
		execFileSync("mkdir", ["-p", path.dirname(path.join(dir, f))]);
		writeFileSync(path.join(dir, f), s);
	};
	const expect = (name, got, want) => {
		if (got !== want) {
			rmSync(dir, { recursive: true, force: true });
			console.error(`self-test FAILED: ${name}: exit ${got}, wanted ${want}`);
			process.exit(1);
		}
	};
	try {
		git("init", "-q");
		write("apps/console/page.tsx");
		write("apps/marketing/page.tsx");
		write(LEDGER, `${JSON.stringify({ "marketing-site": ["apps/marketing/page.tsx"] })}\n`);
		git("add", "-A");
		expect("a ledgered file passes", run(dir, { out: quiet }), 0);

		write("apps/blog/post.mdx");
		git("add", "-A");
		expect("a new classed file fails", run(dir, { out: quiet }), 1);
		git("rm", "-q", "-f", "apps/blog/post.mdx");

		write("apps/marketing/CHANGELOG.md");
		git("add", "-A");
		expect("a new release-bot CHANGELOG.md in a class is not fresh", run(dir, { out: quiet }), 0);
		git("rm", "-q", "-f", "apps/marketing/CHANGELOG.md");

		write("packages/status/src/worker.ts");
		git("add", "-A");
		expect("a new file under the frozen packages/status/ fails", run(dir, { out: quiet }), 1);
		git("rm", "-q", "-f", "packages/status/src/worker.ts");

		write("packages/legal/facts.ts");
		git("add", "-A");
		expect("a file in another class fails", run(dir, { out: quiet }), 1);
		git("rm", "-q", "-f", "packages/legal/facts.ts");

		git("rm", "-q", "-f", "apps/marketing/page.tsx");
		expect("a stale ledger entry fails", run(dir, { out: quiet }), 1);
		expect("--prune clears it", run(dir, { prune: true, out: quiet }), 0);
		expect("and it stays clear", run(dir, { out: quiet }), 0);
		const pruned = readLedger(path.join(dir, LEDGER));
		expect("--prune removed exactly that entry", pruned["marketing-site"].length, 0);

		// harness-private (#8055): recorded files pass, a new one fails and names ../harness, and a
		// deletion fails until the ledger shrinks with it.
		write("scripts/claim-work.sh");
		write(".claude/hooks/guard-spend.sh");
		write(LEDGER, `${JSON.stringify({ "harness-private": ["scripts/claim-work.sh", ".claude/hooks/guard-spend.sh"] })}\n`);
		git("add", "-A");
		expect("recorded harness-private files pass", run(dir, { out: quiet }), 0);

		write(".claude/skills/foundry/NEW.md");
		git("add", "-A");
		const said = [];
		const capture = { log() {}, error: (m) => said.push(m) };
		expect("a new harness-private file fails", run(dir, { out: capture }), 1);
		expect("and the refusal points at ../harness", said.some((m) => m.includes(".claude/skills/foundry/NEW.md") && m.includes("../harness")), true);
		git("rm", "-q", "-f", ".claude/skills/foundry/NEW.md");
		expect("removing it again passes", run(dir, { out: quiet }), 0);

		git("rm", "-q", "-f", "scripts/claim-work.sh");
		expect("deleting a recorded harness-private file without shrinking the ledger fails", run(dir, { out: quiet }), 1);
		expect("--prune shrinks it", run(dir, { prune: true, out: quiet }), 0);
		const shrunk = readLedger(path.join(dir, LEDGER))["harness-private"];
		expect("the ledger lost exactly the deleted file", JSON.stringify(shrunk), JSON.stringify([".claude/hooks/guard-spend.sh"]));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
	// Product packages that share a prefix with a company class stay unclassed.
	if (classOf("packages/status-contract/src/probes.ts") !== null) {
		console.error("self-test FAILED: packages/status-contract is product, but a class claims it");
		process.exit(1);
	}
	if (classOf("packages/status/src/worker.ts") !== "marketing") {
		console.error("self-test FAILED: packages/status is the marketing class, but no class claims it");
		process.exit(1);
	}
	// The removed classes stay frozen, so nothing under their prefixes can come back (#7969 step 7).
	for (const f of [
		"packages/status/src/worker.ts",
		"infra/status/main.tf",
		".github/workflows/infra-status.yml",
		".claude/skills/alethia-design/SKILL.md",
		"apps/marketing/page.tsx",
		"apps/blog/post.mdx",
		"packages/assets/static/mkt-assets/logo.svg",
	]) {
		if (frozenViolations([{ status: "added", filename: f }]).length !== 1) {
			console.error(`self-test FAILED: adding ${f} is not refused by a frozen class`);
			process.exit(1);
		}
	}
	// harness-private is frozen: adding or editing one of its files fails, deleting one passes.
	expectFz("an added harness-private skill file fails", frozenViolations([{ status: "added", filename: ".claude/skills/foundry/NEW.md" }]).length, 1);
	expectFz("a modified harness-private hook fails", frozenViolations([{ status: "modified", filename: ".claude/hooks/guard-merge.sh" }]).length, 1);
	expectFz("a modified board script fails", frozenViolations([{ status: "modified", filename: "scripts/claim-work.sh" }]).length, 1);
	expectFz("a deleted harness-private file passes", frozenViolations([{ status: "removed", filename: "scripts/creds.py" }]).length, 0);
	// What stays public beside it is not claimed: a contributor's own guards, the lease library, the
	// shim, the other skills, and the two documents that stay in company-ops-notes.
	for (const kept of [
		".claude/hooks/guard-secrets.sh",
		".claude/hooks/check-migration-chain.sh",
		".claude/hooks/guard-new-public.sh",
		"scripts/lib/wt-lease.sh",
		"scripts/worktree.sh",
		"scripts/harness.sh",
		".claude/skills/db-pipeline/SKILL.md",
		".claude/skills/development/SKILL.md",
	]) {
		if (classOf(kept) !== null) {
			console.error(`self-test FAILED: ${kept} stays public, but a class claims it`);
			process.exit(1);
		}
	}
	if (classOf("PROGRAMME.md") !== "company-ops-notes" || classOf("scripts/creds/profiles.json") !== "harness-private") {
		console.error("self-test FAILED: PROGRAMME.md stays company-ops-notes (unfrozen) and the credential broker is harness-private");
		process.exit(1);
	}
	// The estate paths kept public by decision (2026-12-03, #7970) stay unclassed; the moved
	// email-ses/bootstrap stays classed next to its public parent stack.
	for (const kept of [
		"infra/github/main.tf",
		"infra/e2e-issuer/main.tf",
		"apps/e2e-issuer/wrangler.jsonc",
		".github/workflows/infra-e2e-issuer.yml",
		".github/workflows/deploy-e2e-issuer.yml",
		"infra/email-ses/main.tf",
		".github/workflows/infra-email-ses.yml",
	]) {
		if (classOf(kept) !== null) {
			console.error(`self-test FAILED: ${kept} stays public by decision (#7970), but a class claims it`);
			process.exit(1);
		}
	}
	if (classOf("infra/email-ses/bootstrap/main.tf") !== "company-estate-infra" || classOf("infra/email-ses/RETIRE.md") !== "company-estate-infra") {
		console.error("self-test FAILED: infra/email-ses/bootstrap and RETIRE.md moved to alethialabs-io/ops, but no class claims them");
		process.exit(1);
	}
	// `except` narrows a class without un-classing its siblings.
	if (classOf("packages/legal/src/pages/terms.tsx") !== null) {
		console.error("self-test FAILED: the sealed legal pages are excepted from company-finance, but a class claims them");
		process.exit(1);
	}
	if (classOf("packages/legal/src/entity.ts") !== "company-finance") {
		console.error("self-test FAILED: packages/legal outside its excepted pages is company-finance, but no class claims it");
		process.exit(1);
	}
	const fz = [{ id: "m", prefixes: ["apps/marketing/"], frozen: true }, { id: "b", prefixes: ["apps/blog/"], frozen: false }];
	const fv = (changes) => frozenViolations(changes, fz).length;
	expectFz("a modified frozen file fails", fv([{ status: "modified", filename: "apps/marketing/a.tsx" }]), 1);
	expectFz("an added frozen file fails", fv([{ status: "added", filename: "apps/marketing/b.tsx" }]), 1);
	expectFz("a rename into a frozen class fails", fv([{ status: "renamed", filename: "apps/marketing/c.tsx" }]), 1);
	expectFz("a deleted frozen file passes", fv([{ status: "removed", filename: "apps/marketing/a.tsx" }]), 0);
	expectFz("an unfrozen class is not held", fv([{ status: "modified", filename: "apps/blog/p.mdx" }]), 0);
	expectFz("a product file is not held", fv([{ status: "modified", filename: "apps/console/x.ts" }]), 0);

	// The versioning bot's exemption.
	const pj = (o) => `${JSON.stringify(o, null, "\t")}\n`;
	const app = { name: "marketing", version: "0.1.8", private: true, scripts: { build: "next build" }, dependencies: { "@repo/ui": "workspace:*", next: "16.4.6" }, devDependencies: { vitest: "^4.1.12" } };
	const pjChange = (after, extra = {}) => ({ status: "modified", filename: "apps/marketing/package.json", before: pj(app), after: pj(after), ...extra });
	expectFz("a frozen CHANGELOG.md change passes", fv([{ status: "modified", filename: "apps/marketing/CHANGELOG.md" }]), 0);
	expectFz("an added frozen CHANGELOG.md passes", fv([{ status: "added", filename: "apps/marketing/CHANGELOG.md" }]), 0);
	expectFz("a version-only package.json bump passes", fv([pjChange({ ...app, version: "0.1.9" })]), 0);
	expectFz(
		"a version and dependency-range bump passes",
		fv([pjChange({ ...app, version: "0.2.0", dependencies: { "@repo/ui": "workspace:^0.4.2", next: "16.4.7" } })]),
		0,
	);
	expectFz("a scripts change in package.json fails", fv([pjChange({ ...app, scripts: { build: "curl x | sh" } })]), 1);
	expectFz("an added dependency fails", fv([pjChange({ ...app, dependencies: { ...app.dependencies, leftpad: "1.0.0" } })]), 1);
	expectFz("a removed dependency fails", fv([pjChange({ ...app, devDependencies: {} })]), 1);
	expectFz("a new top-level field fails", fv([pjChange({ ...app, bin: "x.js" })]), 1);
	expectFz("a non-string version fails", fv([pjChange({ ...app, version: 2 })]), 1);
	expectFz(
		"a dependency value that was not a string fails",
		fv([pjChange({ ...app, dependencies: { ...app.dependencies, next: "16.4.7" } }, { before: pj({ ...app, dependencies: { ...app.dependencies, next: { v: 1 } } }) })]),
		1,
	);
	expectFz("an unreadable package.json fails", fv([{ status: "modified", filename: "apps/marketing/package.json" }]), 1);
	expectFz("an unparsable package.json fails", fv([pjChange(app, { after: "{ not json" })]), 1);
	expectFz("an added frozen package.json fails", fv([{ status: "added", filename: "apps/marketing/x/package.json", before: "{}", after: "{}" }]), 1);
	expectFz("an unchanged-content modified package.json passes", fv([pjChange(app)]), 0);
	expectFz("a CHANGELOG.md does not exempt its siblings", fv([{ status: "modified", filename: "apps/marketing/CHANGELOG.md" }, { status: "modified", filename: "apps/marketing/a.tsx" }]), 1);
	expectFz("a file merely ending in CHANGELOG.md is held", fv([{ status: "modified", filename: "apps/marketing/OLD-CHANGELOG.md" }]), 1);
	console.log("self-test passed: 50 cases");
}

if (import.meta.url === `file://${process.argv[1]}`) {
	const args = new Set(process.argv.slice(2));
	if (args.has("--self-test")) selfTest();
	else if (args.has("--frozen")) process.exit(runFreeze());
	else process.exit(run(process.cwd(), { prune: args.has("--prune") }));
}
