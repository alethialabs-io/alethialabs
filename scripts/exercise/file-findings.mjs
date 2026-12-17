#!/usr/bin/env node
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
//
// FROM LEDGER TO BOARD (spec §4.5, ruling D3; seam owned by PX-S1, #9378).
//
//   node scripts/exercise/file-findings.mjs --ledger <file.jsonl> [--file] [--repo o/r] [--private-repo o/r] [--week YYYY-Www]
//   node scripts/exercise/file-findings.mjs --validate <file.jsonl>
//   node scripts/exercise/file-findings.mjs --fingerprint <surface> <title>
//   node scripts/exercise/file-findings.mjs --self-test
//
// Every line of a ledger is one finding (docs/exercise/findings.schema.json). This script:
//
//   * VALIDATES each line against the schema, recomputes its fingerprint and refuses a line whose
//     stated fingerprint disagrees, and refuses a `ref` that is not an entry of the inventory
//     (docs/exercise/inventory.json): a finding about a surface the inventory does not know is a
//     finding nothing can count.
//   * DEDUPES by exact fingerprint over `gh issue list --label qa:exercise --state all --json …`
//     (never `--search`, whose index lags and whose ranking drops rows), reading the marker
//     `<!-- px-fingerprint: … -->` every issue it files carries. One fingerprint, one issue, ever.
//   * FILES `sev:1` and `sev:2` at once, one issue each, titled `[px] <ref>: <symptom>`, labelled
//     `qa:exercise`, the severity, `bug` and the finding's `wave` label; and batches `sev:3`/`sev:4`
//     into ONE weekly digest issue, `[px] digest <ISO week>`, extended in place as the week goes on.
//
// SECURITY FINDINGS NEVER TOUCH THE PUBLIC REPOSITORY. This repository is public, and a
// vulnerability described in a public issue, a public ledger or a public CI log is a disclosure.
// So, mechanically and not by convention:
//
//   * a ledger that lives inside this checkout and holds a `security: true` line is REFUSED as a
//     whole, before anything is filed, and the refusal prints only the line's id;
//   * a security finding is filed only to `--private-repo` (default alethialabs-io/harness), which
//     must read PRIVATE from `gh repo view` at the moment of filing, or nothing is filed;
//   * nothing this script prints names a security finding's title, ref, repro or evidence — only
//     its id and the issue number it became — because its output lands in CI logs.
//
// Without --file it is a dry run: it validates, dedupes against the live board (read-only), and
// prints the plan. With --file it creates labels it needs, issues and the digest.
//
// Do NOT pipe it: a pipe reports the exit code of its last command.

import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { assertSupported, validate } from "./lib/json-schema.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
export const SCHEMA_PATH = "docs/exercise/findings.schema.json";
const INVENTORY_PATH = "docs/exercise/inventory.json";
export const MARKER = (fp) => `<!-- px-fingerprint: ${fp} -->`;
const LABEL = "qa:exercise";
const DEFAULT_PRIVATE_REPO = "alethialabs-io/harness";
const LABEL_COLORS = { [LABEL]: "5319e7", bug: "d73a4a", security: "b60205", "sev:1": "b60205", "sev:2": "d93f0b", "sev:3": "fbca04", "sev:4": "c5def5" };

// ── fingerprints ───────────────────────────────────────────────────────────────────────────

/**
 * The symptom with everything run-specific taken out: case, ids, numbers, quotes and spacing.
 * Two runs that saw the same defect on different data must produce the same string.
 * @param {string} title
 * @returns {string}
 */
export function normaliseSymptom(title) {
	return title
		.toLowerCase()
		.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "#")
		.replace(/\b[0-9a-f]{8,}\b/g, "#")
		.replace(/\d+(?:\.\d+)?/g, "#")
		.replace(/[‘’“”"'`]/g, "")
		.replace(/\s+/g, " ")
		.trim()
		.replace(/[.!:;,]+$/, "");
}

/**
 * The fingerprint of a finding: the surface KIND plus the normalised symptom, so one broken
 * control on ten routes (ten refs) is one fingerprint and one issue naming ten refs.
 * @param {string} surface
 * @param {string} title
 * @returns {string} 24 lowercase hex digits
 */
export function fingerprint(surface, title) {
	return createHash("sha256").update(`${surface}\n${normaliseSymptom(title)}`).digest("hex").slice(0, 24);
}

// ── validation ─────────────────────────────────────────────────────────────────────────────

/**
 * The refs the inventory knows, per surface.
 * @param {Record<string, any>} inv
 * @returns {Record<string, Set<string>>}
 */
export function inventoryRefs(inv) {
	return {
		route: new Set([...(inv.console_routes ?? []).map((r) => r.route), ...(inv.api_routes ?? []).map((r) => r.route)]),
		command: new Set((inv.cli?.commands ?? []).map((c) => c.path)),
		tool: new Set([...(inv.mcp_remote ?? []).map((t) => t.name), ...(inv.mcp_local?.tools ?? []).map((t) => t.name)]),
		flow: new Set((inv.github_flows ?? []).map((f) => f.id)),
		machine: new Set((inv.state_machines ?? []).map((m) => m.enum)),
		shape: new Set((inv.catalog?.cells ?? []).map((c) => `${c.cloud}/${c.source}/${c.placement}/${c.management}`)),
	};
}

/**
 * Parse and validate a ledger. Errors never quote a security finding's content.
 * @param {string} text JSON Lines
 * @param {Record<string, any>} schema
 * @param {Record<string, Set<string>>} refs
 * @returns {{findings: Array<Record<string, any>>, errors: string[]}}
 */
export function readLedger(text, schema, refs) {
	const findings = [];
	const errors = [];
	const ids = new Set();
	text.split("\n").forEach((line, i) => {
		if (line.trim() === "") return;
		const where = `line ${i + 1}`;
		let f;
		try {
			f = JSON.parse(line);
		} catch {
			errors.push(`${where}: not JSON`);
			return;
		}
		const secret = f?.security === true;
		const id = typeof f?.id === "string" ? f.id : where;
		const problems = validate(schema, f);
		if (problems.length > 0) {
			errors.push(...(secret ? [`${id}: fails the schema (${problems.length} problem(s); details withheld: security finding)`] : problems.map((p) => `${id}: ${p}`)));
			return;
		}
		if (ids.has(f.id)) errors.push(`${id}: duplicate id`);
		ids.add(f.id);
		const want = fingerprint(f.surface, f.title);
		if (f.fingerprint !== want) errors.push(`${id}: fingerprint ${f.fingerprint} is not the one its surface and title give (${secret ? "withheld" : want})`);
		const known = refs[f.surface];
		const command = (r) => (f.surface === "command" ? r.replace(/^alethia /, "") : r);
		for (const r of [f.ref, ...(f.also_refs ?? [])]) {
			if (!known?.has(command(r))) errors.push(`${id}: ${secret ? "a ref" : `ref ${r}`} is not a ${f.surface} in ${INVENTORY_PATH}`);
		}
		findings.push(f);
	});
	return { findings, errors };
}

/**
 * Whether `file` lies inside the public checkout (this repository's work tree).
 * @param {string} file
 * @param {string} root
 * @returns {boolean}
 */
export function insidePublicTree(file, root) {
	const rel = path.relative(root, path.resolve(file));
	return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

// ── planning ───────────────────────────────────────────────────────────────────────────────

/**
 * ISO 8601 week of a date, as YYYY-Www.
 * @param {Date} d
 * @returns {string}
 */
export function isoWeek(d) {
	const t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
	const day = t.getUTCDay() || 7;
	t.setUTCDate(t.getUTCDate() + 4 - day);
	const year = t.getUTCFullYear();
	const week = Math.ceil(((t.getTime() - Date.UTC(year, 0, 1)) / 86400000 + 1) / 7);
	return `${year}-W${String(week).padStart(2, "0")}`;
}

/**
 * The issue title of a finding.
 * @param {Record<string, any>} f
 * @returns {string}
 */
export function issueTitle(f) {
	const more = (f.also_refs ?? []).length;
	return `[px] ${f.ref}${more > 0 ? ` (+${more})` : ""}: ${f.title}`.slice(0, 250);
}

/**
 * The body of a finding's own issue.
 * @param {Record<string, any>} f
 * @returns {string}
 */
export function issueBody(f) {
	const refs = [f.ref, ...(f.also_refs ?? [])].map((r) => `\`${r}\``).join(", ");
	return [
		MARKER(f.fingerprint),
		`**${f.severity}** · ${f.surface} ${refs} · charter ${f.charter} · run \`${f.run_id}\` · finding \`${f.id}\``,
		"",
		"### Repro",
		...f.repro.map((s, i) => `${i + 1}. ${s}`),
		"",
		"### Evidence",
		...(f.evidence.length > 0 ? f.evidence.map((e) => `- ${e}`) : ["- none recorded"]),
		"",
		"Filed by `scripts/exercise/file-findings.mjs`. Close it with the PR that adds the deterministic test that would have caught it (product-exercise spec §4.5).",
		"",
	].join("\n");
}

/**
 * One digest line.
 * @param {Record<string, any>} f
 * @returns {string}
 */
function digestLine(f) {
	return `- ${MARKER(f.fingerprint)} **${f.severity}** ${f.surface} \`${f.ref}\`${(f.also_refs ?? []).length > 0 ? ` (+${f.also_refs.length})` : ""}: ${f.title} · run \`${f.run_id}\` · finding \`${f.id}\``;
}

/**
 * @typedef {object} Plan
 * @property {Array<{finding: Record<string, any>, repo: string, title: string, body: string, labels: string[]}>} create
 * @property {{repo: string, title: string, number: number|null, body: string, labels: string[], added: number}|null} digest
 * @property {Array<{finding: Record<string, any>, issue: string}>} known  already filed (same fingerprint)
 */

/**
 * Decide what to file. Pure: the existing issues are an input.
 * @param {Array<Record<string, any>>} findings
 * @param {{publicRepo: string, privateRepo: string, week: string,
 *          existing: Record<string, Array<{number: number, title: string, body: string}>>}} ctx
 *        existing issues labelled qa:exercise, per repo
 * @returns {Plan}
 */
export function plan(findings, ctx) {
	/** @type {Plan} */
	const out = { create: [], digest: null, known: [] };
	const seen = (repo, fp) => (ctx.existing[repo] ?? []).find((i) => i.body.includes(MARKER(fp)));
	const digestTitle = `[px] digest ${ctx.week}`;
	const digestLines = [];
	const digestSev = new Set();
	const fresh = new Set();
	for (const f of findings) {
		if (f.status !== "open") continue;
		const repo = f.security ? ctx.privateRepo : ctx.publicRepo;
		const hit = seen(repo, f.fingerprint);
		if (hit) {
			out.known.push({ finding: f, issue: `${repo}#${hit.number}` });
			continue;
		}
		if (fresh.has(`${repo}\u0000${f.fingerprint}`)) continue;
		fresh.add(`${repo}\u0000${f.fingerprint}`);
		const labels = [LABEL, f.severity, "bug", ...(f.security ? ["security"] : []), ...(f.wave ? [f.wave] : [])];
		if (f.security || f.severity === "sev:1" || f.severity === "sev:2") {
			out.create.push({ finding: f, repo, title: issueTitle(f), body: issueBody(f), labels });
		} else {
			digestLines.push(digestLine(f));
			digestSev.add(f.severity);
		}
	}
	if (digestLines.length > 0) {
		const existing = (ctx.existing[ctx.publicRepo] ?? []).find((i) => i.title === digestTitle);
		const head = existing?.body.replace(/\n+$/, "") ?? [`Findings of severity sev:3 and sev:4 for ${ctx.week}, batched (product-exercise spec §4.5, ruling D3). Filed by \`scripts/exercise/file-findings.mjs\`.`, ""].join("\n");
		out.digest = {
			repo: ctx.publicRepo,
			title: digestTitle,
			number: existing?.number ?? null,
			body: `${head}\n${digestLines.join("\n")}\n`,
			labels: [LABEL, ...[...digestSev].sort()],
			added: digestLines.length,
		};
	}
	return out;
}

// ── gh ─────────────────────────────────────────────────────────────────────────────────────

/** @typedef {(args: string[]) => string} Gh */

/** @type {Gh} */
const realGh = (args) => execFileSync("gh", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });

/**
 * Every qa:exercise issue of a repo, open or closed.
 * @param {Gh} gh
 * @param {string} repo
 * @returns {Array<{number: number, title: string, body: string}>}
 */
export function listExisting(gh, repo) {
	return JSON.parse(gh(["issue", "list", "-R", repo, "--label", LABEL, "--state", "all", "--limit", "1000", "--json", "number,title,body"]));
}

/**
 * Carry out a plan. Returns lines safe to print (no security content).
 * @param {Gh} gh
 * @param {Plan} p
 * @param {string} privateRepo
 * @returns {string[]}
 */
export function execute(gh, p, privateRepo) {
	const lines = [];
	const dir = mkdtempSync(path.join(tmpdir(), "px-findings-"));
	try {
		const needed = new Map();
		for (const c of p.create) needed.set(c.repo, new Set([...(needed.get(c.repo) ?? []), ...c.labels]));
		if (p.digest) needed.set(p.digest.repo, new Set([...(needed.get(p.digest.repo) ?? []), ...p.digest.labels]));
		if (p.create.some((c) => c.repo === privateRepo)) {
			const vis = JSON.parse(gh(["repo", "view", privateRepo, "--json", "visibility"])).visibility;
			if (vis !== "PRIVATE") throw new Error(`${privateRepo} reads ${vis}, not PRIVATE: no security finding is filed`);
		}
		for (const [repo, labels] of needed) {
			const have = new Set(JSON.parse(gh(["label", "list", "-R", repo, "--limit", "1000", "--json", "name"])).map((l) => l.name));
			for (const l of labels) {
				if (have.has(l)) continue;
				gh(["label", "create", l, "-R", repo, "--color", LABEL_COLORS[l] ?? "ededed", "--description", "product exercise (docs/exercise/README.md)"]);
			}
		}
		p.create.forEach((c, i) => {
			const file = path.join(dir, `body-${i}.md`);
			writeFileSync(file, c.body);
			const url = gh(["issue", "create", "-R", c.repo, "--title", c.title, "--body-file", file, ...c.labels.flatMap((l) => ["--label", l])]).trim();
			lines.push(c.finding.security ? `filed security finding ${c.finding.id} privately: ${url}` : `filed ${c.finding.id}: ${url}`);
		});
		if (p.digest) {
			const file = path.join(dir, "digest.md");
			writeFileSync(file, p.digest.body);
			if (p.digest.number === null) {
				const url = gh(["issue", "create", "-R", p.digest.repo, "--title", p.digest.title, "--body-file", file, ...p.digest.labels.flatMap((l) => ["--label", l])]).trim();
				lines.push(`opened the digest ${url} with ${p.digest.added} finding(s)`);
			} else {
				gh(["issue", "edit", String(p.digest.number), "-R", p.digest.repo, "--body-file", file, ...p.digest.labels.flatMap((l) => ["--add-label", l])]);
				lines.push(`extended the digest #${p.digest.number} by ${p.digest.added} finding(s)`);
			}
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
	return lines;
}

/**
 * The plan as lines safe to print.
 * @param {Plan} p
 * @returns {string[]}
 */
export function describePlan(p) {
	const lines = [];
	for (const k of p.known) lines.push(`already filed: ${k.finding.id} → ${k.finding.security ? "(private issue)" : k.issue}`);
	for (const c of p.create) lines.push(c.finding.security ? `would file security finding ${c.finding.id} to the private repository` : `would file ${c.finding.id} to ${c.repo}: ${c.title} [${c.labels.join(", ")}]`);
	if (p.digest) lines.push(`would ${p.digest.number === null ? "open" : `extend #${p.digest.number},`} ${p.digest.title} with ${p.digest.added} finding(s)`);
	if (lines.length === 0) lines.push("nothing to file");
	return lines;
}

// ── self-test ──────────────────────────────────────────────────────────────────────────────

/** @returns {number} */
function selfTest() {
	let failed = 0;
	const ok = (label, pass, detail = "") => {
		console.log(`${pass ? "PASS" : "FAIL"} - ${label}${pass || detail === "" ? "" : `\n       ${detail}`}`);
		if (!pass) failed++;
	};
	const schema = JSON.parse(readFileSync(path.join(ROOT, SCHEMA_PATH), "utf8"));
	let supported = true;
	try {
		assertSupported(schema);
	} catch {
		supported = false;
	}
	ok("the committed schema uses only keywords the validator enforces", supported);
	let caught = false;
	try {
		assertSupported({ type: "object", properties: { a: { type: "string", format: "email" } } });
	} catch {
		caught = true;
	}
	ok("a keyword the validator does not enforce is refused, not skipped", caught);

	const refs = inventoryRefs({
		console_routes: [{ route: "/[org]/projects" }, { route: "/[org]/jobs" }],
		cli: { commands: [{ path: "project create" }] },
		mcp_remote: [{ name: "plan" }],
		github_flows: [{ id: "pr-plan" }],
		state_machines: [{ enum: "provision_job_status" }],
		catalog: { cells: [{ cloud: "aws", source: "standard", placement: "dedicated", management: "ui" }] },
	});
	const make = (over = {}) => {
		const f = {
			schema: "product-exercise-finding/v1",
			id: "px-1",
			run_id: "run-2026-12-16",
			charter: "C6",
			surface: "route",
			ref: "/[org]/projects",
			title: "Clearing the last facet leaves the list empty",
			severity: "sev:2",
			repro: ["open the list", "pick a facet", "clear it"],
			evidence: ["screenshot.png"],
			status: "open",
			security: false,
			...over,
		};
		return { ...f, fingerprint: over.fingerprint ?? fingerprint(f.surface, f.title) };
	};
	const ledger = (...fs) => fs.map((f) => JSON.stringify(f)).join("\n");

	let r = readLedger(ledger(make()), schema, refs);
	ok("a well-formed finding validates", r.errors.length === 0 && r.findings.length === 1, r.errors.join("; "));
	r = readLedger(ledger(make({ severity: "sev:5" })), schema, refs);
	ok("a severity outside sev:1..4 is refused", r.errors.some((e) => e.includes("severity")));
	r = readLedger(ledger({ ...make(), extra: 1 }), schema, refs);
	ok("an unknown property is refused", r.errors.some((e) => e.includes("unknown property extra")));
	r = readLedger(ledger({ ...make(), security: undefined }), schema, refs);
	ok("a finding that does not say whether it is a security finding is refused", r.errors.some((e) => e.includes("security is required")));
	r = readLedger(ledger(make({ fingerprint: "0".repeat(24) })), schema, refs);
	ok("a fingerprint that does not match surface + title is refused", r.errors.some((e) => e.includes("fingerprint")));
	r = readLedger(ledger(make({ ref: "/nowhere" })), schema, refs);
	ok("a ref the inventory does not know is refused", r.errors.some((e) => e.includes("/nowhere")));
	r = readLedger(ledger(make({ surface: "command", ref: "alethia project create", title: "Exit code is 1 on a missing project" })), schema, refs);
	ok("a command ref may carry the program name", r.errors.length === 0, r.errors.join("; "));
	r = readLedger(ledger(make(), make()), schema, refs);
	ok("a duplicate id is refused", r.errors.some((e) => e.includes("duplicate id")));
	r = readLedger(ledger(make({ security: true, ref: "/secret-place", title: "Token leaks in the response body" })), schema, refs);
	ok("an error about a security finding never quotes its ref or title", r.errors.length > 0 && r.errors.every((e) => !e.includes("secret-place") && !e.includes("Token leaks")));
	r = readLedger("{not json", schema, refs);
	ok("a line that is not JSON is refused", r.errors.length === 1);

	ok("the symptom normalises ids, numbers, quotes and case", normaliseSymptom("Job 3f2a9c1e0b failed after 12.5 s on 'Prod'.") === "job # failed after # s on prod");
	ok("one symptom on two refs is one fingerprint", fingerprint("route", "Export button does nothing") === fingerprint("route", "export button does nothing."));
	ok("the same symptom on another surface kind is another fingerprint", fingerprint("route", "x does nothing") !== fingerprint("tool", "x does nothing"));
	ok("ISO weeks are ISO (2026-12-16 is W51; 2027-01-01 is 2026-W53)", isoWeek(new Date("2026-12-16T12:00:00Z")) === "2026-W51" && isoWeek(new Date("2027-01-01T12:00:00Z")) === "2026-W53");

	const ctx = { publicRepo: "o/public", privateRepo: "o/private", week: "2026-W51", existing: { "o/public": [], "o/private": [] } };
	const sev2 = make();
	const sev3 = make({ id: "px-2", severity: "sev:3", title: "The empty state says nothing to do", ref: "/[org]/jobs" });
	const sec = make({ id: "px-3", security: true, severity: "sev:1", title: "Another org's project is readable" });
	let p = plan([sev2, sev3, sec], ctx);
	ok("sev:2 is filed at once to the public repo", p.create.some((c) => c.finding.id === "px-1" && c.repo === "o/public" && c.labels.includes("sev:2") && c.labels.includes("qa:exercise") && c.labels.includes("bug")));
	ok("sev:3 goes to the weekly digest, not its own issue", !p.create.some((c) => c.finding.id === "px-2") && p.digest?.title === "[px] digest 2026-W51" && p.digest.body.includes(MARKER(sev3.fingerprint)));
	ok("a security finding goes to the private repo only", p.create.filter((c) => c.finding.id === "px-3").every((c) => c.repo === "o/private") && !(p.digest?.body ?? "").includes(sec.fingerprint));
	ok("the issue title is [px] <ref>: <symptom>", p.create.find((c) => c.finding.id === "px-1")?.title === "[px] /[org]/projects: Clearing the last facet leaves the list empty");
	ok("the issue body carries the fingerprint marker", p.create.every((c) => c.body.startsWith(MARKER(c.finding.fingerprint))));
	ok("the printed plan never names a security finding's content", describePlan(p).every((l) => !l.includes("Another org")));
	p = plan([make({ wave: "wave:beta-exercise" })], ctx);
	ok("the owning wave's label is added", p.create[0].labels.includes("wave:beta-exercise"));

	const filed = { ...ctx, existing: { "o/public": [{ number: 7, title: "[px] x", body: `${MARKER(sev2.fingerprint)}\n…` }], "o/private": [] } };
	p = plan([sev2, make({ id: "px-9", ref: "/[org]/jobs" })], filed);
	ok("a fingerprint already on the board (open or closed) is not filed again", p.create.length === 0 && p.known.length === 2 && p.known[0].issue === "o/public#7");
	p = plan([make({ id: "a" }), make({ id: "b" })], ctx);
	ok("two findings with one fingerprint in one ledger file one issue", p.create.length === 1);
	p = plan([make({ status: "fixed" })], ctx);
	ok("a finding that is not open is not filed", p.create.length === 0 && p.digest === null);
	const withDigest = { ...ctx, existing: { "o/public": [{ number: 9, title: "[px] digest 2026-W51", body: "head\n- old line\n" }], "o/private": [] } };
	p = plan([sev3], withDigest);
	ok("an existing digest is extended in place, its lines kept", p.digest?.number === 9 && p.digest.body.startsWith("head\n- old line\n") && p.digest.body.includes(sev3.fingerprint));

	/** @type {string[][]} */
	const calls = [];
	const fakeGh = (vis) => (args) => {
		calls.push(args);
		if (args[0] === "repo") return JSON.stringify({ visibility: vis });
		if (args[0] === "label" && args[1] === "list") return JSON.stringify([{ name: "bug" }]);
		if (args[0] === "issue" && args[1] === "create") return "https://github.com/o/r/issues/1\n";
		return "";
	};
	const p2 = plan([sev2, sec, sev3], ctx);
	const out = execute(fakeGh("PRIVATE"), p2, "o/private");
	ok("filing creates the missing labels, the issues and the digest", calls.some((c) => c[0] === "label" && c[1] === "create" && c[2] === "qa:exercise") && calls.filter((c) => c[0] === "issue" && c[1] === "create").length === 3);
	ok("filing uses --body-file, never --body", calls.filter((c) => c[0] === "issue").every((c) => c.includes("--body-file") && !c.includes("--body")));
	ok("what filing prints never names a security finding's content", out.every((l) => !l.includes("Another org")));
	calls.length = 0;
	let refused = false;
	try {
		execute(fakeGh("PUBLIC"), p2, "o/private");
	} catch {
		refused = true;
	}
	ok("a private repo that reads PUBLIC refuses before anything is filed", refused && !calls.some((c) => c[0] === "issue"));
	ok("a ledger inside this checkout is inside the public tree", insidePublicTree(path.join(ROOT, "docs/qa/x.jsonl"), ROOT) && !insidePublicTree(path.join(ROOT, "..", "harness", "x.jsonl"), ROOT));
	console.log(failed === 0 ? "\nself-test: all passed" : `\nself-test: ${failed} FAILED`);
	return failed === 0 ? 0 : 1;
}

// ── entry ──────────────────────────────────────────────────────────────────────────────────

const USAGE = [
	"Usage: node scripts/exercise/file-findings.mjs --ledger <file.jsonl> [--file] [--repo o/r] [--private-repo o/r] [--week YYYY-Www]",
	"       node scripts/exercise/file-findings.mjs --validate <file.jsonl>",
	"       node scripts/exercise/file-findings.mjs --fingerprint <surface> <title>",
	"       node scripts/exercise/file-findings.mjs --self-test",
].join("\n");

/**
 * The value after a flag, or undefined.
 * @param {string[]} argv
 * @param {string} flag
 * @returns {string|undefined}
 */
function opt(argv, flag) {
	const i = argv.indexOf(flag);
	return i === -1 ? undefined : argv[i + 1];
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
	const argv = process.argv.slice(2);
	const mode = argv[0];
	try {
		if (mode === "--self-test") process.exit(selfTest());
		if (mode === "--fingerprint") {
			if (argv.length !== 3) throw new Error("--fingerprint takes <surface> <title>");
			console.log(fingerprint(argv[1], argv[2]));
			process.exit(0);
		}
		if (mode !== "--ledger" && mode !== "--validate") {
			console.error(USAGE);
			process.exit(2);
		}
		const file = argv[1];
		if (file === undefined) throw new Error(`${mode} needs a ledger file`);
		const schema = JSON.parse(readFileSync(path.join(ROOT, SCHEMA_PATH), "utf8"));
		assertSupported(schema);
		const inv = JSON.parse(readFileSync(path.join(ROOT, INVENTORY_PATH), "utf8"));
		const { findings, errors } = readLedger(readFileSync(file, "utf8"), schema, inventoryRefs(inv));
		const secrets = findings.filter((f) => f.security === true);
		if (secrets.length > 0 && insidePublicTree(file, ROOT)) {
			console.error(`REFUSED: ${file} is inside this public repository and holds ${secrets.length} security finding(s) (${secrets.map((f) => f.id).join(", ")}). Move them to the private harness ledger and remove them from this file and its history; nothing was filed.`);
			process.exit(1);
		}
		if (errors.length > 0) {
			console.error(`${file}: ${errors.length} problem(s):`);
			for (const e of errors) console.error(`  - ${e}`);
			process.exit(1);
		}
		if (mode === "--validate") {
			console.log(`${file}: ${findings.length} finding(s) valid`);
			process.exit(0);
		}
		const publicRepo = opt(argv, "--repo") ?? JSON.parse(realGh(["repo", "view", "--json", "nameWithOwner"])).nameWithOwner;
		const privateRepo = opt(argv, "--private-repo") ?? DEFAULT_PRIVATE_REPO;
		if (publicRepo === privateRepo) throw new Error("--repo and --private-repo must differ");
		const existing = { [publicRepo]: listExisting(realGh, publicRepo) };
		if (secrets.length > 0) existing[privateRepo] = listExisting(realGh, privateRepo);
		const p = plan(findings, { publicRepo, privateRepo, week: opt(argv, "--week") ?? isoWeek(new Date()), existing });
		const lines = argv.includes("--file") ? execute(realGh, p, privateRepo) : describePlan(p);
		for (const l of lines) console.log(l);
		if (!argv.includes("--file")) console.log("(dry run: pass --file to file)");
	} catch (err) {
		console.error(`file-findings: ${/** @type {Error} */ (err).message}`);
		process.exit(1);
	}
}
