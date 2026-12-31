// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
//
// The delivery boundary (GP-X-15, A-70): no delivery engine's types, packages, API groups or vocabulary
// appear above the adapter. Everything above it — the contract, the agent protocol, the conformance
// suite, the fake engine, the Deployments tables and queries, the CLI deploy commands, the deployment
// MCP tools, the API routes and the Deployments page — speaks packages/core/delivery/contract only, so
// a second engine is a new adapter directory and nothing else changes.
//
// WHAT IS READ. Every .go/.ts/.tsx/.js/.mjs/.cjs file under the NEUTRAL paths below, except under an
// ADAPTER directory. Comments are stripped first (a doc comment may say which engine an example comes
// from); string literals are KEPT, because an engine's API group, kind or column name in a string is
// exactly how code "reads an engine's CRDs" without importing anything.
//
// WHAT FAILS. A word of an identifier or string that names an engine: `argo`, `argocd`, `argoproj`,
// `flux`, `fluxcd`, and the engine-specific kinds `AppProject` / `ApplicationSet` in any spelling
// (camelCase, snake_case, kebab-case, SCREAMING_CASE, run together). Words are split the way an
// identifier is read — `isArgoApp` is "is argo app", `ARGOCD_TOKEN` is "argocd token" — so `cargo` and
// `embargo` do not match and no spelling of the engine's name gets past.
//
// WHAT DOES NOT FAIL, deliberately: the adapter directories (that is where the engine lives); files
// outside the neutral paths (the provisioner installs the engine and must name it); non-code files; and
// comments. Engine display names reach the console as data (contract.EngineInfo.DisplayName), never as a
// literal in a neutral file.
//
// THE CHECK PROVES IT CAN FAIL every time it runs: before scanning the repository it plants each
// violation it claims to catch (in memory and as files in a temporary tree) and reports a finding if
// any planted violation passes. `node scripts/beta-checks/delivery-boundary.mjs --self-test` runs only
// that half.

import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const title = "No delivery-engine type, import, API group or vocabulary above the adapter (GP-X-15)";

/** Paths above the adapter: a trailing slash is a directory tree, otherwise one file. */
export const NEUTRAL = [
	"packages/core/delivery/",
	"apps/console/lib/delivery/",
	"apps/console/lib/deployments/",
	"apps/console/lib/queries/deployments/",
	"apps/console/lib/db/schema/deployments.ts",
	"apps/console/types/jsonb/deployments.types.ts",
	"apps/console/lib/ai/mcp/domains/deployments/",
	"apps/console/app/api/v1/deployments/",
	"apps/console/components/deployments/",
	"apps/console/app/(private)/[org]/[project]/deployments/",
	"apps/cli/cmd/deploy_list.go",
	"apps/cli/cmd/deploy_get.go",
	"apps/cli/cmd/deploy_history.go",
	"apps/cli/cmd/deploy_diff.go",
	"apps/cli/cmd/deploy_rollback.go",
	"apps/cli/cmd/deploy_restart.go",
];

/** Adapter directories: the only places under a neutral tree that may name an engine. Adding an engine
 * adds its adapter directory here, in the same PR as the adapter. */
export const ADAPTERS = ["packages/core/delivery/argocd/"];

/** The directory the check refuses to call measured if it read no file there. */
const MUST_READ = "packages/core/delivery/contract/";

const CODE_EXT = /\.(go|ts|tsx|js|mjs|cjs)$/;

/** Single words that name an engine. */
const ENGINE_WORDS = new Set(["argo", "argocd", "argoproj", "flux", "fluxcd"]);
/** Word pairs that name an engine-specific kind when adjacent. */
const ENGINE_PAIRS = [
	["app", "project"],
	["application", "set"],
	["argo", "cd"],
	["flux", "cd"],
];
/** The same kinds written run together. */
const ENGINE_JOINED = new Set(["appproject", "applicationset"]);

/**
 * Classifies a repo-relative path (forward slashes): "neutral", "adapter" or "outside".
 * @param {string} rel
 * @returns {"neutral" | "adapter" | "outside"}
 */
export function classify(rel) {
	if (ADAPTERS.some((a) => rel.startsWith(a))) return "adapter";
	if (NEUTRAL.some((n) => (n.endsWith("/") ? rel.startsWith(n) : rel === n))) return "neutral";
	return "outside";
}

/**
 * Removes // and block comments, keeping string literals and every newline (so line numbers hold).
 * Handles "…", '…' and `…` strings with backslash escapes; Go raw strings are backtick strings.
 * @param {string} src
 * @returns {string}
 */
export function stripComments(src) {
	let out = "";
	let i = 0;
	const n = src.length;
	while (i < n) {
		const c = src[i];
		const next = src[i + 1];
		if (c === "/" && next === "/") {
			while (i < n && src[i] !== "\n") i++;
			continue;
		}
		if (c === "/" && next === "*") {
			i += 2;
			while (i < n && !(src[i] === "*" && src[i + 1] === "/")) {
				if (src[i] === "\n") out += "\n";
				i++;
			}
			i += 2;
			continue;
		}
		if (c === '"' || c === "'" || c === "`") {
			const quote = c;
			out += c;
			i++;
			while (i < n && src[i] !== quote) {
				if (src[i] === "\\" && quote !== "`" && i + 1 < n) {
					out += src[i] + src[i + 1];
					i += 2;
					continue;
				}
				if (src[i] === "\n" && quote !== "`") break;
				out += src[i];
				i++;
			}
			if (i < n) out += src[i];
			i++;
			continue;
		}
		out += c;
		i++;
	}
	return out;
}

/**
 * Splits a token the way an identifier is read: on _ - . / and digits, and on camelCase boundaries,
 * lower-cased. "ArgoCDApp" → ["argo","cd","app"]; "ARGOCD_TOKEN" → ["argocd","token"].
 * @param {string} token
 * @returns {string[]}
 */
export function words(token) {
	return token
		.split(/[^A-Za-z]+/)
		.flatMap((part) => part.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2").split(" "))
		.filter(Boolean)
		.map((w) => w.toLowerCase());
}

/**
 * Finds every engine term in one file's source.
 * @param {string} src
 * @returns {Array<{line: number, term: string, text: string}>}
 */
export function scanSource(src) {
	const hits = [];
	const lines = stripComments(src).split("\n");
	lines.forEach((text, idx) => {
		for (const m of text.matchAll(/[A-Za-z0-9_.\-/]+/g)) {
			const ws = words(m[0]);
			const joined = m[0].toLowerCase().replace(/[^a-z]/g, "");
			let term = ws.find((w) => ENGINE_WORDS.has(w) || ENGINE_JOINED.has(w));
			if (!term) {
				for (let k = 0; k + 1 < ws.length && !term; k++) {
					if (ENGINE_PAIRS.some(([a, b]) => ws[k] === a && ws[k + 1] === b)) term = `${ws[k]} ${ws[k + 1]}`;
				}
			}
			if (!term && (joined.includes("argoproj") || joined.includes("fluxcd"))) term = m[0];
			if (term) hits.push({ line: idx + 1, term, text: m[0] });
		}
	});
	return hits;
}

/**
 * Lists the code files under one neutral path that exist in root.
 * @param {string} root
 * @param {string} neutral
 * @returns {string[]} repo-relative paths with forward slashes
 */
function filesUnder(root, neutral) {
	const abs = join(root, neutral);
	if (!existsSync(abs)) return [];
	if (!neutral.endsWith("/")) return CODE_EXT.test(neutral) && statSync(abs).isFile() ? [neutral] : [];
	const out = [];
	const walk = (dir) => {
		for (const ent of readdirSync(dir, { withFileTypes: true })) {
			if (ent.name === "node_modules" || ent.name === ".next") continue;
			const p = join(dir, ent.name);
			if (ent.isDirectory()) walk(p);
			else if (CODE_EXT.test(ent.name)) out.push(relative(root, p).split(sep).join("/"));
		}
	};
	walk(abs);
	return out;
}

/**
 * Scans the repository at root and returns its findings.
 * @param {string} root
 * @returns {string[]}
 */
export function scanRepo(root) {
	const findings = [];
	let read = 0;
	let readMust = 0;
	const seen = new Set();
	for (const neutral of NEUTRAL) {
		for (const rel of filesUnder(root, neutral)) {
			if (seen.has(rel) || classify(rel) !== "neutral") continue;
			seen.add(rel);
			read++;
			if (rel.startsWith(MUST_READ)) readMust++;
			for (const h of scanSource(readFileSync(join(root, rel), "utf8"))) {
				findings.push(
					`${rel}:${h.line}: "${h.text}" names a delivery engine (${h.term}) above the adapter — reach the engine only through packages/core/delivery/contract (GP-X-15)`,
				);
			}
		}
	}
	if (readMust === 0) {
		findings.push(`read no code file under ${MUST_READ}: the check measured nothing, which is not a pass`);
	}
	if (read === 0) findings.push("read no code file under any neutral path");
	return findings;
}

/** Planted sources that must each be caught, and clean ones that must each pass. */
const MUTANTS = [
	["Go import of an engine module", 'package x\nimport "github.com/argoproj/argo-cd/v3/pkg/apis/application/v1alpha1"\n'],
	["Go import of the legacy engine package", 'package x\nimport "github.com/alethialabs-io/alethialabs/packages/core/argocd"\n'],
	["Go import of the adapter itself", 'package x\nimport _ "github.com/alethialabs-io/alethialabs/packages/core/delivery/argocd"\n'],
	["an engine API group in a string", 'package x\nconst gvr = "applications.argoproj.io"\n'],
	["an engine type name", "package x\ntype ArgoApplication struct{}\n"],
	["a camelCase identifier", "package x\nvar isArgoManaged = true\n"],
	["a SCREAMING_CASE constant", 'package x\nconst ARGOCD_NAMESPACE = "x"\n'],
	["an engine-specific kind", 'package x\nconst k = "AppProject"\n'],
	["a snake_case column", 'export const deployments = pgTable("deployments", { appProject: text("app_project") });\n'],
	["an ApplicationSet in kebab case", 'const kind = "application-set";\n'],
	["a TS import of an engine module", 'import { Application } from "@argoproj/client";\n'],
	["a TS import from an engine directory", 'import { read } from "@/lib/argocd/read";\n'],
	["a second engine's name", 'const engine = "flux";\n'],
	["a second engine's API group", 'const g = "kustomize.toolkit.fluxcd.io";\n'],
	["an engine name in a JSX literal", "export const X = () => <span>Delivered by Argo CD</span>;\n"],
];
const CLEAN = [
	["an engine named in comments only", "package x\n// Like an Argo CD Application or a Flux Kustomization.\n/* argoproj.io */\nconst unit = 1\n"],
	["words that contain the letters", 'const cargo = "embargo"; const influx = 1; const fluxion = 2;\n'],
	["a URL in a comment after code", 'const a = 1; // https://argo-cd.readthedocs.io\n'],
	["an escaped quote before a comment", 'const s = "a\\"b"; // argocd\n'],
];

/**
 * Plants every violation and every clean source, in memory and on disk, and returns a finding for each
 * planted violation that passed and each clean source that failed.
 * @returns {string[]}
 */
export function selfTest() {
	const problems = [];
	for (const [name, src] of MUTANTS) {
		if (scanSource(src).length === 0) problems.push(`self-test: ${name} was not caught`);
	}
	for (const [name, src] of CLEAN) {
		const hits = scanSource(src);
		if (hits.length > 0) problems.push(`self-test: ${name} was flagged (${hits.map((h) => h.text).join(", ")})`);
	}
	const want = { "packages/core/delivery/contract/a.go": "neutral", "packages/core/delivery/argocd/a.go": "adapter", "packages/core/delivery/argocdx/a.go": "neutral", "packages/core/argocd/a.go": "outside", "apps/console/lib/db/schema/deployments.ts": "neutral", "apps/console/lib/db/schema/projects.ts": "outside" };
	for (const [rel, cls] of Object.entries(want)) {
		if (classify(rel) !== cls) problems.push(`self-test: ${rel} classified ${classify(rel)}, want ${cls}`);
	}
	const tmp = mkdtempSync(join(tmpdir(), "delivery-boundary-"));
	try {
		const put = (rel, src) => {
			mkdirSync(dirname(join(tmp, rel)), { recursive: true });
			writeFileSync(join(tmp, rel), src);
		};
		const empty = scanRepo(tmp);
		if (!empty.some((f) => f.includes("measured nothing"))) problems.push("self-test: an empty tree was not reported as unmeasured");
		put("packages/core/delivery/contract/clean.go", CLEAN[0][1]);
		put("packages/core/delivery/argocd/adapter.go", MUTANTS[0][1]);
		put("packages/core/argocd/legacy.go", MUTANTS[0][1]);
		const clean = scanRepo(tmp);
		if (clean.length > 0) problems.push(`self-test: a clean tree with an adapter failed: ${clean.join("; ")}`);
		put("packages/core/delivery/protocol/leak.go", MUTANTS[3][1]);
		put("apps/console/lib/db/schema/deployments.ts", MUTANTS[8][1]);
		put("apps/console/components/deployments/page.tsx", MUTANTS[14][1]);
		const dirty = scanRepo(tmp);
		for (const rel of ["packages/core/delivery/protocol/leak.go", "apps/console/lib/db/schema/deployments.ts", "apps/console/components/deployments/page.tsx"]) {
			if (!dirty.some((f) => f.startsWith(rel + ":"))) problems.push(`self-test: a planted file ${rel} was not reported`);
		}
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
	return problems;
}

/**
 * The check: prove it can fail, then scan the repository.
 * @param {{root: string}} ctx
 * @returns {string[]}
 */
export default function check({ root }) {
	const problems = selfTest();
	if (problems.length > 0) return problems;
	return scanRepo(root);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
	const findings = process.argv.includes("--self-test") ? selfTest() : check({ root });
	for (const f of findings) console.error(f);
	if (findings.length === 0) console.log(process.argv.includes("--self-test") ? "delivery-boundary self-test: every planted violation was caught." : "delivery-boundary: clean.");
	process.exit(findings.length === 0 ? 0 : 1);
}
