// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Generates the typed TS mirror of the version-compatibility matrix from the single source
 * of truth (`packages/core/compat/matrix.json`). The same JSON is embedded by the Go engine
 * (`packages/core/compat`), so the console and the provisioner never drift — the same
 * discipline `gen-catalog.mjs` uses for the catalog.
 *
 * Run via `node apps/console/scripts/gen-matrix.mjs`. The `gen:matrix` package script + the CI
 * drift-check are wired by #1217.
 */
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "../../..");
const srcPath = resolve(repoRoot, "packages/core/compat/matrix.json");
const outPath = resolve(here, "../lib/compat/generated/matrix.ts");

const raw = readFileSync(srcPath, "utf8");
// Parse to validate it's well-formed before we emit.
const data = JSON.parse(raw);

// Emit a JS value as a TS literal, indented one level so it aligns under `export const ...`.
const emit = (v) => JSON.stringify(v, null, "\t").replace(/\n/g, "\n\t");

// Fail-fast shape guard: the matrix must carry every section, and its cross-field invariant
// (each cloud's default is one of its own supported minors) must hold — a malformed matrix.json
// reds here with a clear message instead of emitting a broken matrix.ts. check-types + the Go
// tests are the deeper guards; the #1217 CI drift-check re-runs this and fails on drift.
const REQUIRED_KEYS = [
	"version",
	"catalog_version",
	"k8s_cloud",
	"components",
	"addon_k8s",
	"static_couplings",
	"engines",
];
for (const k of REQUIRED_KEYS) {
	if (!(k in data)) throw new Error(`matrix.json is missing '${k}' (#1211)`);
}
if (typeof data.version !== "number") throw new Error("matrix.json `version` must be a number (#1211)");
if (!Array.isArray(data.components)) throw new Error("matrix.json `components` must be an array (#1211)");
if (!Array.isArray(data.static_couplings)) throw new Error("matrix.json `static_couplings` must be an array (#1211)");

for (const [slug, cloud] of Object.entries(data.k8s_cloud)) {
	if (!Array.isArray(cloud.supported) || cloud.supported.length === 0) {
		throw new Error(`matrix.json k8s_cloud.${slug} has no supported versions (#1211)`);
	}
	if (!cloud.default) throw new Error(`matrix.json k8s_cloud.${slug} has no default (#1211)`);
	if (!cloud.supported.includes(cloud.default)) {
		throw new Error(
			`matrix.json k8s_cloud.${slug} default '${cloud.default}' is not in supported [${cloud.supported}] (#1211)`,
		);
	}
}
for (const comp of data.components) {
	if (!comp.id || !Array.isArray(comp.versions)) {
		throw new Error(`matrix.json component ${comp.id ?? "?"} is malformed (#1211)`);
	}
}
for (const [id, rng] of Object.entries(data.addon_k8s)) {
	if (!("k8s_min" in rng) || !("k8s_max" in rng)) {
		throw new Error(`matrix.json addon_k8s.${id} must carry k8s_min + k8s_max (#1211)`);
	}
}

// The engine catalog's field rules (IAC-P2b, docs/design/iac-engine-selection.md §1.2). The Go
// loader (packages/core/compat/matrix.go ValidateEngines) enforces the same rules, so a malformed
// catalog fails on both sides of the matrix.
const EXACT = /^\d+\.\d+\.\d+$/;
const MINOR = /^\d+\.\d+$/;
const CLAUSE = /^(=|!=|>=|<=|>|<|~>)?\s*v?\d+(?:\.\d+){0,2}$/;

/** Compare dotted numeric versions part by part, padding missing parts with 0. */
const cmpVersion = (a, b) => {
	const as = a.split(".").map(Number);
	const bs = b.split(".").map(Number);
	for (let i = 0; i < Math.max(as.length, bs.length); i++) {
		const d = (as[i] ?? 0) - (bs[i] ?? 0);
		if (d !== 0) return Math.sign(d);
	}
	return 0;
};

/** Whether exact version `v` satisfies one OpenTofu constraint clause. */
const clauseMatches = (clause, v) => {
	const m = clause.trim().match(/^(=|!=|>=|<=|>|<|~>)?\s*v?(\d+(?:\.\d+){0,2})$/);
	if (!m) return false;
	const op = m[1] ?? "=";
	const c = cmpVersion(v, m[2]);
	if (op === "~>") {
		const parts = m[2].split(".").map(Number);
		const upper = parts.length === 1 ? [parts[0] + 1] : [...parts.slice(0, -2), parts[parts.length - 2] + 1];
		return c >= 0 && cmpVersion(v, upper.join(".")) < 0;
	}
	return { "=": c === 0, "!=": c !== 0, ">": c > 0, ">=": c >= 0, "<": c < 0, "<=": c <= 0 }[op];
};

if (!Array.isArray(data.engines) || data.engines.length !== 1 || data.engines[0].id !== "opentofu") {
	throw new Error("matrix.json `engines` must hold exactly one engine, `opentofu` (ruling Q1, #9061)");
}
{
	const eng = data.engines[0];
	const fail = (msg) => {
		throw new Error(`matrix.json engines[opentofu]: ${msg} (#9061)`);
	};
	if (!EXACT.test(eng.default ?? "")) fail(`default '${eng.default}' is not an exact MAJOR.MINOR.PATCH`);
	if (!Array.isArray(eng.minors) || eng.minors.length === 0) fail("no minors listed");
	const seen = new Set();
	eng.minors.forEach((mn, i) => {
		if (!MINOR.test(mn.minor ?? "")) fail(`minor '${mn.minor}' is not MAJOR.MINOR`);
		if (seen.has(mn.minor)) fail(`minor ${mn.minor} is listed twice`);
		seen.add(mn.minor);
		if (i > 0 && cmpVersion(eng.minors[i - 1].minor, mn.minor) <= 0) fail(`minors are not sorted newest first at ${mn.minor}`);
		if (!EXACT.test(mn.latest ?? "") || !mn.latest.startsWith(`${mn.minor}.`)) {
			fail(`minor ${mn.minor}: latest '${mn.latest}' is not an exact version inside the minor`);
		}
		if (!/^\d{4}-\d{2}-\d{2}$/.test(mn.support_ends ?? "") || Number.isNaN(Date.parse(mn.support_ends))) {
			fail(`minor ${mn.minor}: support_ends '${mn.support_ends}' is not an ISO date`);
		}
		if (mn.supported !== mn.baked) fail(`minor ${mn.minor}: every supported minor is baked and every baked minor is supported`);
	});
	if (!eng.minors.some((mn) => mn.supported)) fail("no minor is supported");
	if (!eng.minors.some((mn) => mn.supported && mn.baked && mn.latest === eng.default)) {
		fail(`default ${eng.default} is not the latest of a supported, baked minor`);
	}
	for (const [name, rules] of [["deny", eng.deny], ["flagged", eng.flagged]]) {
		if (!Array.isArray(rules)) fail(`\`${name}\` must be an array`);
		for (const r of rules) {
			if (!(r.versions ?? "").split(",").every((c) => CLAUSE.test(c.trim()))) fail(`${name} rule '${r.versions}' is not a version constraint`);
			if (!(r.reason ?? "").trim()) fail(`${name} rule '${r.versions}' has no reason`);
		}
	}
	if (eng.deny.some((r) => r.versions.split(",").every((c) => clauseMatches(c, eng.default)))) fail(`default ${eng.default} is denied`);
	const tofu = data.static_couplings.find((c) => c.id === "tofu");
	if (tofu && tofu.value !== eng.default) fail(`default ${eng.default} differs from static_couplings[tofu].value ${tofu.value}`);
	const v = eng.verify ?? {};
	if (v.method !== "cosign-keyless") fail(`verify.method '${v.method}' is not cosign-keyless`);
	if (!v.certificate_identity_prefix || !v.certificate_oidc_issuer || !v.prerelease_ref) {
		fail("verify is missing its identity prefix, prerelease ref or OIDC issuer");
	}
	if (!eng.release_base_url) fail("release_base_url is empty");
}

const json = emit(data);

const out = `// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// GENERATED by apps/console/scripts/gen-matrix.mjs — DO NOT EDIT.
// Source of truth: packages/core/compat/matrix.json (also embedded by the Go engine).
// Run \`node apps/console/scripts/gen-matrix.mjs\` to regenerate.

/** A managed cloud's supported Kubernetes minors (mirrors the catalog SSOT). */
export interface CloudK8s {
	supported: string[];
	default: string;
}

/** One released version of a component pinned to its supported Kubernetes window. */
export interface ComponentRelease {
	version: string;
	app_version?: string;
	k8s_min: string;
	k8s_max: string;
	/** Known-broken. Absent means supported; a \`supported\` window may not admit a release carrying this. */
	unsupported?: boolean;
	note?: string;
}

/**
 * The window Alethia supports OPERATING a component in, on the app-version axis — what a live
 * cluster reports — as distinct from ComponentRelease's Kubernetes window, which is what a chart
 * version tolerates. Both bounds empty means no window is recorded, which is never a pass.
 */
export interface SupportedWindow {
	app_version_min: string;
	app_version_max: string;
	note?: string;
}

/** A platform component and its recorded releases. */
export interface Component {
	id: string;
	title: string;
	supported?: SupportedWindow;
	versions: ComponentRelease[];
}

/** A supported Kubernetes minor window [k8s_min, k8s_max]. */
export interface K8sRange {
	k8s_min: string;
	k8s_max: string;
	note?: string;
}

/** A CI workflow whose top-level \`env\` carries another copy of a coupled version. */
export interface CouplingWorkflow {
	path: string;
	env_key: string;
	note?: string;
}

/** One documented departure from a coupling inside a workflow (#1931). */
export interface CouplingWorkflowExclusion {
	id: string;
	workflow: string;
	env_key: string;
	value: string;
	scope?: string;
	reason?: string;
	upstream?: string;
	upstream_fix?: string;
	why_this_value?: string;
	retire_when?: string;
	issue?: number;
}

/** A build-time version coupling (Go const ↔ Dockerfile ARG ↔ CI workflow). Data only. */
export interface StaticCoupling {
	id: string;
	title?: string;
	value: string;
	go_const?: string;
	dockerfile_arg?: string;
	dockerfile?: string;
	workflows?: CouplingWorkflow[];
	workflow_exclusions?: CouplingWorkflowExclusion[];
	note?: string;
}

/** One MAJOR.MINOR line of an IaC engine. */
export interface EngineMinor {
	minor: string;
	/** The newest patch Alethia has recorded for this minor. */
	latest: string;
	/** Upstream end of support, an ISO date (YYYY-MM-DD). */
	support_ends: string;
	/** Alethia supports it: the template gate runs it. */
	supported: boolean;
	/** The runner image carries it. */
	baked: boolean;
}

/** A deny or flag rule: releases matched by an OpenTofu version constraint, and why. */
export interface EngineRule {
	versions: string;
	reason: string;
	upstream?: string;
	fixed_in?: string;
}

/** The keyless cosign identity every engine binary is verified against. */
export interface EngineVerify {
	method: string;
	certificate_identity_prefix: string;
	prerelease_ref: string;
	certificate_oidc_issuer: string;
}

/** One IaC engine family's releases, default, refusals and trust root (IAC-P2 §1). */
export interface EngineCatalog {
	id: string;
	title?: string;
	/** The exact release a new environment resolves to when nothing else decides. */
	default: string;
	/** Every minor Alethia knows, newest first. */
	minors: EngineMinor[];
	/** Releases known broken for plan or apply: the only catalog-driven refusal. */
	deny: EngineRule[];
	/** Releases that run but carry a warning. */
	flagged: EngineRule[];
	verify: EngineVerify;
	release_base_url: string;
}

/** The parsed compatibility matrix document. */
export interface Matrix {
	version: number;
	catalog_version: string;
	k8s_cloud: Record<string, CloudK8s>;
	components: Component[];
	addon_k8s: Record<string, K8sRange>;
	static_couplings: StaticCoupling[];
	engines: EngineCatalog[];
}

export const MATRIX: Matrix = ${json};
`;

mkdirSync(dirname(outPath), { recursive: true });
writeFileSync(outPath, out);
console.log(`✓ wrote ${outPath}`);
