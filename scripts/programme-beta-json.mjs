// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
//
// programme-beta-json — the beta evaluation (B1–B9) as machine-readable JSON (#9244).
//
// WHY. alethialabs.io/beta shows the beta goals live: per-cloud cells, the reason for each verdict,
// the snapshot instant and links to the evidence. The site used to parse PROGRAMME.md's Markdown off
// `main`, which is a day old (the ledger refresh is daily, and lands as a PR) and breaks whenever the
// table's wording moves. This turns `deriveBeta`'s view into a stable document described by
// docs/beta/programme-live.schema.json. It adds NO judgement: every state and reason is the one the
// rollup renders into PROGRAMME.md, so the page and the ledger cannot disagree at one snapshot.
//
// Pure: the caller passes the repository, commit, run URL and publish time; nothing here reads the
// clock, git or the network. `--beta-json` in programme-rollup.mjs is the caller, and
// .github/workflows/programme-live.yml publishes the file to a fixed GitHub Release asset.
//
// LINKS ARE BUILT HERE, NOT IN THE EVALUATOR. The evaluator records evidence structurally (a file
// path, a proof-bundle directory, a workflow run, a cited URL); this file pins every repository path
// to the commit the evaluation read, so a link shows the evidence as it was judged, not as it is now.
// A run in a private repository is named and never linked. A path that does not look like a plain
// repository path is not linked either: the page renders these as hrefs.

import fs from "node:fs";
import { validateAgainstSchema } from "./programme-rollup.mjs";

export const BETA_JSON_SCHEMA = "docs/beta/programme-live.schema.json";

/** A repository path we are willing to turn into a link: plain segments, no traversal, no scheme. */
const SAFE_PATH = /^[A-Za-z0-9_@][A-Za-z0-9_.@-]*(\/[A-Za-z0-9_.@-]+)*\/?$/;

/**
 * Turn one structured evidence entry into `{kind, label, url}`.
 *
 * @param {{kind: string, path?: string, url?: string, workflow?: string, run_id?: string, public?: boolean}} e
 * @param {{repository: string, commit: string}} source
 * @returns {{kind: string, label: string, url: string | null}}
 */
export function evidenceLink(e, { repository, commit }) {
	const base = `https://github.com/${repository}`;
	if (e.kind === "run") {
		const label = `${e.workflow} run ${e.run_id}`;
		return { kind: "run", label: e.public === false ? `${label} (private repository)` : label, url: e.public === false ? null : `${base}/actions/runs/${e.run_id}` };
	}
	if (e.kind === "url") {
		const ok = typeof e.url === "string" && /^https:\/\/[^\s]+$/.test(e.url);
		return { kind: "url", label: ok ? e.url : "an evidence link that is not https", url: ok ? e.url : null };
	}
	const p = typeof e.path === "string" ? e.path.replace(/^\.\//, "") : "";
	const safe = p !== "" && SAFE_PATH.test(p) && !p.split("/").includes("..");
	const view = e.kind === "bundle" ? "tree" : "blob";
	return { kind: e.kind === "bundle" ? "bundle" : "file", label: p === "" ? "(no path)" : p, url: safe ? `${base}/${view}/${commit}/${p.replace(/\/$/, "")}` : null };
}

/** De-duplicate links by label, keeping the first. */
function uniqueLinks(links) {
	const seen = new Set();
	return links.filter((l) => (seen.has(l.label) ? false : (seen.add(l.label), true)));
}

/**
 * Build the published document from a `deriveBeta` view.
 *
 * @param {{at: string | null, clouds: string[], predicates: {id: string, title: string, perCloud: boolean, state: string, parts: {label: string, state: string, why: string, evidence?: object[]}[], cells?: Record<string, {state: string, why: string, evidence?: object[]}>}[], met: number, unmet: number, unmeasured: number, failures: string[]}} beta
 * @param {{repository: string, commit: string, publishedAt: string, runUrl: string | null}} meta
 */
export function toBetaJson(beta, { repository, commit, publishedAt, runUrl }) {
	const source = { repository, commit };
	const links = (ev) => uniqueLinks((Array.isArray(ev) ? ev : []).map((e) => evidenceLink(e, source)));
	return {
		schemaVersion: 1,
		kind: "alethia-beta-programme",
		derived_at: beta.at,
		published_at: publishedAt,
		source: {
			repository,
			commit,
			definition_url: `https://github.com/${repository}/blob/${commit}/docs/beta/README.md`,
			run_url: runUrl,
		},
		clouds: [...beta.clouds],
		totals: { predicates: beta.predicates.length, met: beta.met, unmet: beta.unmet, unmeasured: beta.unmeasured },
		predicates: beta.predicates.map((p) => ({
			id: p.id,
			title: p.title,
			per_cloud: p.perCloud,
			state: p.state,
			parts: p.parts.map((x) => ({ label: x.label, state: x.state, reason: x.why, evidence: links(x.evidence) })),
			cells: p.perCloud && p.cells ? beta.clouds.map((cloud) => ({ cloud, state: p.cells[cloud].state, reason: p.cells[cloud].why, evidence: links(p.cells[cloud].evidence) })) : [],
		})),
		integrity_failures: [...beta.failures],
	};
}

/** Replace every local `{"$ref": "#/$defs/x"}` with its definition, so the subset validator can read the schema. */
export function inlineRefs(schema, defs = schema.$defs ?? {}) {
	if (Array.isArray(schema)) return schema.map((s) => inlineRefs(s, defs));
	if (schema === null || typeof schema !== "object") return schema;
	if (typeof schema.$ref === "string") {
		const name = schema.$ref.replace(/^#\/\$defs\//, "");
		if (!Object.hasOwn(defs, name)) throw new Error(`inlineRefs: unresolved $ref ${schema.$ref}`);
		return inlineRefs(defs[name], defs);
	}
	const out = {};
	for (const [k, v] of Object.entries(schema)) if (k !== "$defs") out[k] = inlineRefs(v, defs);
	return out;
}

/** Validate a document against docs/beta/programme-live.schema.json; returns the error list. */
export function validateBetaJson(doc, schemaText = fs.readFileSync(BETA_JSON_SCHEMA, "utf8")) {
	return validateAgainstSchema(doc, inlineRefs(JSON.parse(schemaText)));
}

/**
 * Check the conversion on a fixture. Throws on the first failure (so the rollup's `--self-test`, which
 * calls this, fails); prints each check unless `quiet`.
 */
export function runSelfTest({ quiet = false } = {}) {
	const check = (name, cond, detail = "") => {
		if (!cond) throw new Error(`programme-beta-json self-test FAILED: ${name}${detail ? `: ${detail}` : ""}`);
		if (!quiet) console.log(`ok   - beta-json: ${name}`);
	};
	// Five clouds, one of them not among today's: the page must render whatever the document carries.
	const clouds = ["aws", "gcp", "azure", "hetzner", "alibaba"];
	const cell = (state, why, evidence = []) => ({ state, why, evidence });
	const beta = {
		at: "2026-12-20T00:00:00Z",
		clouds,
		met: 1,
		unmet: 1,
		unmeasured: 0,
		failures: ["docs/beta/evidence/b7/x.md: an example finding"],
		predicates: [
			{ id: "B1", title: "Clouds offered", perCloud: false, state: "met", parts: [{ label: "offered set", ...cell("met", "both agree", [{ kind: "file", path: "packages/core/catalog/catalog.json" }]) }] },
			{
				id: "B4",
				title: "A full-bar real-apply proof",
				perCloud: true,
				state: "unmet",
				parts: clouds.map((c) => ({ label: c, ...cell("unmet", "no bundle") })),
				cells: Object.fromEntries(clouds.map((c) => [c, c === "aws"
					? cell("met", "`demos/proofs/aws/20261210T000000Z`", [{ kind: "bundle", path: "demos/proofs/aws/20261210T000000Z" }, { kind: "run", workflow: "e2e-orphan-reaper.yml", run_id: "123", public: true }, { kind: "run", workflow: "backup-status.yml", run_id: "456", public: false }, { kind: "url", url: "javascript:alert(1)" }, { kind: "file", path: "../../etc/passwd" }, { kind: "file", path: "docs/a.md" }, { kind: "file", path: "docs/a.md" }])
					: cell("unmet", "no successful bundle with `dimension: full`")])),
			},
		],
	};
	const sha = "a".repeat(40);
	const doc = toBetaJson(beta, { repository: "alethialabs-io/alethialabs", commit: sha, publishedAt: "2026-12-20T00:05:00.000Z", runUrl: "https://github.com/alethialabs-io/alethialabs/actions/runs/9" });
	const errors = validateBetaJson(doc);
	check("the fixture document validates against the schema", errors.length === 0, errors.join("; "));
	check("clouds are carried verbatim, including one the page has never seen", JSON.stringify(doc.clouds) === JSON.stringify(clouds));
	const b4 = doc.predicates.find((p) => p.id === "B4");
	check("a per-cloud predicate has one cell per cloud, in the document's order", JSON.stringify(b4.cells.map((c) => c.cloud)) === JSON.stringify(clouds));
	check("a predicate that is not per-cloud has no cells", doc.predicates.find((p) => p.id === "B1").cells.length === 0);
	const ev = b4.cells[0].evidence;
	check("a bundle links to its tree at the evaluated commit", ev[0].url === `https://github.com/alethialabs-io/alethialabs/tree/${sha}/demos/proofs/aws/20261210T000000Z`, JSON.stringify(ev[0]));
	check("a public run links to the run", ev[1].url === "https://github.com/alethialabs-io/alethialabs/actions/runs/123");
	check("a private-repository run is named but never linked", ev[2].url === null && /private/.test(ev[2].label));
	check("a non-https URL is never linked", ev[3].url === null);
	check("a path with traversal is never linked", ev[4].url === null);
	check("a file links to its blob at the evaluated commit", ev[5].url === `https://github.com/alethialabs-io/alethialabs/blob/${sha}/docs/a.md`);
	check("a repeated evidence entry is listed once", ev.length === 6, JSON.stringify(ev.map((e) => e.label)));
	check("reasons are carried verbatim", b4.cells[1].reason === "no successful bundle with `dimension: full`");
	check("the snapshot instant is carried verbatim", doc.derived_at === "2026-12-20T00:00:00Z");
	const broken = { ...doc, predicates: [{ ...doc.predicates[0], state: "green" }] };
	check("a document with an unknown state is refused", validateBetaJson(broken).length > 0);
	const extra = { ...doc, verdict: "ready" };
	check("a field the schema does not name is refused", validateBetaJson(extra).length > 0);
	check("a null snapshot instant is allowed (every windowed check is then not measured)", validateBetaJson({ ...doc, derived_at: null }).length === 0);
	let threw = false;
	try {
		inlineRefs({ a: { $ref: "#/$defs/missing" } }, {});
	} catch {
		threw = true;
	}
	check("an unresolved $ref throws rather than validating nothing", threw);
}
