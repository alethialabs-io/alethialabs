#!/usr/bin/env node
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
//
// THE DESTRUCTIVE-ACTION CENSUS — the static half of #4266.
//
//   node scripts/check-destructive-actions.mjs              census the tree against the registry
//   node scripts/check-destructive-actions.mjs --self-test  the fixtures, no tree, no board
//   node scripts/check-destructive-actions.mjs --json       the derived view; writes nothing
//
// `apps/console/destructive-actions.yaml` is a ledger of every control that deletes, removes,
// destroys, revokes, cancels, detaches, disconnects, discards or suspends something. A ledger is a
// claim about the tree, and an unmeasured claim is how the drift this repo keeps paying for got
// here. This script makes the claim true in the STATIC direction; `apps/console/e2e/audit/
// destructive.spec.ts` makes it true in the LIVE one.
//
// ── WHAT IT ASKS, AND IN BOTH DIRECTIONS ────────────────────────────────────────────────────────
//
//   1. TREE → LEDGER.  Every destructive call site under the scan roots has an entry (or an
//      `allow:` exemption with a reason). This is the direction that catches a NEW delete button
//      shipped without a confirmation and without anybody noticing.
//   2. LEDGER → TREE.  Every entry's `mutation` really occurs in the file that is supposed to
//      invoke it. This is the direction that catches an entry outliving its subject — the failure
//      mode that is SILENT, because a stale entry suppresses a real finding forever by making a
//      site look accounted for.
//
// Both directions matter and they fail differently: (1) is loud on a new defect, (2) is the one
// nobody notices. An exception ledger checked in only one direction is worse than none.
//
// ── THE FLOOR, AND WHAT IT PROTECTS AGAINST ─────────────────────────────────────────────────────
//
// `SITE_FLOOR` refuses a run that finds fewer than 30 call sites. It is NOT a quality bar and it
// is not "we expect 30 destructive controls". It exists because every rule above is of the shape
// "for each site found…", and a scan that finds nothing satisfies all of them vacuously. The
// import-shape regex, the scan roots and the verb table are each one refactor away from matching
// zero — `apps/console/app` moving under a `src/`, imports switching to a barrel file, the
// codebase adopting `use server` inline — and in every one of those cases this guard would go
// green while measuring nothing. 30 sits below today's census with room for a lane to legitimately
// delete a handful of controls, and far above zero. If it ever fires, the answer is to find out
// what stopped matching, NOT to lower it.
//
// ── OMISSIONS, STATED RATHER THAN INFERRED ──────────────────────────────────────────────────────
//
// Read these here rather than concluding from the rules above that the census is exhaustive:
//
//   · A destructive mutation reached through a VARIABLE (`const fn = cond ? deleteA : deleteB;
//     fn()`) is not matched. The census greps for a called identifier, and an indirect call has no
//     identifier at the call site. Not worked around, because the workaround is a type-aware pass
//     and this is a grep; the LIVE spec is what covers the control regardless of how it dispatches.
//   · A mutation invoked from a file outside `SCAN_ROOTS` — `packages/**`, `ee/**` — is found by
//     direction (1) only if an entry names it via `mutation_surface`, which direction (2) then
//     reads directly. The roots are the three trees a console control can be reached from; the two
//     `SCAN_EXCLUDE` subtrees inside them are argued at their declaration.
//   · An ALIASED import is matched on either name (see `scanSource`), so a ledger may record the
//     exported identifier or the local one. It may NOT record a third name that appears nowhere.
//   · A `fetch` whose path is BUILT (`fetch(`/api/org/${id}`, …)`) is matched on the literal
//     prefix only. The registry's bare-fetch shape carries a literal path for exactly this reason.
//   · Verb coverage is a TABLE, not a language model. `DESTRUCTIVE_VERB` plus `HIDDEN_VERBS` is
//     what is asked; a destructive action named `purgeFoo` or `expireFoo` would be missed until
//     the table learns it. That is a known and accepted bound: the table is cheap to extend and a
//     regex over English is not.
//
// ── WHY A HAND-ROLLED YAML READER ───────────────────────────────────────────────────────────────
//
// A de-hydrated worktree has no `node_modules`, so there is no `js-yaml` and never will be here —
// the same reason `check-shared-surface.mjs` and `check-coverage-exclusions.mjs` each carry one.
// It reads the subset this one file uses and REFUSES anything else rather than guessing, because a
// reader that silently drops a field it did not understand turns every rule above into a vacuous
// pass over a shorter list.
//
// It is EXPORTED, and `apps/console/e2e/audit/destructive.spec.ts` imports it. One list read by
// three instruments is the registry's whole premise; two readers of one list would reintroduce the
// disagreement the registry exists to prevent, one level down.

import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { stripCommentLines } from "./lib/console-routes.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..");

export const REGISTRY_PATH = "apps/console/destructive-actions.yaml";

/**
 * The trees a destructive control can be reached from: the components, the routed pages, and the
 * hooks and stores those two delegate to.
 *
 * `lib` is here because six controls are PRESENTATIONAL — `pool-card.tsx` renders the trigger and
 * raises `onDelete`, and a query hook or a store is what actually calls the server action. Without
 * `lib` those six mutations have no call site at all and direction (1) never sees them.
 */
export const SCAN_ROOTS = ["apps/console/components", "apps/console/app", "apps/console/lib"];

/**
 * Subtrees excluded from direction (1), each because it is the OTHER SIDE of the click.
 *
 * This is the dangerous direction — an over-broad exclusion makes the census pass on the very
 * regression it exists to catch — so each is argued here and PINNED by a self-test fixture below,
 * and the list is deliberately two entries rather than a pattern anybody can extend by habit:
 *
 *   · `app/api/**` are HTTP route handlers. A `route.ts` renders nothing and has no dialog, so
 *     "what stands between a click and the mutation" is not a question that can be asked of it.
 *     Whether those routes are correctly authorized is a real question — it is just a different
 *     one, and it has its own guards (`check:action-boundary`, the authz suites).
 *   · `app/server/**` are the server actions themselves. An action DEFINES the mutation; it is
 *     what the click reaches, not what a person clicks. Counting a definition as a call site would
 *     make every entry self-satisfying.
 *
 * Neither exclusion weakens direction (2): an entry's `mutation_surface` may still point anywhere
 * in the tree, and that check reads the named file directly rather than through this walk.
 */
export const SCAN_EXCLUDE = ["apps/console/app/api", "apps/console/app/server"];

/** See "THE FLOOR" above. Lower this only after finding out what stopped matching. */
export const SITE_FLOOR = 30;

const SCAN_EXT = new Set([".tsx", ".ts"]);

/**
 * The verbs that announce themselves. `[A-Z]` after the verb is what makes this a NAME rather than
 * a substring: it matches `deleteProject`, never `deleted` or `cancellationReason`.
 */
export const DESTRUCTIVE_VERB =
	/^(delete|remove|destroy|revoke|cancel|detach|disconnect|reject|unshare|suspend)[A-Z]/;

/**
 * The verbs that HIDE — destructive mutations whose names are neutral, so `DESTRUCTIVE_VERB` reads
 * them as ordinary. Each carries why it is destructive, because "it is on the list" is not a reason
 * a later reader can check.
 *
 * This table is the census's known bound and its cheapest extension point. A new destructive
 * control with a neutral name is invisible to direction (1) until it is added here — which is why
 * the LIVE spec walks the whole ledger rather than only what this table can find.
 */
export const HIDDEN_VERBS = new Map([
	["setMemberSuspended", "suspending a member is destructive; the name says only that a flag moved"],
	["setChannelEnabled", "disabling a channel silently stops alert delivery — the confirm fires only on the false branch"],
	["bulkRemove", "the bulk form of removeMember, named for the batch rather than the act"],
	["bulkSuspend", "the bulk form of setMemberSuspended"],
	["useDisableAddon", "a hook wrapping the disable mutation; the call site is the hook, not the action"],
	["discardStagedChanges", "discards every staged canvas edit — destructive, and named for the buffer"],
	["discardStagedDesignAction", "the board's Discard on the mutation contract (#6119): the action form of discardStagedChanges"],
	["upsertAgentContext", "the knowledge-doc delete rewrites the whole context; the delete is an upsert of a shorter list"],
	["togglePolicy", "disabling an alert policy silences a class of alerts across every channel routed to it — found by a human reading the surface, not by this table (#4492)"],
	["withdrawFromContract", "the consumer's statutory withdrawal (#7339): refunds and ends access AT ONCE, and the name says only that a contract was left"],
	["markEnvironmentDestroyedAction", "records an environment and its cluster DESTROYED with no cloud call (#6736) — it takes them off every live surface, and the name says only that a status moved"],
	["setAuditStreamDestinationEnabled", "pausing an audit-stream destination stops a customer's SIEM feed at once (#8655) — the confirm fires only on the false branch, and the name says only that a flag moved"],
	["setSsoEnforcement", "turning enforced single sign-on ON steps every non-compliant member's session up and refuses their CLI logins at once (#8650); OFF drops a protection the owners chose — the name says only that a setting moved"],
	["decommissionScimConnection", "disconnects an identity provider (#8652): the SCIM connection and every credential of it stop working at once, and nothing reconnects it — the name says only that a connection was retired"],
	["discardChooserOrganization", "deletes the organization the gift chooser just created (#8080) — the name says only that a draft was dropped"],
]);

/**
 * `authClient.organization.*` methods that destroy something. The auth client is a third-party
 * surface, so its names are not ours to make legible — they are enumerated instead.
 */
export const AUTH_CLIENT_DESTRUCTIVE = new Set([
	"delete",
	"removeMember",
	"cancelInvitation",
	"removeTeam",
	"leave",
]);

/** Statuses the registry's field contract defines. */
const STATUSES = new Set(["confirmed", "missing", "inert"]);

/**
 * The confirmation shapes the registry's field contract defines. `typed` is the destroy-class one
 * (#6830): a dialog whose destructive button stays disabled until the subject's name is typed —
 * `ConfirmAction` at `severity: destroy`, or a form that refines on the typed name.
 */
export const CONFIRMS = new Set(["alert-dialog", "confirm-dialog", "popover", "undo", "staged", "typed", "toggle", "none"]);

/** The classes an entry may be tagged with. One today; an unknown tag is refused, never ignored. */
const CLASSES = new Set(["destroy"]);

/**
 * The DESTROY CLASS, as the console spec names it (beta 2027-01-31, console-route-finish §4.3:
 * "delete organization, delete project, destroy environment, delete environment, destroy runner,
 * cascade destroy. Everything else is `confirm`"). Every one of these must carry `class: destroy`.
 *
 * The tag is HAND-ASSIGNED, and that is the guard's stated bound: an entry nobody tagged is not
 * asked for a typed confirmation. This list exists so the cheapest escape — deleting the tag from
 * an entry whose dialog is not typed yet — fails instead of passing. More entries may carry the
 * tag; these six may not lose it. It is the spec's ruling, so widening it is a spec change first.
 */
export const DESTROY_CLASS_REQUIRED = [
	"org.delete",
	"project.delete",
	"env.delete",
	"env.destroy",
	"env.destroy.cascade",
	"runners.destroy",
];

/** A board reference: `#` and a number. */
const ISSUE_REF = /^#\d+$/;

/**
 * The confirmation ladder's rungs (feedback system #10094, SPEC §3). `undo` is rung 0 (no dialog; the
 * control reverses in place or a toast offers Undo backed by a server reversal), `confirm` rung 1,
 * `typed` rung 2, `typed-consequences` rung 3; `staged` is a draft whose save bar decides.
 */
export const RUNGS = new Set(["undo", "confirm", "typed", "typed-consequences", "staged"]);

/** Which `confirm` shapes stand for each rung: a rung and a confirm that disagree are a move owed. */
export const RUNG_CONFIRMS = {
	undo: new Set(["undo", "toggle", "none"]),
	confirm: new Set(["alert-dialog", "confirm-dialog", "popover"]),
	typed: new Set(["typed"]),
	"typed-consequences": new Set(["typed"]),
	staged: new Set(["staged"]),
};

/** A confirm button that is a bare verb, with no noun (SPEC §3: the button repeats the title's verb and noun). */
export const BARE_VERB = /^(Delete|Remove|Disconnect|Discard|Detach)$/;

/** The page lanes another build owns; a ladder debt on their surface names one (`lane:`). */
export const LADDER_LANES = new Set(["jobs", "approvals", "evidence", "alerts", "connectors"]);

/** The production-sweep classifications `.claude/skills/console-prod-qa/SKILL.md` knows how to act on. */
const PROD_QA = new Set(["open-cancel", "own-rows-only", "skip"]);

/**
 * The one line in the registry's header that states its own size. Matched at the start of a comment
 * line so the header's PROSE uses of the word — "the STATIC census: every call site…" — are not
 * mistaken for it; those have text between the `#` and the word, this has only whitespace.
 */
const CENSUS_LINE = /^[ \t]*#[ \t]*census:[ \t]*(.*?)[ \t]*$/;

// ── the reader ──────────────────────────────────────────────────────────────────────────────────

/**
 * Split a YAML scalar off a `key: value` line, honouring quotes so a `#` inside a string is not
 * read as a comment. Returns the raw value text with a trailing comment removed.
 *
 * @param {string} text
 * @returns {string}
 */
function stripTrailingComment(text) {
	let quote = "";
	for (let i = 0; i < text.length; i++) {
		const ch = text[i];
		if (quote) {
			if (ch === "\\") i++;
			else if (ch === quote) quote = "";
			continue;
		}
		if (ch === '"' || ch === "'") {
			quote = ch;
			continue;
		}
		// A `#` opens a comment only when it follows whitespace or starts the value — `a#b` is a
		// scalar. Every YAML reader agrees on this and so must this one.
		if (ch === "#" && (i === 0 || /\s/.test(text[i - 1]))) return text.slice(0, i);
	}
	return text;
}

/**
 * Unquote a YAML scalar. `""` stays the empty string — the registry uses it deliberately for an
 * `inert` control, and collapsing it to undefined would erase the distinction the field contract
 * draws between "no mutation exists" and "nobody has pinned it".
 *
 * @param {string} raw
 * @returns {string}
 */
function scalar(raw) {
	const t = raw.trim();
	if (t.length >= 2 && ((t[0] === '"' && t.at(-1) === '"') || (t[0] === "'" && t.at(-1) === "'"))) {
		return t.slice(1, -1).replace(/\\"/g, '"');
	}
	return t;
}

/**
 * Parse a YAML FLOW map — `{ role: button, name: "Delete" }` — or a flow sequence of them.
 * Deliberately small: it handles the two shapes `reach:` and `control:` use and refuses the rest,
 * because a reader that half-understands a flow collection is a reader that drops fields.
 *
 * @param {string} raw
 * @returns {unknown}
 */
export function parseFlow(raw) {
	const t = raw.trim();
	if (t.startsWith("[")) {
		if (!t.endsWith("]")) throw new Error(`unterminated flow sequence: ${t}`);
		const inner = t.slice(1, -1).trim();
		if (!inner) return [];
		/** @type {string[]} */
		const parts = [];
		let depth = 0;
		let quote = "";
		let start = 0;
		for (let i = 0; i < inner.length; i++) {
			const ch = inner[i];
			if (quote) {
				if (ch === "\\") i++;
				else if (ch === quote) quote = "";
				continue;
			}
			if (ch === '"' || ch === "'") quote = ch;
			else if (ch === "{" || ch === "[") depth++;
			else if (ch === "}" || ch === "]") depth--;
			else if (ch === "," && depth === 0) {
				parts.push(inner.slice(start, i));
				start = i + 1;
			}
		}
		parts.push(inner.slice(start));
		return parts.map((p) => parseFlow(p));
	}
	if (t.startsWith("{")) {
		if (!t.endsWith("}")) throw new Error(`unterminated flow map: ${t}`);
		const inner = t.slice(1, -1);
		/** @type {Record<string, unknown>} */
		const out = {};
		let depth = 0;
		let quote = "";
		let start = 0;
		/** @type {string[]} */
		const pairs = [];
		// A value may itself be a flow collection (`staged: { discard: ["Cancel", "Discard"] }`), so
		// a comma splits pairs only at depth 0, exactly as in a flow sequence above.
		for (let i = 0; i < inner.length; i++) {
			const ch = inner[i];
			if (quote) {
				if (ch === "\\") i++;
				else if (ch === quote) quote = "";
				continue;
			}
			if (ch === '"' || ch === "'") quote = ch;
			else if (ch === "{" || ch === "[") depth++;
			else if (ch === "}" || ch === "]") depth--;
			else if (ch === "," && depth === 0) {
				pairs.push(inner.slice(start, i));
				start = i + 1;
			}
		}
		pairs.push(inner.slice(start));
		for (const pair of pairs) {
			if (!pair.trim()) continue;
			const c = pair.indexOf(":");
			if (c === -1) throw new Error(`flow map entry without a colon: ${pair}`);
			const value = pair.slice(c + 1).trim();
			out[pair.slice(0, c).trim()] = value.startsWith("[") || value.startsWith("{") ? parseFlow(value) : scalar(value);
		}
		return out;
	}
	return scalar(t);
}

/**
 * Read the registry. Understands exactly the shape `destructive-actions.yaml` uses: top-level
 * scalars, and the two block sequences `allow:` and `controls:` whose items are maps of scalars and
 * flow collections. Anything else RAISES.
 *
 * @param {string} source raw YAML
 * @returns {{version: string, allow: Record<string, string>[], controls: Record<string, any>[]}}
 */
export function parseRegistry(source) {
	/** @type {{version: string, allow: Record<string, string>[], controls: Record<string, any>[]}} */
	const doc = { version: "", allow: [], controls: [] };
	/** @type {"root"|"allow"|"controls"} */
	let section = "root";
	/** @type {Record<string, any>|null} */
	let item = null;

	const lines = source.split("\n");
	for (let n = 0; n < lines.length; n++) {
		const rawLine = lines[n];
		const where = `${REGISTRY_PATH}:${n + 1}`;
		// A whole-line comment. Leading-`#` lines are the file's prose; they carry no data.
		if (/^\s*#/.test(rawLine) || !rawLine.trim()) continue;

		const indent = rawLine.length - rawLine.trimStart().length;
		const body = stripTrailingComment(rawLine.trimStart()).trimEnd();
		if (!body) continue;

		if (indent === 0) {
			const c = body.indexOf(":");
			if (c === -1) throw new Error(`${where}: top-level line without a colon: ${body}`);
			const key = body.slice(0, c).trim();
			const rest = body.slice(c + 1).trim();
			if (key === "allow") {
				section = "allow";
				item = null;
			} else if (key === "controls") {
				section = "controls";
				item = null;
			} else if (key === "version") {
				doc.version = scalar(rest);
				section = "root";
				item = null;
			} else {
				throw new Error(`${where}: unknown top-level key "${key}" — this reader understands version, allow, controls`);
			}
			continue;
		}

		if (section === "root") throw new Error(`${where}: indented line outside allow/controls: ${body}`);

		if (body.startsWith("- ")) {
			item = {};
			(section === "allow" ? doc.allow : doc.controls).push(item);
			const first = body.slice(2).trim();
			const c = first.indexOf(":");
			if (c === -1) throw new Error(`${where}: list item without a key: ${first}`);
			item[first.slice(0, c).trim()] = readValue(first.slice(c + 1), where);
			continue;
		}

		if (!item) throw new Error(`${where}: a field before any list item: ${body}`);
		const c = body.indexOf(":");
		if (c === -1) throw new Error(`${where}: field without a colon: ${body}`);
		item[body.slice(0, c).trim()] = readValue(body.slice(c + 1), where);
	}
	return doc;
}

/**
 * @param {string} rest
 * @param {string} where
 * @returns {unknown}
 */
function readValue(rest, where) {
	const t = rest.trim();
	if (t.startsWith("[") || t.startsWith("{")) {
		try {
			return parseFlow(t);
		} catch (err) {
			throw new Error(`${where}: ${err instanceof Error ? err.message : String(err)}`);
		}
	}
	return scalar(t);
}

// ── the scanner ─────────────────────────────────────────────────────────────────────────────────

/**
 * One destructive call site found in the tree.
 * @typedef {{file: string, mutation: string, local?: string, kind: "action"|"authClient"|"fetch"}} Site
 */

/**
 * Find the destructive call sites in one source file.
 *
 * The rule for a server action is deliberately two-part — IMPORTED and CALLED — because either
 * half alone is wrong in a way that matters. Imported-only would count a re-export; called-only
 * would count a local helper that happens to share a destructive name, and this tree has several
 * (`removeNodes` is also a React Flow store method).
 *
 * @param {string} rel repo-relative path, for the finding
 * @param {string} source
 * @returns {{sites: Site[], refused: string|null}}
 */
export function scanSource(rel, source) {
	const { lines, unterminated } = stripCommentLines(source);
	// A block comment still open at EOF means the stripper has blanked live code. Reading the
	// result would under-report, and under-reporting is the direction that passes on the very
	// regression the guard exists to catch — so refuse the file loudly instead.
	if (unterminated) return { sites: [], refused: `${rel}: a block comment is still open at EOF — refusing to census a file this stripper cannot lex` };

	const code = lines.join("\n");
	/** @type {Site[]} */
	const sites = [];

	// ── imported identifiers, from any import in the file.
	//
	// An ALIASED import carries two names and the ledger may reasonably record either: the call
	// site reads `deleteThreadAction(…)` while `destructive-actions.yaml` records the exported
	// `deleteThread`, because "the identifier the click reaches" is the action's own name and the
	// alias is local decoration. Reporting only the local name made three real entries look
	// unaccounted (`deleteThreadAction`, `destroyRunnerAction`, `removeRunnerAction`) — a false
	// finding, which is the failure mode that gets a guard switched off.
	//
	// So a site carries `mutation` (the exported name, what the ledger should say) and `local`
	// (what the file actually calls), and the census accepts a ledger entry matching either.
	/** @type {Map<string, string>} local name → exported name */
	const imported = new Map();
	for (const m of code.matchAll(/import\s*(?:type\s*)?\{([^}]*)\}\s*from\s*["'][^"']+["']/g)) {
		for (const piece of m[1].split(",")) {
			const t = piece.trim();
			if (!t) continue;
			const parts = t.split(/\s+as\s+/);
			const exported = parts[0].trim();
			const local = (parts[1] ?? parts[0]).trim();
			if (local) imported.set(local, exported);
		}
	}

	for (const [local, exported] of imported) {
		const destructive =
			DESTRUCTIVE_VERB.test(local) || HIDDEN_VERBS.has(local) || DESTRUCTIVE_VERB.test(exported) || HIDDEN_VERBS.has(exported);
		if (!destructive) continue;
		// Called, not merely imported. `\b` before the name keeps `deleteFoo` from matching
		// `safeDeleteFoo`; the `(` after it is what makes it a call.
		//
		// OR handed, by name, to `useActionMutation` — the console's mutation contract (ADR 0005 D4,
		// lib/actions/use-action-mutation.ts). `useActionMutation(deleteRole, …)` is how a control
		// reaches the action once it moves onto that contract, and the hook is what calls it, so the
		// file has no `deleteRole(` of its own. Without this arm, moving a control onto the contract
		// read as DELETING it (#6129: `deleteRole`, `revokeGrant`). Any other indirect dispatch is still
		// unmatched (see OMISSIONS above).
		const called =
			new RegExp(`\\b${local}\\s*\\(`).test(code) ||
			new RegExp(`\\buseActionMutation\\s*\\(\\s*${local}\\s*[,)]`).test(code);
		if (called) sites.push({ file: rel, mutation: exported, local, kind: "action" });
	}

	// ── the auth client. Enumerated rather than verb-matched: they are not our names.
	for (const m of code.matchAll(/authClient\.organization\.([A-Za-z]+)\s*\(/g)) {
		if (AUTH_CLIENT_DESTRUCTIVE.has(m[1])) {
			sites.push({ file: rel, mutation: `authClient.organization.${m[1]}`, kind: "authClient" });
		}
	}

	// ── a bare fetch with a destructive verb. There is no identifier to grep, so the PATH is the
	// key and the method is read from the same call.
	for (const m of code.matchAll(/fetch\(\s*["'`]([^"'`$]+)["'`]\s*,\s*\{[^}]*method:\s*["'](DELETE|PUT|POST)["']/g)) {
		if (m[2] === "DELETE") sites.push({ file: rel, mutation: `${m[1]} DELETE`, kind: "fetch" });
	}

	return { sites, refused: null };
}

/**
 * Walk the scan roots.
 *
 * @param {{listDir: (dir: string) => string[], isDir: (p: string) => boolean, read: (p: string) => string}} io
 * @param {string[]} roots
 * @returns {{sites: Site[], refusals: string[], files: number}}
 */
export function collectSites(io, roots = SCAN_ROOTS) {
	/** @type {Site[]} */
	const sites = [];
	/** @type {string[]} */
	const refusals = [];
	let files = 0;

	/** @param {string} dir */
	const walk = (dir) => {
		for (const entry of io.listDir(dir)) {
			const full = path.posix.join(dir, entry);
			if (io.isDir(full)) {
				if (entry === "node_modules" || entry === ".next") continue;
				if (SCAN_EXCLUDE.includes(full)) continue;
				walk(full);
				continue;
			}
			if (!SCAN_EXT.has(path.extname(entry))) continue;
			// The suites are not the product. A spec naming `deleteProject` is describing a
			// control, not shipping one.
			if (/\.(test|spec)\.tsx?$/.test(entry)) continue;
			files++;
			const { sites: found, refused } = scanSource(full, io.read(full));
			if (refused) refusals.push(refused);
			sites.push(...found);
		}
	};
	for (const root of roots) walk(root);
	return { sites, refusals, files };
}

// ── the rules ───────────────────────────────────────────────────────────────────────────────────

/**
 * The census. Pure over its inputs so the self-test drives it with fixtures rather than the tree.
 *
 * @param {{registry: ReturnType<typeof parseRegistry>, sites: Site[], refusals?: string[], floor?: number, read?: (p: string) => string|null, required?: string[]}} args
 * @returns {string[]} problems; empty is a pass
 */
export function census({ registry, sites, refusals = [], floor = SITE_FLOOR, read, required = DESTROY_CLASS_REQUIRED }) {
	/** @type {string[]} */
	const problems = [...refusals];

	// ── the ledger's own shape. A malformed entry makes every rule below read the wrong thing.
	/** @type {Map<string, Record<string, any>>} */
	const byId = new Map();
	for (const c of registry.controls) {
		const id = String(c.id ?? "");
		if (!id) problems.push("a control with no `id` — the census and the spec both key on it");
		if (byId.has(id)) problems.push(`${id}: a duplicate entry — two rows for one control means one of them can never be reached`);
		byId.set(id, c);

		const status = String(c.status ?? "");
		if (!STATUSES.has(status)) problems.push(`${id}: status "${status}" is not one of ${[...STATUSES].join(" | ")}`);
		if ((status === "missing" || status === "inert") && !String(c.issue ?? "").trim()) {
			problems.push(`${id}: status "${status}" is a DEFECT recorded, and the field contract requires an \`issue\` naming the lane that flips it`);
		}
		if (!String(c.surface ?? "").trim()) problems.push(`${id}: no \`surface\` — the spec has nowhere to look for the control`);

		// `prod-qa` is the field the THIRD reader acts on, and it was the one field nothing here
		// checked. The skill refuses an unclassified entry — but it does so during a production
		// run, which is far too late to be the only place the question is asked.
		const prodQa = String(c["prod-qa"] ?? "").trim();
		if (!PROD_QA.has(prodQa)) {
			problems.push(
				`${id}: prod-qa "${prodQa}" is not one of ${[...PROD_QA].join(" | ")}. ` +
					"The production sweep reads this field to decide what it may open on alethialabs.io; an entry it cannot classify is one it has no ruling for.",
			);
		}
		// Only `skip` requires a reason, and the asymmetry is deliberate — see the field contract.
		// `skip` is the value that REMOVES a control from the sweep, so it is the one whose argument
		// has to survive; requiring one on the other two would make deleting an argument the
		// cheapest way to go green, which is the opposite of what this ledger is for.
		if (prodQa === "skip" && !String(c.reason ?? "").trim()) {
			problems.push(
				`${id}: prod-qa \`skip\` with no \`reason\`. The sweep repeats the reason beside the entry rather than re-deciding it, ` +
					"so an empty one reads to the next person as a decision already made — and `own-rows-only` on a subject with no own row is how that happens (#4517).",
			);
		}

		problems.push(...confirmClassProblems(id, c));
		problems.push(...rungProblems(id, c));

		const mutation = String(c.mutation ?? "");
		if (!mutation.trim()) {
			// An `inert` control genuinely HAS no mutation — that emptiness IS the recorded
			// finding, and `issue` (checked above) is what carries it. For every other status an
			// empty mutation is a to-do wearing an exemption's clothes, which is what the field
			// contract refuses.
			if (status !== "inert") {
				problems.push(
					`${id}: \`mutation\` is empty on a "${status}" control. The field contract calls that a to-do, not an exemption — ` +
						"pin the identifier the click reaches by reading `surface`. (An empty mutation is legitimate ONLY on an `inert` control, where nothing is reached at all.)",
				);
			}
		}
	}

	// ── the destroy class may grow, never shrink below the spec's six (see DESTROY_CLASS_REQUIRED).
	for (const id of required) {
		const c = byId.get(id);
		if (!c) {
			problems.push(
				`${id}: the spec names it destroy-class and the registry has no entry with that id. ` +
					"A renamed entry takes its tag with it — rename it here too; a deleted control is a spec change first.",
			);
		} else if (String(c.class ?? "") !== "destroy") {
			problems.push(
				`${id}: the spec names it destroy-class and the entry is not tagged \`class: destroy\`. ` +
					"Removing the tag is the one way to make a missing typed confirmation pass, so it is refused; record `typed_by` instead.",
			);
		}
	}

	// ── direction 2: LEDGER → TREE. The silent one.
	if (read) {
		// An `allow:` exemption is a ledger entry too, and it outlives its subject exactly as a
		// control does: `discardChanges` stayed exempted at a store #7168 deleted, suppressing
		// nothing and claiming the opposite. So each one must name a file that exists, a mutation
		// that occurs in it, and (below) a call site the scan actually found.
		for (const a of registry.allow) {
			const mutation = String(a.mutation ?? "");
			const surface = String(a.surface ?? "");
			if (!mutation || !surface) continue; // reported in direction 1
			const source = read(surface);
			if (source === null) {
				problems.push(`allow ${mutation} @ ${surface}: the file does not exist — the exemption outlived its subject. Delete it, or re-point it.`);
			} else if (!mutationOccursIn(mutation, source)) {
				problems.push(`allow ${mutation} @ ${surface}: \`${mutation}\` does not occur there — the exemption outlived its subject. Delete it, or re-point it.`);
			}
		}
		for (const c of registry.controls) {
			const id = String(c.id ?? "");
			const mutation = String(c.mutation ?? "");
			if (!mutation.trim()) continue; // already ruled on above
			const holder = String(c.mutation_surface ?? c.surface ?? "");
			if (!holder) continue; // already reported
			const source = read(holder);
			if (source === null) {
				problems.push(`${id}: \`${c.mutation_surface ? "mutation_surface" : "surface"}\` names ${holder}, which does not exist`);
				continue;
			}
			if (!mutationOccursIn(mutation, source)) {
				problems.push(
					`${id}: \`${mutation}\` does not occur in ${holder}. Either the control moved and the entry outlived it — ` +
						"which silently suppresses a real finding — or the mutation is reached from elsewhere and the entry needs a `mutation_surface`.",
				);
			} else if (definedLocallyIn(mutation, source)) {
				// The occurrence check alone accepts a LOCAL function of the same name, and that is
				// not a hypothetical: `billing.card.remove` recorded `removeBackup`, which is a
				// local handler in `payment-methods-card.tsx` that merely OPENS the confirm. The
				// entry read as accounted for while the mutation the click actually reaches
				// (`detachPaymentMethod`) was recorded nowhere. An occurrence is not an invocation.
				problems.push(
					`${id}: \`${mutation}\` is DEFINED in ${holder} rather than imported into it, so it is a local handler, not the mutation the click reaches. ` +
						"Record the server action / authClient method / fetch path it calls; a local name satisfies the occurrence check while measuring nothing.",
				);
			}
		}
	}

	// ── direction 1: TREE → LEDGER.
	/** @type {Map<string, Set<string>>} mutation → files the ledger accounts for */
	const ledgerSites = new Map();
	for (const c of registry.controls) {
		const mutation = String(c.mutation ?? "");
		if (!mutation.trim()) continue;
		const holder = String(c.mutation_surface ?? c.surface ?? "");
		if (!ledgerSites.has(mutation)) ledgerSites.set(mutation, new Set());
		ledgerSites.get(mutation)?.add(holder);
	}
	/** @type {Map<string, Set<string>>} */
	const allowed = new Map();
	for (const a of registry.allow) {
		const mutation = String(a.mutation ?? "");
		const surface = String(a.surface ?? "");
		const reason = String(a.reason ?? "").trim();
		if (!mutation || !surface) {
			problems.push("an `allow:` entry needs both a `mutation` and a `surface` — an exemption that names neither exempts everything");
			continue;
		}
		if (!reason) {
			problems.push(`allow ${mutation} @ ${surface}: an empty \`reason\` is refused. An exemption whose argument is missing reads to the next person as one already made.`);
		}
		if (!allowed.has(mutation)) allowed.set(mutation, new Set());
		allowed.get(mutation)?.add(surface);
		// An exemption that matches no call site exempts nothing — and reads as though it did. Asked
		// only when the census is over a real scan (`read` given), because a shape-only fixture run
		// passes no sites at all.
		if (read && !sites.some((s) => s.file === surface && (s.mutation === mutation || s.local === mutation))) {
			problems.push(
				`allow ${mutation} @ ${surface}: the scan finds no call site it exempts. An exemption that suppresses nothing reads as one that does — delete it.`,
			);
		}
	}

	for (const site of sites) {
		// Either name may be what the ledger recorded — see the aliased-import note in scanSource.
		const names = site.local && site.local !== site.mutation ? [site.mutation, site.local] : [site.mutation];
		const known = names.map((n) => ledgerSites.get(n)).find((s) => s !== undefined);
		if (names.some((n) => ledgerSites.get(n)?.has(site.file))) continue;
		if (names.some((n) => allowed.get(n)?.has(site.file))) continue;
		// A mutation the ledger knows, in a file it does not: the control was copied to a second
		// surface and only one of them is accounted for.
		if (known && known.size > 0) {
			problems.push(
				`${site.file}: calls \`${site.mutation}\`, which the registry records only at ${[...known].join(", ")}. ` +
					"A second call site is a second control — give it its own entry, or an `allow:` exemption with a reason.",
			);
			continue;
		}
		problems.push(
			`${site.file}: calls \`${site.mutation}\` and no registry entry accounts for it. ` +
				"Add one to apps/console/destructive-actions.yaml (with its confirmation, or `status: missing` and the issue that adds one).",
		);
	}

	// ── the floor. Last, so a real finding is never hidden behind it.
	if (sites.length < floor) {
		problems.push(
			`the census found ${sites.length} destructive call site(s), below the floor of ${floor}. ` +
				"Every rule above is of the form \"for each site found\", so a scan that matches nothing passes them all. " +
				"Find out what stopped matching — the scan roots, the import shape, or the verb table — rather than lowering the floor.",
		);
	}

	return problems;
}

/**
 * The confirmation shape and the destroy class of one entry (#6830).
 *
 *   · `confirm` is one of {@link CONFIRMS}. It was unchecked, and the live spec branches on it: a
 *     misspelt `confirm-dailog` would fall through to its `none`/`popover` arm and read the dialog
 *     it opened as stale evidence.
 *   · `class`, when present, is one of {@link CLASSES}.
 *   · `class: destroy` REQUIRES `confirm: typed` — or a `typed_by: "#<n>"` naming the board unit that
 *     makes it typed. That is recorded debt, not an exemption, and it fails in BOTH directions:
 *     `typed_by` on an entry that is already typed, or on one that is not destroy-class, is a
 *     ledger line that outlived its subject.
 *   · `confirm: typed` REQUIRES `confirm_action`: the destructive button is the thing the live spec
 *     asserts is DISABLED before anything is typed, and a typed entry without one asserts nothing.
 *
 * BOUND, stated: this reads what the entry DECLARES. Whether the dialog really refuses until the
 * name is typed is the live spec's to prove (`e2e/audit/destructive.spec.ts`), and a destructive
 * control nobody tagged is not asked at all — the tag is hand-assigned.
 *
 * @param {string} id
 * @param {Record<string, any>} c
 * @returns {string[]}
 */
export function confirmClassProblems(id, c) {
	/** @type {string[]} */
	const problems = [];
	const confirm = String(c.confirm ?? "");
	const klass = c.class === undefined ? "" : String(c.class);
	const typedBy = c.typed_by === undefined ? "" : String(c.typed_by).trim();

	if (!CONFIRMS.has(confirm)) {
		problems.push(`${id}: confirm "${confirm}" is not one of ${[...CONFIRMS].join(" | ")}`);
	}
	if (klass && !CLASSES.has(klass)) {
		problems.push(`${id}: class "${klass}" is not one of ${[...CLASSES].join(" | ")} — an unknown tag is refused, not ignored`);
	}
	if (confirm === "typed" && !String(c.confirm_action ?? "").trim()) {
		problems.push(`${id}: \`confirm: typed\` with no \`confirm_action\` — the spec asserts that button is disabled until the name is typed, and has nothing to assert.`);
	}
	if (klass === "destroy" && confirm !== "typed") {
		if (!typedBy) {
			problems.push(
				`${id}: \`class: destroy\` confirms with "${confirm}". A destroy-class control asks for its subject's name to be typed: ` +
					"move it to `ConfirmAction` at `severity: destroy` and declare `confirm: typed`, or record the board unit that will as `typed_by: \"#<n>\"`.",
			);
		} else if (!ISSUE_REF.test(typedBy)) {
			problems.push(`${id}: typed_by "${typedBy}" is not a board reference (\`#<n>\`)`);
		}
	}
	if (typedBy && confirm === "typed") {
		problems.push(`${id}: \`typed_by\` on an entry that already declares \`confirm: typed\` — the debt is paid; delete the line.`);
	}
	if (typedBy && klass !== "destroy") {
		problems.push(`${id}: \`typed_by\` on an entry that is not \`class: destroy\` — it records debt only the destroy class owes; delete the line.`);
	}
	return problems;
}

/**
 * The ladder rung of one entry (#10094, SPEC §3 and §7). Every problem is tagged `(ladder)`.
 *
 *   · `rung` is REQUIRED and one of {@link RUNGS}. `class: destroy` ⇒ `typed-consequences`.
 *   · `reversible: true` ⇒ `undo`: an action with an exact server reversal may not sit behind a dialog.
 *   · The rung must agree with `confirm` ({@link RUNG_CONFIRMS}), or name the board unit that moves
 *     the control as `rung_by: "#<n>"`. Debt, not exemption, in BOTH directions: `rung_by` on an
 *     entry that already agrees is refused.
 *   · `confirm_action` may not be a bare verb ({@link BARE_VERB}), or names the unit that renames it
 *     as `label_by: "#<n>"`; refused once the label has its noun.
 *   · `lane`, when present, is one of {@link LADDER_LANES}: whose surface the debt waits on.
 *
 * BOUND, stated: the rung is assigned by hand, as `class: destroy` is. Whether a control's real dialog
 * is the rung it declares is the live spec's to prove; whether an action is truly reversible is a
 * review question, and an untagged reversible action is not caught.
 *
 * @param {string} id
 * @param {Record<string, any>} c
 * @returns {string[]}
 */
export function rungProblems(id, c) {
	/** @type {string[]} */
	const problems = [];
	const tag = (/** @type {string} */ m) => problems.push(`${id}: (ladder) ${m}`);
	const rung = c.rung === undefined ? "" : String(c.rung).trim();
	const confirm = String(c.confirm ?? "");
	const rungBy = c.rung_by === undefined ? "" : String(c.rung_by).trim();
	const labelBy = c.label_by === undefined ? "" : String(c.label_by).trim();
	const label = String(c.confirm_action ?? "").trim();

	if (!rung) {
		tag("no `rung`. Every entry says which ladder rung it is on: undo | confirm | typed | typed-consequences | staged.");
		return problems;
	}
	if (!RUNGS.has(rung)) {
		tag(`rung "${rung}" is not one of ${[...RUNGS].join(" | ")}`);
		return problems;
	}
	if (c.class === "destroy" && rung !== "typed-consequences") {
		tag(`\`class: destroy\` is on rung "${rung}"; the destroy class is rung 3, \`typed-consequences\`.`);
	}
	// The registry's YAML reader yields scalars as strings, so `reversible: true` arrives as "true";
	// a fixture passes the boolean. Both are the one value; anything else is refused.
	const reversible = c.reversible === true || c.reversible === "true" ? true : c.reversible;
	if (reversible !== undefined && reversible !== true) {
		tag(`reversible "${String(c.reversible)}" — the only value is \`true\`; delete the line otherwise.`);
	}
	if (reversible === true && rung !== "undo") {
		tag(`\`reversible: true\` on rung "${rung}". An action with an exact reversal runs at once and offers Undo; it may not sit behind a dialog.`);
	}
	const agrees = RUNG_CONFIRMS[rung]?.has(confirm) ?? false;
	if (!agrees && !rungBy) {
		tag(`rung "${rung}" but \`confirm: ${confirm}\`. Move the control to its rung, or record the unit that will as \`rung_by: "#<n>"\`.`);
	}
	if (rungBy && !ISSUE_REF.test(rungBy)) tag(`rung_by "${rungBy}" is not a board reference (\`#<n>\`)`);
	if (rungBy && agrees) tag("`rung_by` on an entry whose `confirm` already matches its rung — the move is done; delete the line.");
	// A toggle reverses in place only if it IS a switch: the live spec flips it and flips it back by
	// its `aria-checked`, which a button does not carry. And the reversal is what licenses no dialog.
	if (confirm === "toggle") {
		const role = c.control && typeof c.control === "object" ? String(c.control.role ?? "") : "";
		if (role !== "switch") tag(`\`confirm: toggle\` on a control of role "${role}". A toggle is a switch that reverses in place; give it \`control: { role: switch, … }\` or another confirm.`);
		if (reversible !== true) tag("`confirm: toggle` without `reversible: true`. Running with no dialog is licensed by the exact reversal; record it.");
		if (c.confirm_action !== undefined || c.dialog_title !== undefined) tag("`confirm: toggle` names a dialog (`confirm_action`/`dialog_title`) it does not have; delete those lines.");
	}
	const bare = BARE_VERB.test(label);
	if (bare && !labelBy) {
		tag(`confirm button "${label}" is a bare verb. It repeats the title's verb and noun ("${label} channel"); or record the unit as \`label_by: "#<n>"\`.`);
	}
	if (labelBy && !ISSUE_REF.test(labelBy)) tag(`label_by "${labelBy}" is not a board reference (\`#<n>\`)`);
	if (labelBy && !bare) tag("`label_by` on an entry whose button already has its noun — delete the line.");
	if (c.lane !== undefined && !LADDER_LANES.has(String(c.lane))) {
		tag(`lane "${String(c.lane)}" is not one of ${[...LADDER_LANES].join(" | ")}`);
	}
	if (c.lane !== undefined && !rungBy && !labelBy) tag("`lane` with no ladder debt to wait on — delete the line.");
	return problems;
}

/**
 * The header's census, DERIVED rather than read.
 *
 * The registry opens with a sentence stating how many controls it holds and how they split by
 * status. That sentence is what people quote when they are deciding how much of the destructive
 * surface is covered, and it is the one claim in the file that nothing measured: the parser skips
 * `#` lines as prose, so the counts could — and did — drift away from the list directly beneath
 * them. #4517 found THREE disagreeing counts of one list, in the header, in the issue body, and in
 * the parse, none of which could be told apart by any gate. "Update it" had already been chosen
 * once, and is what produced that.
 *
 * So the counts stop being typed. This recounts them and compares, and it fails in BOTH directions
 * for the same reason `SITE_FLOOR` exists three screens up:
 *
 *   · DISAGREES — the loud one. The line says something the entries do not.
 *   · ABSENT — the silent one, and the one that matters. A rule of the form "if the line says X,
 *     check X" is satisfied by deleting the line, which would make the cheapest way to go green the
 *     one that destroys the claim. So no line is a failure, exactly as no call sites is.
 *
 * The status SET is compared too, not only the numbers: a status the line names that the entries do
 * not have (a category emptied and never struck out) and a status the entries have that the line
 * does not name (a category added and never counted) are both findings. A total that happens to
 * match while the split is wrong is precisely the arithmetic the old header got right by accident.
 *
 * @param {string} source raw registry YAML — the COMMENTS matter here, which is why this takes the
 *   text rather than the parsed document
 * @param {Record<string, any>[]} controls the parsed entries
 * @returns {string[]} problems; empty is a pass
 */
export function headerCensus(source, controls) {
	/** @type {Map<string, number>} */
	const counts = new Map();
	for (const c of controls) {
		const s = String(c.status ?? "?");
		counts.set(s, (counts.get(s) ?? 0) + 1);
	}
	// STATUSES order first, so the rendered line is deterministic and a re-run never produces a
	// different-but-equivalent string. A status outside the contract is reported by `census()`; it
	// is rendered here too, because an expected line that omitted it would be a lie about the file.
	const parts = [...STATUSES].filter((s) => counts.get(s)).map((s) => `${counts.get(s)} ${s}`);
	for (const [s, n] of counts) if (!STATUSES.has(s)) parts.push(`${n} ${s}`);
	const expected = `census: ${controls.length} controls — ${parts.join(", ")}`;

	/** @type {{n: number, value: string}[]} */
	const found = [];
	source.split("\n").forEach((line, i) => {
		const m = CENSUS_LINE.exec(line);
		if (m) found.push({ n: i + 1, value: `census: ${m[1]}` });
	});

	if (found.length === 0) {
		return [
			`${REGISTRY_PATH}: the header states no census. It is DERIVED, not optional — a rule that only checks a line that is present ` +
				`is one whose cheapest pass is deletion. Put this line back in the header comment:\n      #   ${expected}`,
		];
	}
	if (found.length > 1) {
		return [
			`${REGISTRY_PATH}: ${found.length} census lines (${found.map((f) => f.n).join(", ")}). One list has one size; two lines are two claims ` +
				"and a reader cannot tell which is the file's.",
		];
	}
	const [only] = found;
	if (only.value !== expected) {
		return [
			`${REGISTRY_PATH}:${only.n}: the header's census disagrees with the entries below it.\n` +
				`      header says: ${only.value}\n` +
				`      entries say: ${expected}\n` +
				"      Paste the second line over the first. Do not retype it — a hand-count is what rotted three times (#4517).",
		];
	}
	return [];
}

/**
 * Does `mutation` really occur in this source? Two shapes, because the registry carries two.
 *
 * @param {string} mutation
 * @param {string} source
 * @returns {boolean}
 */
export function mutationOccursIn(mutation, source) {
	const { lines, unterminated } = stripCommentLines(source);
	// Refusing here would be a silent pass; the caller's file-level refusal already covers a
	// truly unlexable file, and a ledger check reading a commented-out call is the safer error.
	const code = unterminated ? source : lines.join("\n");

	// The bare-fetch shape: `<path> <VERB>`. Match the PATH; the verb is documentation, because
	// there is no identifier to anchor on and the path is what a reader can chase.
	const fetchShape = mutation.match(/^(\S+)\s+(DELETE|PUT|POST)$/);
	if (fetchShape) return code.includes(fetchShape[1]);

	// A dotted path matches whole, or by its last segment — `authClient.organization.delete` is
	// also reached as `organization.delete` off a destructured client.
	if (mutation.includes(".")) {
		if (code.includes(mutation)) return true;
		const last = mutation.split(".").pop() ?? "";
		return new RegExp(`\\.${last}\\s*\\(`).test(code);
	}

	return new RegExp(`\\b${mutation}\\b`).test(code);
}

/**
 * Is `name` a function DEFINED in this source rather than imported into it? A dotted path or a
 * fetch shape can never be, so those are exempt.
 *
 * @param {string} name
 * @param {string} source
 * @returns {boolean}
 */
export function definedLocallyIn(name, source) {
	if (name.includes(".") || /\s+(DELETE|PUT|POST)$/.test(name)) return false;
	const { lines, unterminated } = stripCommentLines(source);
	const code = unterminated ? source : lines.join("\n");
	// Imported wins: a file may legitimately import `deleteFoo` and also shadow nothing.
	if (new RegExp(`import[^;]*\\b${name}\\b[^;]*from`).test(code)) return false;

	// A local DEFINITION is a function body authored here. A `const x = useStore(s => s.x)` is a
	// BINDING to something defined elsewhere, and the field contract explicitly admits a store
	// action as a mutation — `canvas.delete-resource` records `removeNodes`, bound exactly that way
	// in `collection-panel.tsx`, and it is correct. Matching every `const x =` flagged it, so the
	// two forms are separated rather than the rule being dropped: narrowing is the dangerous
	// direction here, and both halves are pinned by fixtures below.
	const declared = new RegExp(`(?:^|\\n)\\s*(?:export\\s+)?(?:async\\s+)?function\\s+${name}\\s*\\(`).test(code);
	const arrowOrFn = new RegExp(
		`(?:^|\\n)\\s*(?:export\\s+)?const\\s+${name}\\s*=\\s*(?:async\\s*)?(?:\\([^)]*\\)|[A-Za-z_$][\\w$]*)\\s*=>|(?:^|\\n)\\s*(?:export\\s+)?const\\s+${name}\\s*=\\s*(?:async\\s+)?function\\b`,
	).test(code);
	return declared || arrowOrFn;
}

// ── self-test ───────────────────────────────────────────────────────────────────────────────────

/**
 * Fixtures are STRINGS in this file, never files on disk — the same rule the sibling guards keep.
 * A fixture on disk is a file the tree's own guards then have to exempt, and an exemption is the
 * thing this script exists to make expensive.
 *
 * Every case is a MUTATION of a passing baseline: the assertion is that the guard's verdict FLIPS,
 * which is what proves the rule is load-bearing rather than merely present.
 */
function selfTest() {
	/** @type {{name: string, ok: boolean, detail?: string}[]} */
	const results = [];
	/** @param {string} name @param {boolean} ok @param {string} [detail] */
	const check = (name, ok, detail) => results.push({ name, ok, detail });

	const baseYaml = [
		"version: 1",
		"",
		"allow:",
		"  - mutation: cancelJob",
		"    surface: apps/console/lib/query/use-jobs-query.ts",
		"    reason: the query-hook delegate; the control is recorded where it is clicked",
		"",
		"controls:",
		"  - id: project.delete",
		"    route: /[org]/[project]/settings/general",
		"    surface: apps/console/components/settings/project-general.tsx",
		"    mutation: deleteProject",
		'    control: { role: button, name: "Delete" }',
		'    reach: [{ section: "Delete project" }]',
		"    confirm: alert-dialog",
		"    rung: confirm",
		"    status: confirmed",
		"    prod-qa: own-rows-only",
	].join("\n");

	const baseSource = [
		'import { deleteProject } from "@/app/server/actions/projects";',
		"export function ProjectGeneral() {",
		"  return <button onClick={() => deleteProject(id)}>Delete</button>;",
		"}",
	].join("\n");

	const surfaceFile = "apps/console/components/settings/project-general.tsx";
	const allowFile = "apps/console/lib/query/use-jobs-query.ts";
	const allowSource = 'import { cancelJob } from "@/app/server/actions/jobs";\nexport const useCancelJob = () => cancelJob(1);';
	/** @param {string} src @param {string|null} [allowSrc] */
	const readerFor =
		(src, allowSrc = allowSource) =>
		(/** @type {string} */ p) =>
			p === surfaceFile ? src : p === allowFile ? allowSrc : null;

	// ── the reader
	try {
		const doc = parseRegistry(baseYaml);
		check("the reader returns the controls and the allow block", doc.controls.length === 1 && doc.allow.length === 1);
		check("a flow map is parsed into fields", doc.controls[0].control?.name === "Delete");
		check("a flow sequence of flow maps is parsed", Array.isArray(doc.controls[0].reach) && doc.controls[0].reach[0]?.section === "Delete project");
	} catch (err) {
		check("the reader parses the baseline", false, String(err));
	}

	check(
		"an unknown top-level key RAISES rather than being skipped",
		(() => {
			try {
				parseRegistry("version: 1\nsurprise:\n  - id: x\n");
				return false;
			} catch {
				return true;
			}
		})(),
	);
	check(
		"an unterminated flow map RAISES rather than yielding a partial control",
		(() => {
			try {
				parseRegistry(`${baseYaml}\n    fixture: { a: b\n`);
				return false;
			} catch {
				return true;
			}
		})(),
	);
	check(
		'a `#` inside a quoted scalar is NOT read as a comment',
		parseRegistry('version: 1\ncontrols:\n  - id: a\n    dialog_title: "Delete #1?"\n').controls[0].dialog_title === "Delete #1?",
	);

	// ── the baseline passes
	const registry = parseRegistry(baseYaml);
	const { sites: surfaceSites } = scanSource(surfaceFile, baseSource);
	check("the baseline finds the call site", surfaceSites.length === 1 && surfaceSites[0].mutation === "deleteProject");
	const { sites: allowSites } = scanSource(allowFile, allowSource);
	check("…and the exempted delegate's call site", allowSites.length === 1 && allowSites[0].mutation === "cancelJob");
	const sites = [...surfaceSites, ...allowSites];
	const basePass = census({ registry, sites, floor: 1, read: readerFor(baseSource), required: [] });
	check("the baseline is clean", basePass.length === 0, basePass.join(" · "));

	// ── the `allow:` ledger fails in BOTH directions (#6830). The regression is the real one: the
	// `discardChanges` exemption outlived the store #7168 deleted and nothing noticed.
	check(
		"an `allow:` entry whose file is GONE fails",
		census({ registry, sites: surfaceSites, floor: 1, read: readerFor(baseSource, null), required: [] }).some((p) => p.includes("the file does not exist")),
	);
	check(
		"an `allow:` entry whose mutation no longer occurs in its file fails",
		census({ registry, sites: surfaceSites, floor: 1, read: readerFor(baseSource, "export const useCancelJob = () => null;"), required: [] }).some((p) =>
			p.includes("does not occur there"),
		),
	);
	check(
		"an `allow:` entry that exempts no call site the scan found fails",
		census({ registry, sites: surfaceSites, floor: 1, read: readerFor(baseSource), required: [] }).some((p) => p.includes("finds no call site it exempts")),
	);

	// ── the ladder rung (#10094). Each case flips ONE field of a passing row.
	{
		/** @param {Record<string, unknown>} c */
		const ladder = (c) => rungProblems("x", { confirm: "alert-dialog", rung: "confirm", confirm_action: "Delete role", ...c });
		check("an entry on the rung its confirm stands for passes", ladder({}).length === 0, ladder({}).join(" · "));
		check("an entry with no rung FAILS", ladder({ rung: undefined }).some((p) => p.includes("no `rung`")));
		check("an unknown rung FAILS", ladder({ rung: "maybe" }).some((p) => p.includes("is not one of")));
		check("a destroy-class entry below rung 3 FAILS", ladder({ class: "destroy" }).some((p) => p.includes("destroy class is rung 3")));
		check("a reversible action behind a dialog FAILS", ladder({ reversible: true }).some((p) => p.includes("may not sit behind a dialog")));
		check("a rung its confirm disagrees with FAILS", ladder({ rung: "undo" }).some((p) => p.includes("Move the control")));
		check("…and passes while a unit owns the move", ladder({ rung: "undo", rung_by: "#1" }).length === 0);
		check("a `rung_by` on an entry already moved FAILS", ladder({ rung_by: "#1" }).some((p) => p.includes("the move is done")));
		check("a bare-verb confirm button FAILS", ladder({ confirm_action: "Delete" }).some((p) => p.includes("bare verb")));
		check("…and passes while a unit owns the rename", ladder({ confirm_action: "Delete", label_by: "#1" }).length === 0);
		check("a `label_by` on a button with its noun FAILS", ladder({ label_by: "#1" }).some((p) => p.includes("already has its noun")));
		check("a `lane` with no debt FAILS", ladder({ lane: "jobs" }).some((p) => p.includes("no ladder debt")));
		check("an unknown lane FAILS", ladder({ rung: "undo", rung_by: "#1", lane: "x" }).some((p) => p.includes("is not one of")));
		/** A passing `confirm: toggle` row, as audit-stream.destination.pause declares it. */
		const toggle = (c) =>
			rungProblems("x", { confirm: "toggle", rung: "undo", reversible: true, control: { role: "switch", name: "Streaming to x" }, ...c });
		check("a reversible switch on rung 0 declaring `toggle` passes", toggle({}).length === 0, toggle({}).join(" · "));
		check("a toggle that is not a switch FAILS", toggle({ control: { role: "button", name: "Pause" } }).some((p) => p.includes("is a switch that reverses in place")));
		check("`reversible: true` as the registry reader yields it (a string) passes", toggle({ reversible: "true" }).length === 0);
		check("a reversible that is not true FAILS", toggle({ reversible: "yes" }).some((p) => p.includes("the only value is")));
		check("a toggle not recorded reversible FAILS", toggle({ reversible: undefined }).some((p) => p.includes("without `reversible: true`")));
		check("a toggle naming a dialog FAILS", toggle({ confirm_action: "Pause streaming" }).some((p) => p.includes("names a dialog")));
		check("a toggle on a dialog rung FAILS", toggle({ rung: "confirm", reversible: undefined }).some((p) => p.includes("Move the control")));
	}

	// ── the destroy class and `confirm: typed` (#6830). Each case flips ONE field of a passing row.
	{
		const row = (/** @type {string[]} */ extra) =>
			[
				"version: 1",
				"controls:",
				"  - id: org.delete",
				"    surface: s.tsx",
				"    mutation: x",
				"    status: confirmed",
				"    prod-qa: skip",
				"    reason: r",
				'    confirm_action: "Delete organization"',
				...extra.map((l) => `    ${l}`),
			].join("\n");
		/** @param {string[]} extra @param {string[]} [required] */
		const destroyProblems = (extra, required = ["org.delete"]) =>
			census({ registry: parseRegistry(row(extra)), sites: [], floor: 0, required }).filter(
				(p) => !p.includes("floor") && !p.includes("(ladder)"),
			);
		const typedOk = destroyProblems(["confirm: typed", "class: destroy"]);
		check("a destroy-class entry declaring `confirm: typed` passes", typedOk.length === 0, typedOk.join(" · "));
		const debtOk = destroyProblems(["confirm: alert-dialog", "class: destroy", 'typed_by: "#6824"']);
		check("…and so does one recording the unit that types it", debtOk.length === 0, debtOk.join(" · "));
		check(
			"a destroy-class entry that is NOT typed and records no unit FAILS",
			destroyProblems(["confirm: alert-dialog", "class: destroy"]).some((p) => p.includes("asks for its subject's name to be typed")),
		);
		check(
			"a `typed_by` that is not a board reference FAILS",
			destroyProblems(["confirm: popover", "class: destroy", "typed_by: soon"]).some((p) => p.includes("is not a board reference")),
		);
		check(
			"a `typed_by` on an entry already typed FAILS — the debt outlived its subject",
			destroyProblems(["confirm: typed", "class: destroy", 'typed_by: "#1"']).some((p) => p.includes("the debt is paid")),
		);
		check(
			"a `typed_by` on an entry that is not destroy-class FAILS",
			destroyProblems(["confirm: alert-dialog", 'typed_by: "#1"'], []).some((p) => p.includes("not `class: destroy`")),
		);
		check(
			"a spec-named destroy entry with its tag REMOVED fails, so deletion is not the cheap escape",
			destroyProblems(["confirm: alert-dialog"]).some((p) => p.includes("is not tagged `class: destroy`")),
		);
		check(
			"a spec-named destroy entry that is MISSING from the registry fails",
			destroyProblems(["confirm: typed", "class: destroy"], ["org.delete", "project.delete"]).some((p) => p.startsWith("project.delete: the spec names it destroy-class")),
		);
		check(
			"an unknown class FAILS rather than being ignored",
			destroyProblems(["confirm: typed", "class: destroy-ish"], []).some((p) => p.includes('class "destroy-ish" is not one of')),
		);
		check(
			"an unknown confirm FAILS rather than falling through to the `none` arm",
			destroyProblems(["confirm: confirm-dailog"], []).some((p) => p.includes('confirm "confirm-dailog" is not one of')),
		);
		check(
			"a `confirm: typed` entry with no `confirm_action` FAILS — the spec would have no button to find disabled",
			census({
				registry: parseRegistry("version: 1\ncontrols:\n  - id: a\n    surface: s.tsx\n    mutation: x\n    status: confirmed\n    prod-qa: own-rows-only\n    confirm: typed\n"),
				sites: [],
				floor: 0,
				required: [],
			}).some((p) => p.includes("with no `confirm_action`")),
		);
	}

	// ── direction 1: an unlisted destructive call site FAILS
	const strayFile = "apps/console/components/settings/danger.tsx";
	const { sites: stray } = scanSource(
		strayFile,
		'import { deleteFoo } from "@/app/server/actions/foo";\nexport const X = () => deleteFoo(1);',
	);
	check("an unlisted `deleteFoo(` is found", stray.length === 1);
	check(
		"…and it FAILS the census",
		census({ registry, sites: [...sites, ...stray], floor: 1, read: readerFor(baseSource) }).some((p) => p.includes("no registry entry accounts for it")),
	);

	// ── direction 1: imported-but-not-called is NOT a site
	check(
		"an imported-but-never-called destructive action is not a call site",
		scanSource(strayFile, 'import { deleteFoo } from "@/app/server/actions/foo";\nexport const X = 1;').sites.length === 0,
	);
	// ── direction 1: an action handed to the mutation contract IS a site (#6129)
	check(
		"a destructive action handed by name to useActionMutation is a call site",
		scanSource(
			strayFile,
			'import { deleteFoo } from "@/app/server/actions/foo";\nconst m = useActionMutation(deleteFoo, { invalidates: [] });',
		).sites.length === 1,
	);
	check(
		"...but a different action handed to useActionMutation does not make an unused import a site",
		scanSource(
			strayFile,
			'import { deleteFoo, deleteFooBar } from "@/app/server/actions/foo";\nconst m = useActionMutation(deleteFooBar, { invalidates: [] });',
		).sites.map((x) => x.mutation).join(",") === "deleteFooBar",
	);
	// ── direction 1: called-but-not-imported is NOT a site
	check(
		"a local helper sharing a destructive name is not a call site",
		scanSource(strayFile, "function removeNodes(a) { return a; }\nremoveNodes([]);").sites.length === 0,
	);

	// ── direction 2: an entry whose surface lacks the call FAILS
	check(
		"an entry whose surface no longer contains its mutation FAILS",
		census({ registry, sites, floor: 1, read: readerFor("export const ProjectGeneral = () => null;") }).some((p) => p.includes("does not occur in")),
	);
	check(
		"…and a commented-out call does not rescue it",
		census({ registry, sites, floor: 1, read: readerFor("// deleteProject(id)\nexport const X = () => null;") }).some((p) => p.includes("does not occur in")),
	);

	// ── the floor
	check(
		"zero sites FAILS rather than passing vacuously",
		census({ registry, sites: [], floor: 1, read: readerFor(baseSource) }).some((p) => p.includes("below the floor")),
	);
	check(
		"a census below the floor FAILS even with no other finding",
		census({ registry, sites, floor: 99, read: readerFor(baseSource) }).some((p) => p.includes("below the floor")),
	);

	// ── the ledger's own shape
	/** @param {string} yaml */
	const shapeProblems = (yaml) => census({ registry: parseRegistry(yaml), sites: [], floor: 0, read: () => null });
	check(
		"an empty `mutation` on a non-inert control FAILS",
		shapeProblems("version: 1\ncontrols:\n  - id: a\n    surface: s.tsx\n    mutation: \"\"\n    status: missing\n    issue: \"#1\"\n").some((p) => p.includes("to-do, not an exemption")),
	);
	check(
		"…but an empty `mutation` on an INERT control is legitimate",
		!shapeProblems("version: 1\ncontrols:\n  - id: a\n    surface: s.tsx\n    mutation: \"\"\n    status: inert\n    issue: \"#4273\"\n").some((p) => p.includes("to-do, not an exemption")),
	);
	check(
		"an inert control with no `issue` FAILS",
		shapeProblems("version: 1\ncontrols:\n  - id: a\n    surface: s.tsx\n    mutation: \"\"\n    status: inert\n").some((p) => p.includes("requires an `issue`")),
	);
	check(
		"an unknown status FAILS",
		shapeProblems("version: 1\ncontrols:\n  - id: a\n    surface: s.tsx\n    mutation: x\n    status: probably-fine\n").some((p) => p.includes("is not one of")),
	);
	check(
		"a duplicate id FAILS",
		shapeProblems("version: 1\ncontrols:\n  - id: a\n    surface: s.tsx\n    mutation: x\n    status: confirmed\n  - id: a\n    surface: t.tsx\n    mutation: y\n    status: confirmed\n").some((p) => p.includes("duplicate entry")),
	);
	check(
		"an `allow:` entry with an empty reason FAILS",
		shapeProblems("version: 1\nallow:\n  - mutation: x\n    surface: s.ts\n    reason: \"\"\ncontrols:\n  - id: a\n    surface: s.tsx\n    mutation: x\n    status: confirmed\n").some((p) => p.includes("empty `reason` is refused")),
	);

	// ── the hidden-verb table is wired into the scanner, not merely declared
	check(
		"a HIDDEN verb is found even though it does not match DESTRUCTIVE_VERB",
		(() => {
			const name = "setMemberSuspended";
			if (DESTRUCTIVE_VERB.test(name)) return false; // the premise of the table
			return scanSource("apps/console/components/x.tsx", `import { ${name} } from "@/app/server/actions/members";\nexport const X = () => ${name}(1);`).sites.length === 1;
		})(),
	);
	check(
		"every HIDDEN_VERBS entry carries a reason",
		[...HIDDEN_VERBS.values()].every((r) => r.trim().length > 0),
	);

	// ── an occurrence is not an invocation. The regression fixture is the real one: `removeBackup`
	// is a local handler that opens a confirm, and recording it satisfied the occurrence check
	// while the mutation the click reaches went unrecorded.
	{
		const localHandler = [
			'import { detachPaymentMethod } from "@/app/server/actions/billing";',
			"function removeBackup(card) { setConfirmRemove(card); }",
			"const onConfirm = () => detachPaymentMethod(card.id);",
		].join("\n");
		check("a LOCAL function of the mutation's name is not the mutation", definedLocallyIn("removeBackup", localHandler));
		check("…and an IMPORTED action of the same name is not flagged", !definedLocallyIn("detachPaymentMethod", localHandler));
		check(
			"…so an entry recording the local handler FAILS the census",
			census({
				registry: parseRegistry("version: 1\ncontrols:\n  - id: billing.card.remove\n    surface: c.tsx\n    mutation: removeBackup\n    status: confirmed\n"),
				sites: [],
				floor: 0,
				read: () => localHandler,
			}).some((p) => p.includes("is a local handler")),
		);
		check(
			"…while the corrected entry passes",
			!census({
				registry: parseRegistry("version: 1\ncontrols:\n  - id: billing.card.remove\n    surface: c.tsx\n    mutation: detachPaymentMethod\n    status: confirmed\n"),
				sites: [],
				floor: 0,
				read: () => localHandler,
			}).some((p) => p.includes("local handler")),
		);
		check("a dotted authClient path is never read as a local definition", !definedLocallyIn("authClient.organization.delete", "const authClient = x;"));
		// The narrowing, pinned in BOTH directions. A store binding is not a local definition — the
		// field contract admits a store action as a mutation, and `canvas.delete-resource` records
		// one. But an arrow-function handler of the same shape still IS one, or the narrowing would
		// have quietly reopened the hole it was cut from.
		check(
			"a store selector binding is NOT a local definition",
			!definedLocallyIn("removeNodes", "const removeNodes = useCanvasStore((s) => s.removeNodes);"),
		);
		check(
			"…and neither is a plain call binding",
			!definedLocallyIn("cancelJob", "const cancelJob = useJobsQuery().cancelJob;"),
		);
		check(
			"…but an arrow-function handler still IS one",
			definedLocallyIn("removeThing", "const removeThing = (id) => { setConfirm(id); };"),
		);
		check(
			"…including an async arrow handler",
			definedLocallyIn("removeThing", "const removeThing = async (id) => { setConfirm(id); };"),
		);
		check(
			"…and a bare `async function` declaration",
			definedLocallyIn("bulkRemove", "async function bulkRemove() { await authClient.organization.removeMember({}); }"),
		);
	}

	// ── the exclusions. Exclusion is the direction that passes on a real regression, so each is
	// pinned BOTH ways: the excluded tree is skipped, and an identical file one directory over is
	// still found. A one-sided test here would go green on an exclusion that had swallowed the
	// console.
	{
		const call = 'import { deleteFoo } from "@/app/server/actions/foo";\nexport const X = () => deleteFoo(1);';
		/** @param {string[]} files */
		const io = (files) => ({
			listDir: (/** @type {string} */ d) => {
				const kids = new Set();
				for (const f of files) {
					if (!f.startsWith(`${d}/`)) continue;
					kids.add(f.slice(d.length + 1).split("/")[0]);
				}
				return [...kids];
			},
			isDir: (/** @type {string} */ p) => files.some((f) => f.startsWith(`${p}/`)),
			read: () => call,
		});
		const inApi = collectSites(io(["apps/console/app/api/cli/route.ts"]), ["apps/console/app"]);
		check("a destructive call in app/api is NOT a control (no click, no dialog)", inApi.sites.length === 0);
		const inServer = collectSites(io(["apps/console/app/server/actions/foo.ts"]), ["apps/console/app"]);
		check("a destructive call in app/server is NOT a control (it is the definition)", inServer.sites.length === 0);
		const inPage = collectSites(io(["apps/console/app/(private)/x/page.tsx"]), ["apps/console/app"]);
		check("…but the SAME call in a routed page IS still found — the exclusion is two directories, not the tree", inPage.sites.length === 1);
		const inLib = collectSites(io(["apps/console/lib/query/use-x-query.ts"]), ["apps/console/lib"]);
		check("…and a store or query hook IS scanned, which is where presentational controls delegate", inLib.sites.length === 1);
	}

	// ── a file the stripper cannot lex is REFUSED, not read short
	check(
		"an unterminated block comment refuses the file rather than under-reporting",
		scanSource("apps/console/components/x.tsx", "/* open\nimport { deleteFoo } from \"a\";\ndeleteFoo();").refused !== null,
	);

	// ── the auth client
	check(
		"an enumerated authClient method is a site",
		scanSource("apps/console/components/x.tsx", "authClient.organization.removeMember({});").sites[0]?.mutation === "authClient.organization.removeMember",
	);
	check(
		"a NON-destructive authClient method is not",
		scanSource("apps/console/components/x.tsx", "authClient.organization.list({});").sites.length === 0,
	);
	check(
		"a dotted mutation is matched by its last segment too",
		mutationOccursIn("authClient.organization.delete", "const { organization } = client;\norganization.delete();"),
	);

	// ── the bare-fetch shape
	check(
		"a bare DELETE fetch is a site keyed on its path",
		scanSource("apps/console/components/x.tsx", 'fetch("/api/org/logo", { method: "DELETE" });').sites[0]?.mutation === "/api/org/logo DELETE",
	);
	check("…and the ledger matches it on the path", mutationOccursIn("/api/org/logo DELETE", 'fetch("/api/org/logo", { method: "DELETE" })'));

	// ── prod-qa, the field the third reader acts on
	check(
		"an entry with no `prod-qa` FAILS",
		shapeProblems("version: 1\ncontrols:\n  - id: a\n    surface: s.tsx\n    mutation: x\n    status: confirmed\n").some((p) => p.includes("is not one of open-cancel")),
	);
	check(
		"an unknown `prod-qa` FAILS",
		shapeProblems("version: 1\ncontrols:\n  - id: a\n    surface: s.tsx\n    mutation: x\n    status: confirmed\n    prod-qa: probably-fine\n").some((p) => p.includes("is not one of open-cancel")),
	);
	check(
		"a `skip` with no `reason` FAILS",
		shapeProblems("version: 1\ncontrols:\n  - id: a\n    surface: s.tsx\n    mutation: x\n    status: confirmed\n    prod-qa: skip\n").some((p) => p.includes("with no `reason`")),
	);
	check(
		"…but `own-rows-only` with no `reason` is legitimate",
		!shapeProblems("version: 1\ncontrols:\n  - id: a\n    surface: s.tsx\n    mutation: x\n    status: confirmed\n    prod-qa: own-rows-only\n").some((p) => p.includes("with no `reason`")),
	);

	// ── the header's census, DERIVED. Every fixture header below is hand-typed on purpose: it is
	// the ORACLE, and one generated by the same code it checks would move with it and prove nothing.
	const censusBody = [
		"",
		"version: 1",
		"",
		"controls:",
		"  - id: a",
		"    surface: s.tsx",
		"    mutation: x",
		"    status: confirmed",
		"    prod-qa: own-rows-only",
		"  - id: b",
		"    surface: t.tsx",
		"    mutation: y",
		"    status: missing",
		'    issue: "#1"',
		"    prod-qa: own-rows-only",
	].join("\n");
	/** @param {string[]} header */
	const censusProblems = (header) => {
		const yaml = header.join("\n") + censusBody;
		return headerCensus(yaml, parseRegistry(yaml).controls);
	};
	const truthful = ["#   census: 2 controls — 1 confirmed, 1 missing"];

	check("a census line that agrees with the entries PASSES", censusProblems(truthful).length === 0);
	check(
		"a census line whose TOTAL is wrong FAILS",
		censusProblems(["#   census: 41 controls — 1 confirmed, 1 missing"]).some((p) => p.includes("disagrees with the entries")),
	);
	check(
		"a census line whose total is right but whose SPLIT is wrong FAILS",
		censusProblems(["#   census: 2 controls — 2 confirmed"]).some((p) => p.includes("disagrees with the entries")),
	);
	check(
		"a census line naming a status the entries no longer have FAILS",
		censusProblems(["#   census: 2 controls — 1 confirmed, 1 missing, 0 inert"]).some((p) => p.includes("disagrees with the entries")),
	);
	check(
		"an ABSENT census line FAILS rather than passing vacuously",
		censusProblems(["# no census here, only prose"]).some((p) => p.includes("states no census")),
	);
	check(
		"the header's PROSE use of the word is not mistaken for the census line",
		censusProblems(["#   · check-destructive-actions.mjs — the STATIC census: every call site has an entry"]).some((p) => p.includes("states no census")),
	);
	check(
		"TWO census lines FAIL — one list has one size",
		censusProblems([...truthful, ...truthful]).some((p) => p.includes("2 census lines")),
	);
	check(
		"the failure NAMES the line to paste, so the fix is not another hand-count",
		censusProblems(["#   census: 41 controls — 22 confirmed"]).some((p) => p.includes("census: 2 controls — 1 confirmed, 1 missing")),
	);

	const failed = results.filter((r) => !r.ok);
	for (const r of results) {
		if (r.ok) console.log(`ok   - ${r.name}`);
		else console.error(`FAIL - ${r.name}${r.detail ? ` — ${r.detail}` : ""}`);
	}
	console.log(`\n  ${results.length - failed.length} passed, ${failed.length} failed`);
	return failed.length === 0;
}

// ── main ────────────────────────────────────────────────────────────────────────────────────────

/** @param {string} p @returns {string|null} */
function readRepo(p) {
	try {
		return readFileSync(path.join(REPO, p), "utf8");
	} catch {
		return null;
	}
}

function main() {
	const argv = process.argv.slice(2);
	if (argv.includes("--help") || argv.includes("-h")) {
		console.log("node scripts/check-destructive-actions.mjs [--self-test] [--json]");
		return 0;
	}
	if (argv.includes("--self-test")) return selfTest() ? 0 : 1;

	const source = readRepo(REGISTRY_PATH);
	if (source === null) {
		console.error(`::error::${REGISTRY_PATH} is missing — the registry is the census's denominator, and its absence is a failure, not an empty run.`);
		return 2;
	}
	/** @type {ReturnType<typeof parseRegistry>} */
	let registry;
	try {
		registry = parseRegistry(source);
	} catch (err) {
		console.error(`::error::${REGISTRY_PATH} could not be read: ${err instanceof Error ? err.message : String(err)}`);
		return 2;
	}

	const io = {
		listDir: (/** @type {string} */ d) => {
			try {
				return readdirSync(path.join(REPO, d));
			} catch {
				return [];
			}
		},
		isDir: (/** @type {string} */ p) => {
			try {
				return statSync(path.join(REPO, p)).isDirectory();
			} catch {
				return false;
			}
		},
		read: (/** @type {string} */ p) => readRepo(p) ?? "",
	};

	// A scan root that resolves to nothing is a moved tree, not an empty one.
	for (const root of SCAN_ROOTS) {
		if (!io.isDir(root)) {
			console.error(`::error::scan root ${root} is not a directory — the console tree moved and this census is measuring nothing.`);
			return 2;
		}
	}

	// The registry, through THIS reader, for the live spec. `e2e/audit/manifest.ts` reads
	// `console-routes.mjs` the same way — a subprocess rather than an import — because a spec and a
	// repo script do not share a module system, and a second reader of one list is the disagreement
	// the registry exists to prevent, one level down.
	if (argv.includes("--registry-json")) {
		console.log(JSON.stringify(registry, null, 2));
		return 0;
	}

	const { sites, refusals, files } = collectSites(io);
	if (argv.includes("--json")) {
		console.log(JSON.stringify({ files, sites, controls: registry.controls.length, allow: registry.allow.length }, null, 2));
		return 0;
	}

	// The header's census reads the raw TEXT, so it is asked here rather than inside `census()`,
	// which is pure over the parsed document and knows nothing about the file's comments.
	const problems = [...census({ registry, sites, refusals, read: readRepo }), ...headerCensus(source, registry.controls)];
	const statuses = registry.controls.reduce((acc, c) => {
		const s = String(c.status ?? "?");
		acc[s] = (acc[s] ?? 0) + 1;
		return acc;
	}, /** @type {Record<string, number>} */ ({}));

	if (problems.length) {
		for (const p of problems) console.error(`::error::check-destructive-actions: ${p}`);
		console.error(
			`\n✗ check-destructive-actions: ${problems.length} finding(s) over ${sites.length} call site(s) in ${files} file(s) ` +
				`against ${registry.controls.length} registry entries.`,
		);
		return 1;
	}

	console.log(
		`✓ check-destructive-actions: ${sites.length} destructive call site(s) across ${files} scanned file(s), ` +
			`every one accounted for by ${REGISTRY_PATH} — ${registry.controls.length} entries (` +
			`${Object.entries(statuses).map(([k, v]) => `${v} ${k}`).join(", ")}), ${registry.allow.length} allowed with reasons. ` +
			`Floor ${SITE_FLOOR}.`,
	);
	return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
	process.exit(main());
}
