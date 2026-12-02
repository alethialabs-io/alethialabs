#!/usr/bin/env node
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
//
// DEPENDABOT WRITES THE LOCKFILE'S `overrides:` BUT NEVER THE ROOT `pnpm.overrides` (#8498).
//
// A Dependabot PR that bumps an overridden package (`@types/react` in the react-zod-overrides group,
// #8476) rewrites the workspace manifests and `pnpm-lock.yaml`, including its top-level `overrides:`
// block, and leaves root `package.json` `pnpm.overrides` at the old version. pnpm compares the two
// and refuses every install with ERR_PNPM_LOCKFILE_CONFIG_MISMATCH, so EVERY CI job goes red until a
// person hand-edits the override. This script is that hand edit, run by
// .github/workflows/dependabot-overrides-sync.yml.
//
// ── WHY NOT MOVE THE OVERRIDES SOMEWHERE DEPENDABOT EDITS ─────────────────────────────────────────
// pnpm reads `overrides` from `pnpm-workspace.yaml` only from pnpm 10; this repo is on pnpm 9.15.0
// (`packageManager`), and Dependabot edits catalog entries there, not `overrides:`. That route is a
// pnpm major upgrade, not a fix for this.
//
// ── IT COPIES, IT NEVER CHOOSES ──────────────────────────────────────────────────────────────────
// For an override key K it writes `pnpm.overrides[K] = lock.overrides[K]` only when ALL hold:
//   · K is already a root override and already a lockfile override (no key is added or removed);
//   · the PR changed the lockfile's value (head lock ≠ base lock), so the value is the PR's choice
//     and not drift that was already on the base branch;
//   · the value is an exact version (`1.2.3`, `1.2.3-rc.1`), the only shape this repo pins.
// Anything else is a REFUSAL: nothing is written, the reasons are printed and the job fails, so a
// person looks. A partial sync would leave the install failing anyway.
//
// It also adds the changeset scripts/release/check-changeset.mjs would demand (a Dependabot bump of
// a published package's manifest needs one, as #8476's repair did), reusing that script's own rules.
//
// ── TRUST ────────────────────────────────────────────────────────────────────────────────────────
// The workflow runs on `pull_request_target`, from a checkout of the BASE commit only. This script
// reads the PR's `package.json` and `pnpm-lock.yaml` as DATA through the contents API and executes
// nothing from the PR. It writes through the git data API (blob → tree → commit → fast-forward of
// the dependabot branch), so a push that raced it fails instead of overwriting.
//
//   node scripts/ci/sync-pnpm-overrides.mjs              # in the workflow (env below)
//   node scripts/ci/sync-pnpm-overrides.mjs --self-test  # plants each case against a fixture
//
// Env (workflow mode): GH_TOKEN, REPO (owner/name), PR_NUMBER, HEAD_SHA, HEAD_REF.

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { hasChangeset, touchedPackages } from "../release/check-changeset.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const EXACT_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const DEPENDABOT = "dependabot[bot]";

/** Strips YAML single or double quotes from a plain scalar (pnpm writes `'…'` with `''` escapes). */
function unquote(s) {
	const t = s.trim();
	if (t.length >= 2 && t.startsWith("'") && t.endsWith("'")) return t.slice(1, -1).replace(/''/g, "'");
	if (t.length >= 2 && t.startsWith('"') && t.endsWith('"')) return JSON.parse(t);
	return t;
}

/**
 * Reads the top-level `overrides:` block of a pnpm lockfile into a Map. Returns null when the
 * lockfile has no such block. Throws on a line inside the block it cannot read, so a format change
 * fails loudly instead of reading as "no overrides".
 */
export function parseLockOverrides(text) {
	const lines = text.split("\n");
	const start = lines.findIndex((l) => l === "overrides:");
	if (start === -1) return null;
	const out = new Map();
	for (let i = start + 1; i < lines.length; i++) {
		const line = lines[i];
		if (line.trim() === "") break;
		if (!line.startsWith("  ") || line.startsWith("   ")) {
			if (!line.startsWith(" ")) break;
			throw new Error(`pnpm-lock.yaml overrides: unreadable line ${i + 1}: ${line}`);
		}
		const body = line.slice(2);
		let key;
		let rest;
		if (body.startsWith("'") || body.startsWith('"')) {
			const q = body[0];
			let j = 1;
			while (j < body.length) {
				if (body[j] === q && q === "'" && body[j + 1] === "'") j += 2;
				else if (body[j] === q) break;
				else j++;
			}
			key = unquote(body.slice(0, j + 1));
			rest = body.slice(j + 1);
			if (!rest.startsWith(": ")) throw new Error(`pnpm-lock.yaml overrides: unreadable line ${i + 1}: ${line}`);
			rest = rest.slice(2);
		} else {
			const k = body.indexOf(": ");
			if (k === -1) throw new Error(`pnpm-lock.yaml overrides: unreadable line ${i + 1}: ${line}`);
			key = body.slice(0, k);
			rest = body.slice(k + 2);
		}
		out.set(key, unquote(rest));
	}
	return out;
}

/**
 * Decides the sync. Returns `{ changes, refusals }`: `changes` is `[{ key, from, to }]` and is
 * empty whenever `refusals` is not, because a partial sync would leave the install failing.
 */
export function planSync({ headPkg, headLock, baseLock }) {
	const refusals = [];
	const pkgOverrides = headPkg?.pnpm?.overrides;
	if (!pkgOverrides || typeof pkgOverrides !== "object") return { changes: [], refusals: ["package.json has no pnpm.overrides"] };
	const head = parseLockOverrides(headLock);
	const base = parseLockOverrides(baseLock) ?? new Map();
	if (!head) return { changes: [], refusals: ["the PR's pnpm-lock.yaml has no overrides: block"] };

	const changes = [];
	for (const [key, from] of Object.entries(pkgOverrides)) {
		if (!head.has(key)) {
			refusals.push(`${key}: a root override the lockfile does not carry (keys are never removed here)`);
			continue;
		}
		const to = head.get(key);
		if (to === from) continue;
		if (base.get(key) === to) {
			refusals.push(`${key}: the lockfile still says ${to} as on the base branch, so the PR changed package.json, not the lock`);
			continue;
		}
		if (!EXACT_VERSION.test(to)) {
			refusals.push(`${key}: lockfile value ${JSON.stringify(to)} is not an exact version`);
			continue;
		}
		changes.push({ key, from, to });
	}
	for (const key of head.keys()) {
		if (!Object.hasOwn(pkgOverrides, key)) refusals.push(`${key}: a lockfile override with no root override (keys are never added here)`);
	}
	return refusals.length ? { changes: [], refusals } : { changes, refusals };
}

/** Returns the index just past the `}` closing the object whose `{` is at `open`, skipping strings. */
function matchBrace(text, open) {
	let depth = 0;
	for (let i = open; i < text.length; i++) {
		const c = text[i];
		if (c === '"') {
			for (i++; i < text.length && text[i] !== '"'; i++) if (text[i] === "\\") i++;
		} else if (c === "{") depth++;
		else if (c === "}" && --depth === 0) return i + 1;
	}
	throw new Error("package.json: unbalanced braces");
}

/** Escapes a string for literal use inside a RegExp. */
const reEscape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Rewrites only the `pnpm.overrides` values named in `changes`, keeping every other byte of the
 * file. Throws unless the result parses to exactly the input with those values changed.
 */
export function applySync(pkgText, changes) {
	const pkg = JSON.parse(pkgText);
	const want = structuredClone(pkg);
	for (const c of changes) want.pnpm.overrides[c.key] = c.to;

	const target = JSON.stringify(pkg.pnpm.overrides);
	let span = null;
	for (const m of pkgText.matchAll(/"overrides"\s*:\s*\{/g)) {
		const open = m.index + m[0].length - 1;
		const close = matchBrace(pkgText, open);
		if (JSON.stringify(JSON.parse(pkgText.slice(open, close))) === target) {
			if (span) throw new Error("package.json: more than one object reads as pnpm.overrides");
			span = [open, close];
		}
	}
	if (!span) throw new Error("package.json: could not locate pnpm.overrides in the text");

	let block = pkgText.slice(span[0], span[1]);
	for (const c of changes) {
		const re = new RegExp(`(${reEscape(JSON.stringify(c.key))}\\s*:\\s*)${reEscape(JSON.stringify(c.from))}`, "g");
		const hits = block.match(re)?.length ?? 0;
		if (hits !== 1) throw new Error(`package.json: ${c.key} appears ${hits} times in pnpm.overrides`);
		block = block.replace(re, (_, lead) => lead + JSON.stringify(c.to));
	}
	const out = pkgText.slice(0, span[0]) + block + pkgText.slice(span[1]);
	if (JSON.stringify(JSON.parse(out)) !== JSON.stringify(want)) throw new Error("package.json: the edit changed more than the planned overrides");
	return out;
}

/**
 * Returns the changeset check-changeset.mjs would demand for these PR files, or null when none is
 * needed. `nameOf(dir)` gives a workspace package's manifest name (`ui` → `@repo/ui`).
 */
export function changesetFor({ files, published, nameOf, pr }) {
	const touched = touchedPackages(files, published);
	if (!touched.length || hasChangeset(files)) return null;
	const lines = touched.map((t) => `${JSON.stringify(nameOf(t))}: patch`);
	return `---\n${lines.join("\n")}\n---\n\nDependency update from Dependabot (#${pr}).\n`;
}

// ── workflow mode ────────────────────────────────────────────────────────────────────────────────

/** Calls `gh api` and returns stdout; `args` follow the endpoint. */
function gh(endpoint, ...args) {
	return execFileSync("gh", ["api", endpoint, ...args], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
}

/** Fetches one file of the PR head as raw text through the contents API (data, never executed). */
function headFile(repo, sha, file) {
	return gh(`repos/${repo}/contents/${file}?ref=${sha}`, "-H", "Accept: application/vnd.github.raw");
}

/** POSTs/PATCHes a JSON body through `gh api --input -` and returns the parsed reply. */
function ghWrite(method, endpoint, body) {
	const out = execFileSync("gh", ["api", "-X", method, endpoint, "--input", "-"], {
		encoding: "utf8",
		input: JSON.stringify(body),
		maxBuffer: 64 * 1024 * 1024,
	});
	return JSON.parse(out);
}

/** Reads a required environment variable, failing the run when it is unset. */
function env(name) {
	const v = process.env[name];
	if (!v) throw new Error(`missing env ${name}`);
	return v;
}

/** The workflow run: plan, refuse or write one commit onto the dependabot branch. */
function main() {
	const repo = env("REPO");
	const pr = env("PR_NUMBER");
	const headSha = env("HEAD_SHA");
	const headRef = env("HEAD_REF");
	if (!/^\d+$/.test(pr)) throw new Error(`PR_NUMBER is not a number: ${pr}`);
	if (!/^[0-9a-f]{40}$/.test(headSha)) throw new Error(`HEAD_SHA is not a commit sha: ${headSha}`);
	if (!/^dependabot\/[A-Za-z0-9._/@+-]+$/.test(headRef) || headRef.includes("..")) throw new Error(`not a dependabot branch: ${headRef}`);

	// Every commit on the PR must be Dependabot's, so the lockfile values are its choices.
	const authors = gh(`repos/${repo}/pulls/${pr}/commits`, "--paginate", "--jq", ".[] | (.author.login // \"?\")").split("\n").filter(Boolean);
	const foreign = authors.filter((a) => a !== DEPENDABOT);
	if (foreign.length) {
		console.log(`sync-pnpm-overrides: the PR has commits not authored by ${DEPENDABOT} (${[...new Set(foreign)].join(", ")}); leaving it alone.`);
		return;
	}

	const headPkgText = headFile(repo, headSha, "package.json");
	const headLock = headFile(repo, headSha, "pnpm-lock.yaml");
	const baseLock = fs.readFileSync(path.join(ROOT, "pnpm-lock.yaml"), "utf8"); // the trusted base checkout
	const { changes, refusals } = planSync({ headPkg: JSON.parse(headPkgText), headLock, baseLock });
	if (refusals.length) {
		console.error(`sync-pnpm-overrides: refusing to sync, a person must look:\n  - ${refusals.join("\n  - ")}`);
		process.exit(1);
	}

	const files = gh(`repos/${repo}/pulls/${pr}/files`, "--paginate", "--jq", ".[].filename").split("\n").filter(Boolean);
	const published = Object.keys(JSON.parse(fs.readFileSync(path.join(ROOT, "packages", "public-packages.json"), "utf8")).packages);
	const nameOf = (dir) => JSON.parse(fs.readFileSync(path.join(ROOT, "packages", dir, "package.json"), "utf8")).name;
	const changeset = changesetFor({ files, published, nameOf, pr });

	const writes = [];
	if (changes.length) writes.push({ path: "package.json", content: applySync(headPkgText, changes) });
	if (changeset) writes.push({ path: `.changeset/dependabot-${pr}.md`, content: changeset });
	if (!writes.length) {
		console.log("sync-pnpm-overrides: root pnpm.overrides already matches the lockfile and no changeset is needed.");
		return;
	}

	const summary = [
		...changes.map((c) => `pnpm.overrides["${c.key}"] ${c.from} -> ${c.to} (copied from pnpm-lock.yaml)`),
		...(changeset ? ["add the changeset check-changeset requires"] : []),
	];
	const headCommit = JSON.parse(gh(`repos/${repo}/git/commits/${headSha}`));
	const tree = ghWrite("POST", `repos/${repo}/git/trees`, {
		base_tree: headCommit.tree.sha,
		tree: writes.map((w) => ({
			path: w.path,
			mode: "100644",
			type: "blob",
			sha: ghWrite("POST", `repos/${repo}/git/blobs`, { content: w.content, encoding: "utf-8" }).sha,
		})),
	});
	const commit = ghWrite("POST", `repos/${repo}/git/commits`, {
		message: `fix(deps): sync root pnpm.overrides to the Dependabot lockfile\n\n${summary.map((s) => `- ${s}`).join("\n")}\n`,
		tree: tree.sha,
		parents: [headSha],
	});
	// force:false — a fast-forward only. If Dependabot pushed meanwhile this fails, and its push
	// starts a fresh run against the new head.
	ghWrite("PATCH", `repos/${repo}/git/refs/heads/${headRef}`, { sha: commit.sha, force: false });
	console.log(`sync-pnpm-overrides: pushed ${commit.sha} to ${headRef}:\n  - ${summary.join("\n  - ")}`);
}

// ── self-test ────────────────────────────────────────────────────────────────────────────────────

// Shaped on #8476 (Dependabot commit e6747078d): the lock moved `@types/react` to 19.3.3, root
// `package.json` still said 19.3.0. The devDependency with the same name and version is a decoy:
// only the override may change.
const FIXTURE_PKG = `{
  "name": "alethia",
  "private": true,
  "devDependencies": {
    "@types/react": "19.3.0",
    "typescript": "5.9.3"
  },
  "pnpm": {
    "overrides": {
      "react": "19.3.1",
      "@types/react": "19.3.0",
      "@types/react-dom": "19.3.0",
      "axios@>=1.0.0 <1.20.0": "1.20.0",
      "@xmldom/xmldom@>=0.7.0 <0.8.15": "0.8.15"
    },
    "patchedDependencies": {
      "postgres@3.4.9": "patches/postgres@3.4.9.patch"
    }
  }
}
`;
const lockWith = (typesReact) => `lockfileVersion: '9.0'

settings:
  autoInstallPeers: true
  excludeLinksFromLockfile: false

overrides:
  react: 19.3.1
  '@types/react': ${typesReact}
  '@types/react-dom': 19.3.0
  axios@>=1.0.0 <1.20.0: 1.20.0
  '@xmldom/xmldom@>=0.7.0 <0.8.15': 0.8.15

patchedDependencies:
  postgres@3.4.9:
    hash: tvkhi2gcifqks2umxny5hj6dwm
    path: patches/postgres@3.4.9.patch

importers:

  .:
    devDependencies:
      '@types/react':
        specifier: 19.3.0
        version: 19.3.3
`;
const FIXTURE_BASE_LOCK = lockWith("19.3.0");
const FIXTURE_HEAD_LOCK = lockWith("19.3.3");

/** Plants each case against the fixture and exits non-zero on any wrong verdict. */
function selfTest() {
	const fails = [];
	const expect = (cond, msg) => {
		if (!cond) fails.push(msg);
	};
	const plan = (pkgText, headLock, baseLock = FIXTURE_BASE_LOCK) => planSync({ headPkg: JSON.parse(pkgText), headLock, baseLock });

	// The parser reads quoted, unquoted and ranged keys.
	const parsed = parseLockOverrides(FIXTURE_HEAD_LOCK);
	expect(parsed?.get("@types/react") === "19.3.3", "the quoted key '@types/react' was not read");
	expect(parsed?.get("axios@>=1.0.0 <1.20.0") === "1.20.0", "an unquoted ranged key was not read");
	expect(parsed?.get("@xmldom/xmldom@>=0.7.0 <0.8.15") === "0.8.15", "a quoted ranged key was not read");
	expect(parsed?.size === 5, `the overrides block ran past its end (read ${parsed?.size} keys)`);
	expect(parseLockOverrides("lockfileVersion: '9.0'\n\nimporters:\n") === null, "a lock with no overrides block read as one");
	let threw = false;
	try {
		parseLockOverrides("overrides:\n  react 19.3.1\n");
	} catch {
		threw = true;
	}
	expect(threw, "an unreadable overrides line was skipped instead of failing");

	// #8476: one change, copied from the lock, and only the override moves.
	const good = plan(FIXTURE_PKG, FIXTURE_HEAD_LOCK);
	expect(good.refusals.length === 0, `the #8476 case was refused: ${good.refusals.join("; ")}`);
	expect(JSON.stringify(good.changes) === JSON.stringify([{ key: "@types/react", from: "19.3.0", to: "19.3.3" }]), `the #8476 case planned ${JSON.stringify(good.changes)}`);
	const out = applySync(FIXTURE_PKG, good.changes);
	const outPkg = JSON.parse(out);
	expect(outPkg.pnpm.overrides["@types/react"] === "19.3.3", "the override was not moved");
	expect(outPkg.devDependencies["@types/react"] === "19.3.0", "the same-named devDependency (decoy) was edited");
	expect(out === FIXTURE_PKG.replace('"@types/react": "19.3.0",\n      "@types/react-dom"', '"@types/react": "19.3.3",\n      "@types/react-dom"'), "bytes outside the one value changed");
	expect(plan(out, FIXTURE_HEAD_LOCK).changes.length === 0, "a synced package.json planned another change (not idempotent)");

	// Already in sync: nothing to do.
	const same = plan(FIXTURE_PKG, FIXTURE_BASE_LOCK);
	expect(same.changes.length === 0 && same.refusals.length === 0, "an in-sync PR planned something");

	// The PR moved package.json, not the lock: the lock value is the base's, not Dependabot's choice.
	const pkgMoved = FIXTURE_PKG.replace('"@types/react-dom": "19.3.0"', '"@types/react-dom": "19.9.9"');
	expect(plan(pkgMoved, FIXTURE_BASE_LOCK).refusals.some((r) => r.startsWith("@types/react-dom:")), "a package.json-side change was synced back to the lock's base value");

	// A non-exact lock value is never copied.
	const ranged = FIXTURE_HEAD_LOCK.replace("'@types/react': 19.3.3", "'@types/react': ^19.3.3");
	const rangedPlan = plan(FIXTURE_PKG, ranged);
	expect(rangedPlan.refusals.some((r) => r.includes("not an exact version")) && rangedPlan.changes.length === 0, "a range was copied into the override");

	// Keys are never added or removed, and a refusal blocks every change (no partial sync).
	const added = FIXTURE_HEAD_LOCK.replace("  react: 19.3.1\n", "  react: 19.3.1\n  lodash: 4.17.21\n");
	const addedPlan = plan(FIXTURE_PKG, added);
	expect(addedPlan.refusals.some((r) => r.startsWith("lodash:")), "a lock-only key was not refused");
	expect(addedPlan.changes.length === 0, "a refused plan still carried changes (partial sync)");
	const removed = FIXTURE_HEAD_LOCK.replace("  '@types/react-dom': 19.3.0\n", "");
	expect(plan(FIXTURE_PKG, removed).refusals.some((r) => r.startsWith("@types/react-dom:")), "a root-only key was not refused");

	// The changeset follows check-changeset's own rules.
	const nameOf = (d) => `@repo/${d}`;
	const cs = changesetFor({ files: ["package.json", "pnpm-lock.yaml", "packages/ui/package.json", "apps/docs/package.json"], published: ["ui", "brand"], nameOf, pr: "8476" });
	expect(cs === '---\n"@repo/ui": patch\n---\n\nDependency update from Dependabot (#8476).\n', `the changeset was ${JSON.stringify(cs)}`);
	expect(changesetFor({ files: ["packages/ui/package.json", ".changeset/x.md"], published: ["ui"], nameOf, pr: "1" }) === null, "a changeset was added beside an existing one");
	expect(changesetFor({ files: ["apps/docs/package.json", "pnpm-lock.yaml"], published: ["ui"], nameOf, pr: "1" }) === null, "a changeset was added with no published package touched");

	if (fails.length) {
		console.error(`sync-pnpm-overrides self-test FAILED:\n  - ${fails.join("\n  - ")}`);
		process.exit(1);
	}
	console.log("sync-pnpm-overrides self-test: every planted case judged correctly.");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	if (process.argv.includes("--self-test")) selfTest();
	else main();
}
