#!/usr/bin/env node
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
//
// THREE LISTS OF REQUIRED CHECKS HAVE TO AGREE, AND NOTHING COMPARED THEM (#3180).
//
//   infra/github/variables.tf   `required_status_checks`, filtered per ruleset in main.tf
//   .mergify.yml                the dev queue's `merge_conditions` AND `merge_protections`
//   the live rulesets           GitHub state, not in the tree
//
// It has since grown two more questions, each about a different way a list can be wrong rather than
// merely out of step, and each with its own section below. The FOURTH asks whether a required
// context has ever gone green (#4510). The FIFTH asks whether the release-gate leg names typed into
// `infra/github` are the ones .github/workflows/release-gate.yml derives (#4438) — a fifth list,
// and the only one of the five that is not a list of CHECKS but a list of LEGS the checks are
// rendered from. So the header above is the original three; the file guards five.
//
// A SIXTH question is not about checks at all (#4942): what REVIEW each branch requires, and whether
// a document in the tree claims a review control the ruleset does not have. Its own section, below
// the fourth, states its bound — the claims it holds are an enumerated list.
//
// The SEVENTH and EIGHTH (#7654) sit just above the self-test. The seventh asks whether a workflow
// that reports a context protect-main requires can be triggered by an event whose run supersedes a
// decided one on the same sha (release-gate.yml's `labeled` did, and release PRs went unmergeable).
// The eighth holds the maintainer's `require_extra_approval_for_unattributed_changes = false`: in the
// tree, that infra/github re-asserts it after every ruleset write; under `--live`, that it is false.
//
// The NINTH (#8572), last before the self-test, is in-tree only: every workflow that triggers on
// `pull_request_target` is allowed by an Actions event policy declared in infra/github/main.tf, since
// GitHub now blocks that event on public repos without one and a blocked run says nothing.
//
// Measured 2026-08-28: the live `protect-dev` ruleset was last updated 2026-07-29 and carries 9
// contexts; the HCL names 11 for dev. So the repository had been carrying written-down requirements
// that nothing enforced, for a month. That is the SECOND occurrence — .mergify.yml's own header
// records the first ("the enforcement lived only in unapplied infra/github HCL"). A defect class
// that recurs after being written down in a comment needs a check, not a better comment.
//
// ── THE DIRECTIONS ARE NOT SYMMETRIC, and that is the whole design ────────────────────────────────
//
// It is tempting to say "the two lists must be equal". They must not be, and treating them as a set
// comparison hides the only direction that can actually hurt anyone.
//
//   HCL ∖ MERGIFY — a check the dev ruleset requires and Mergify does not wait for. Mergify queues
//   the PR, decides it is mergeable, and GitHub REFUSES the merge because the ruleset is unsatisfied
//   (protect-dev has no bypass actors — verified against the live ruleset, `bypass_actors: []`). The
//   result is a stuck queue entry with no visible cause: nothing is red, and nothing merges. This is
//   the direction .mergify.yml's own note warns about, and it is NEVER legitimate. Undeclarable.
//
//   MERGIFY ∖ HCL — a check Mergify waits for that the ruleset does not yet require. This is the
//   repo's DOCUMENTED ordering ("listed here BEFORE it is required in branch protection,
//   deliberately"), and it is safe: Mergify simply holds the PR until the check is green. It is
//   allowed, but it must be DECLARED with a reason, because the state is meant to be temporary and
//   an undeclared one is indistinguishable from a forgotten one.
//
// So this is not a lint about tidiness. One direction is a production hazard, the other is a
// deliberate migration step, and the check exists to keep them apart.
//
// ── WHAT IT REFUSES TO GUESS ──────────────────────────────────────────────────────────────────────
//
// Every parse has a shape it recognises and fails on anything else. A guard that cannot find what it
// is looking for must not report "nothing wrong" — that is the same green-on-blindness defect this
// repo has now shipped several fixes for. Concretely: an unparseable dev filter, a ruleset wired to
// an expression this script does not model, an empty context list, or a Mergify block that yields no
// checks are all HARD ERRORS, not quiet passes.
//
// ── THE LIVE HALF ─────────────────────────────────────────────────────────────────────────────────
//
// `--live` is the half that would have caught THIS instance, and it can only ever be a report: the
// fix is a `tofu apply`, which is the maintainer's. It runs from workflow-health.yml — the workflow
// whose entire premise is asking GitHub a question nobody is asking and putting the answer where a
// human reads — and drift becomes a title-deduped issue rather than a log line, because "a report
// nobody reads" is exactly how the first occurrence survived.

import { execFileSync } from "node:child_process";
import fs from "node:fs";

const VARIABLES = "infra/github/variables.tf";
const MAIN = "infra/github/main.tf";
const MERGIFY = ".mergify.yml";
const DIVERGENCE = "infra/github/required-checks-divergence.json";

/** The ruleset Mergify's dev queue is the counterpart of. The other two have no queue. */
const DEV_RULESET = "protect-dev";

// WHICH BRANCHES, AND WHY NOT `/rulesets`.
//
// The first version of this read `GET /repos/{o}/{r}/rulesets`, which needs Administration:read —
// a scope `GITHUB_TOKEN` cannot be granted at all. It also tried to ask for it via a
// `permissions: administration: read` key that does not exist, and an unknown key makes Actions
// REJECT the whole file at load time: zero jobs, a run named after the file path rather than the
// workflow, and dev red on 16034c6d.
//
// `GET /repos/{o}/{r}/rules/branches/{branch}` answers the same question — the required contexts
// actually in force — and is readable with plain repo read. It is also strictly better here: it
// returns the EFFECTIVE rules for one branch, so an unrelated repo ruleset can no longer be
// compared against this list, and a ruleset that is disabled or in `evaluate` mode simply does
// not appear rather than rendering as agreement.
//
// `staging` is not read: its ruleset (`protect-staging`) was retired with the staging hop on
// 2026-11-22, and promotions go dev → main through a pinned release/<sha> PR (promote.yml).
const RULESET_BRANCHES = [
	["dev", "protect-dev"],
	["main", "protect-main"],
];

/**
 * Strip HCL comments without eating a `#` that sits inside a string literal.
 *
 * Written as a character scan rather than a regex because the lists this reads are surrounded by
 * long prose comments that themselves quote check names — a line-anchored regex over the raw text
 * would harvest context names out of the commentary and report a list nobody wrote.
 */
export function stripHclComments(text) {
	const out = [];
	for (const line of text.split("\n")) {
		let inStr = false;
		let cut = line.length;
		for (let i = 0; i < line.length; i++) {
			const c = line[i];
			if (c === '"' && line[i - 1] !== "\\") inStr = !inStr;
			if (inStr) continue;
			if (c === "#" || (c === "/" && line[i + 1] === "/")) {
				cut = i;
				break;
			}
		}
		out.push(line.slice(0, cut));
	}
	return out.join("\n");
}

/** The `required_status_checks` variable's default list, in declaration order. */
export function parseRequiredStatusChecks(varsText) {
	const src = stripHclComments(varsText);
	const at = src.indexOf('variable "required_status_checks"');
	if (at < 0) throw new Error(`${VARIABLES}: no \`variable "required_status_checks"\` block — this script's model of the required-check source is wrong, or the variable was renamed.`);
	const defaultAt = src.indexOf("default", at);
	const open = src.indexOf("[", defaultAt);
	const close = src.indexOf("]", open);
	if (defaultAt < 0 || open < 0 || close < 0) throw new Error(`${VARIABLES}: \`required_status_checks\` has no \`default = [ ... ]\` list this script can read.`);
	const contexts = [...src.slice(open, close).matchAll(/"([^"]+)"/g)].map((m) => m[1]);
	if (contexts.length === 0) throw new Error(`${VARIABLES}: \`required_status_checks\` parsed to ZERO contexts. An empty list is never right, and reporting agreement from it would be agreement about nothing.`);
	return contexts;
}

/**
 * The contexts main.tf removes from the dev ruleset, read from the `dev_required_status_checks`
 * local rather than assumed.
 *
 * #3180's own issue body got this wrong — it counted the HCL as 12 against Mergify's 10 and asked
 * for a decision on `branch-flow-guard`, which main.tf has excluded from dev since the local was
 * written. Modelling the filter is what makes the comparison true rather than plausible.
 */
export function parseDevFilter(mainText) {
	return parseFilter(mainText, DEV_LOCAL);
}

/** The local main.tf derives dev's list from. Named once so the parser and the wiring check agree. */
export const DEV_LOCAL = "dev_required_status_checks";

/**
 * The contexts a `<local> = [for c in var.required_status_checks : c if …]` filter removes.
 *
 * Generalised from the dev-only parser when the release gate arrived (#4265), when staging carried
 * a filtered local of its own; that ruleset was retired on 2026-11-22 and dev's is the only one
 * left. Only a conjunction of plain inequalities is modelled, and anything richer is an error
 * rather than a guess about which contexts survive.
 *
 * @param {string} mainText
 * @param {string} localName
 * @returns {string[]} the excluded contexts
 */
export function parseFilter(mainText, localName) {
	const src = stripHclComments(mainText);
	const re = new RegExp(`${localName}\\s*=\\s*\\[for\\s+(\\w+)\\s+in\\s+var\\.required_status_checks\\s*:\\s*\\1\\s+if\\s+([^\\]]+)\\]`);
	const m = re.exec(src);
	if (!m) throw new Error(`${MAIN}: no \`${localName} = [for c in var.required_status_checks : c if …]\` local. That ruleset's effective list cannot be derived, so this check would be comparing against the wrong set.`);
	const [, , cond] = m;
	const clauses = cond.split("&&").map((s) => s.trim());
	const excluded = [];
	for (const clause of clauses) {
		const c = /^\w+\s*!=\s*"([^"]+)"$/.exec(clause);
		if (!c) throw new Error(`${MAIN}: the ${localName} filter clause \`${clause}\` is not a plain \`c != "context"\`. This script models only a conjunction of inequalities; extend it deliberately rather than letting it guess which contexts survive.`);
		excluded.push(c[1]);
	}
	return excluded;
}

/**
 * Each `github_repository_ruleset` block's name and the expression its required_status_checks
 * iterates, so the dev ruleset's wiring is verified rather than assumed.
 */
export function parseRulesetWiring(mainText) {
	const src = stripHclComments(mainText);
	const out = [];
	const re = /resource\s+"github_repository_ruleset"\s+"([^"]+)"\s*\{/g;
	for (let m = re.exec(src); m; m = re.exec(src)) {
		const start = m.index;
		const next = re.lastIndex;
		const nextBlock = src.indexOf('resource "github_repository_ruleset"', next);
		const body = src.slice(start, nextBlock < 0 ? src.length : nextBlock);
		const name = /\bname\s*=\s*"([^"]+)"/.exec(body)?.[1];
		const forEach = /required_status_checks\s*\{[\s\S]*?for_each\s*=\s*([^\n]+)/.exec(body)?.[1]?.trim();
		out.push({ label: m[1], name, forEach });
	}
	if (out.length === 0) throw new Error(`${MAIN}: no \`github_repository_ruleset\` resources found. Nothing here requires any check, which is not a state this repo has ever been in — the parse is wrong.`);
	return out;
}

/**
 * Every Mergify condition block that names at least one status check, keyed by the block that
 * holds it.
 *
 * .mergify.yml carries the SAME list twice — the queue's `merge_conditions` and the merge
 * protection's `success_conditions` — which is a fourth place for the lists to disagree, so they
 * are collected separately and compared to each other rather than merged.
 */
export function parseMergifyCheckBlocks(yamlText) {
	const lines = yamlText.split("\n");
	const blocks = [];
	for (let i = 0; i < lines.length; i++) {
		const key = /^(\s*)([a-z_]+conditions):\s*$/.exec(lines[i]);
		if (!key) continue;
		const indent = key[1].length;
		const contexts = [];
		for (let j = i + 1; j < lines.length; j++) {
			const line = lines[j];
			if (line.trim() === "" || /^\s*#/.test(line)) continue;
			const lead = line.length - line.trimStart().length;
			if (lead <= indent) break;
			const item = /^\s*-\s*"?check-success=(.*?)"?\s*$/.exec(line);
			if (item) contexts.push(item[1]);
		}
		if (contexts.length > 0) blocks.push({ key: key[2], line: i + 1, contexts });
	}
	return blocks;
}

/**
 * The review-findings gate (#3498). Its PLACEMENT is the whole of its correctness, and neither
 * wrong placement is visible to the check-list comparison below, because it names no check.
 *
 * `#review-threads-unresolved = 0` keeps a PR with unresolved review threads out of the merge
 * queue. In `queue_conditions` / `auto_merge_conditions` it is evaluated against the REAL pull
 * request and is continuously re-enforced, so a PR whose review lands after it queued is EVICTED
 * (documented for queue_conditions; .mergify.yml records why auto_merge_conditions is not an
 * entry-only alternative either).
 * In `merge_conditions` / `success_conditions` it is evaluated against Mergify's TEMPORARY MERGE —
 * a fresh pull request carrying no review threads — where it reads 0 = 0 and is true forever: a
 * gate that looks installed and gates nothing.
 */
const THREAD_GATE = "#review-threads-unresolved";

/** Every `*conditions:` block with its list items VERBATIM, so non-check conditions are visible. */
export function parseMergifyConditionBlocks(yamlText) {
	const lines = yamlText.split("\n");
	const blocks = [];
	for (let i = 0; i < lines.length; i++) {
		const key = /^(\s*)([a-z_]+conditions):\s*$/.exec(lines[i]);
		if (!key) continue;
		const indent = key[1].length;
		const items = [];
		const commented = [];
		let nested = null;
		for (let j = i + 1; j < lines.length; j++) {
			const line = lines[j];
			if (line.trim() === "" || /^\s*#/.test(line)) continue;
			const lead = line.length - line.trimStart().length;
			if (lead <= indent) break;
			const item = /^\s*-\s*(.*?)\s*$/.exec(line);
			if (!item) continue;
			// ⚠️ ONLY THE BLOCK'S OWN ITEMS. Flattening on indent alone attributed everything
			// nested under a `- or:` / `- and:` to the enclosing block, so a gate sitting inside
			// `- or: [gate, label=override]` — fully bypassable by anyone who can add a label —
			// read as correctly placed. Depth is tracked so a nested item is never counted as a
			// top-level condition of this block.
			if (/^(or|and|not):\s*$/.test(item[1])) {
				nested = lead;
				continue;
			}
			if (nested !== null && lead > nested) continue;
			nested = null;
			// ⚠️ AN UNQUOTED `- #…` IS A YAML COMMENT, and the list item is therefore null. This
			// parser must agree with YAML about that or it reports the gate PRESENT while Mergify
			// sees a null — a guard whose "nothing found" branch is indistinguishable from
			// "nothing wrong", over the very condition it exists to protect. Kept separately
			// rather than dropped, so the failure can name the cause instead of saying the gate
			// vanished for no reason.
			if (item[1].startsWith("#")) {
				commented.push({ text: item[1], line: j + 1 });
				continue;
			}
			// BOTH quote styles. Stripping only double quotes made a single-quoted
			// `- '#review-threads-unresolved = 0'` invisible twice over: it does not start with
			// `#`, so it is not caught as the YAML-comment footgun, and the leading `'` defeats
			// the startsWith below — so the gate present-but-single-quoted in one block read as
			// absent from both, and the missing-eviction half shipped green.
			items.push(item[1].replace(/^(['"])(.*)\1$/, "$2"));
		}
		blocks.push({ key: key[2], line: i + 1, items, commented });
	}
	return blocks;
}

/**
 * Where the thread gate may and may not appear.
 *
 * It deliberately does NOT assert that the gate is PRESENT. Requiring presence would make the
 * one-line rollback red CI and turn an emergency revert into a two-file change — and a full
 * deletion is a visible, intentional act. A MISPLACEMENT is the mistake that looks correct, so
 * that is what this catches.
 */
export function compareThreadGate(conditionBlocks) {
	const failures = [];
	// The gate is `#review-threads-unresolved = 0` and NOTHING ELSE. Matching the key alone left
	// the operator and the value unchecked, and both directions are silent: `>= 0` can never be
	// false, so the gate is installed and inert — exactly the state the placement rules exist to
	// prevent — while `> 0` inverts it, so nothing WITHOUT unresolved findings can ever queue and
	// the dev queue stops. Neither produced a failure.
	const gateItems = (k) =>
		conditionBlocks.filter((b) => b.key === k).flatMap((b) => b.items.filter((i) => i.startsWith(THREAD_GATE)).map((i) => ({ item: i, line: b.line })));
	const has = (k) => gateItems(k).length > 0;
	for (const k of ["queue_conditions", "auto_merge_conditions", "merge_conditions", "success_conditions"]) {
		for (const { item, line } of gateItems(k)) {
			if (!/^#review-threads-unresolved\s*=\s*0$/.test(item)) {
				failures.push(
					`.mergify.yml:${line}: \`${item}\` in \`${k}\` is not the gate. It must be exactly ` +
						`\`${THREAD_GATE} = 0\`: \`>= 0\` can never be false, so the gate is installed and inert, ` +
						`and \`> 0\` inverts it so nothing without unresolved findings can ever queue and the dev ` +
						`queue stops. Both read as present to a check that only matches the key.`,
				);
			}
		}
	}
	// The two dead placements are dead for DIFFERENT reasons, and one of the two explanations is
	// false about the other. merge_conditions is evaluated on the temporary merge — a synthetic
	// commit with no review threads — so the count really is always 0. success_conditions IS
	// evaluated on the pull request, so the count is real; its defect is only that it does not
	// EVICT. Emitting the temporary-merge rationale for both told a reader something untrue about
	// the config in front of them.
	if (has("merge_conditions")) {
		failures.push(
			`.mergify.yml: \`${THREAD_GATE}\` is in \`merge_conditions\`, where it cannot work. Mergify ` +
				`evaluates that block on the TEMPORARY MERGE, not on the pull request — a fresh commit with no ` +
				`review threads — so the condition reads 0 = 0 and is true forever: installed and inert. And if ` +
				`it is not dead it is worse, because an unsatisfied CONDITION is not a FAILED CHECK: Mergify does ` +
				`not eject the PR, it holds the head of the train pending indefinitely with no checks_timeout to ` +
				`break it. Move it to queue_conditions and auto_merge_conditions.`,
		);
	}
	if (has("success_conditions")) {
		failures.push(
			`.mergify.yml: \`${THREAD_GATE}\` is in \`success_conditions\`. That block IS evaluated on the ` +
				`pull request, so the count is real — but it only decides how the merge protection REPORTS, and it ` +
				`never evicts a PR already in the train. #3444 lost that race by four minutes. ` +
				`Move it to queue_conditions and auto_merge_conditions.`,
		);
	}
	// The quoting footgun, and it is silent in both directions: YAML reads `- #foo` as a comment
	// and the item becomes null, so Mergify either rejects the whole config (nothing merges,
	// repo-wide) or accepts a shorter list with the gate absent and nothing saying so.
	for (const b of conditionBlocks) {
		for (const c of b.commented ?? []) {
			if (c.text.startsWith(THREAD_GATE)) {
				failures.push(
					`.mergify.yml:${c.line}: \`- ${c.text}\` in \`${b.key}\` is UNQUOTED, so YAML reads it as a ` +
						`comment and the list item is null — the gate is absent and nothing else says so. ` +
						`Quote it: \`- "${c.text}"\`.`,
				);
			}
		}
	}
	const inQueue = has("queue_conditions");
	const inAuto = has("auto_merge_conditions");
	if (inQueue !== inAuto) {
		const present = inQueue ? "queue_conditions" : "auto_merge_conditions";
		const missing = inQueue ? "auto_merge_conditions" : "queue_conditions";
		failures.push(
			`.mergify.yml: \`${THREAD_GATE}\` is in \`${present}\` but not \`${missing}\`. The two halves do ` +
				`different jobs and one alone is not half a gate: auto_merge_conditions decides whether to ENQUEUE, ` +
				`queue_conditions is the documented one that EVICTS a PR whose findings arrive after it was already queued ` +
				`(#3444 lost that race by four minutes). Put it in both, or in neither.`,
		);
	}
	return failures;
}

/** The in-tree comparison. Returns `{failures, notes}` — nothing here reaches the network. */
export function compare({ hclAll, devExcluded, wiring, mergifyBlocks, divergence }) {
	const failures = [];
	const notes = [];

	const dup = (list, where) => {
		const seen = new Set();
		for (const c of list) {
			if (seen.has(c)) failures.push(`${where}: \`${c}\` is listed twice. A duplicate is dead weight at best and, in a list somebody is about to edit, a rename that only lands on one of the copies.`);
			seen.add(c);
		}
	};
	dup(hclAll, VARIABLES);

	// The dev ruleset must actually be wired to the filtered local, or "dev's effective list" is a
	// fiction this script invented.
	const dev = wiring.find((w) => w.name === DEV_RULESET);
	if (!dev) {
		failures.push(`${MAIN}: no ruleset named \`${DEV_RULESET}\`. Mergify's queue gates \`base = dev\`, so without it there is nothing to compare Mergify against.`);
	} else if (dev.forEach !== "local.dev_required_status_checks") {
		failures.push(`${MAIN}: the \`${DEV_RULESET}\` ruleset iterates \`${dev.forEach}\`, not \`local.dev_required_status_checks\`. This check derives dev's effective list from that local; wired to anything else it would compare Mergify against a set the ruleset does not use.`);
	}
	for (const w of wiring.filter((x) => x.name !== DEV_RULESET)) {
		if (w.forEach !== "var.required_status_checks") {
			notes.push(`${MAIN}: ruleset \`${w.name}\` iterates \`${w.forEach}\` rather than \`var.required_status_checks\`. Not checked here — Mergify only gates dev — but it is no longer covered by the assumption this file is built on.`);
		}
	}

	const devHcl = hclAll.filter((c) => !devExcluded.includes(c));
	if (devHcl.length === 0) failures.push(`${MAIN}: the dev filter removes every context. Dev would require nothing.`);

	// The two Mergify lists are a list each, not one list read twice.
	if (mergifyBlocks.length < 2) {
		failures.push(`${MERGIFY}: found ${mergifyBlocks.length} condition block(s) naming a status check; expected the queue's \`merge_conditions\` AND the merge protection's \`success_conditions\`. Either the file changed shape or this parser is blind, and both mean the comparison below is meaningless.`);
		return { failures, notes, devHcl, mergify: [] };
	}
	for (const b of mergifyBlocks) dup(b.contexts, `${MERGIFY}:${b.line} (${b.key})`);
	const [first, ...rest] = mergifyBlocks;
	const key = (b) => [...b.contexts].sort().join("\n");
	for (const b of rest) {
		if (key(b) !== key(first)) {
			const only = (a, z) => a.contexts.filter((c) => !z.contexts.includes(c));
			failures.push(
				`${MERGIFY}: \`${first.key}\` (line ${first.line}) and \`${b.key}\` (line ${b.line}) do not require the same checks. ` +
					`Only in ${first.key}: ${only(first, b).map((c) => `\`${c}\``).join(", ") || "—"}. Only in ${b.key}: ${only(b, first).map((c) => `\`${c}\``).join(", ") || "—"}. ` +
					`The merge protection decides when the PR is auto-queued and the queue decides when it merges, so a check in one and not the other is a PR that queues and then waits, or waits and then merges unchecked.`,
			);
		}
	}
	const mergify = first.contexts;

	// ── the hazardous direction: required by the ruleset, not waited for by Mergify ──
	for (const c of devHcl.filter((x) => !mergify.includes(x))) {
		failures.push(
			`\`${c}\` is required by the \`${DEV_RULESET}\` ruleset (${VARIABLES}) but is not a \`check-success=\` condition in ${MERGIFY}. ` +
				`Mergify will queue a PR without waiting for it and GitHub will then REFUSE the merge — protect-dev has no bypass actors — which is a stuck queue entry with nothing red to explain it. ` +
				`Add \`- "check-success=${c}"\` to BOTH ${MERGIFY} blocks. This direction cannot be declared away: there is no state of the world in which it is what someone meant.`,
		);
	}

	// ── the deliberate direction: Mergify leading the ruleset, which must be declared ──
	const records = Array.isArray(divergence?.mergify_leads?.records) ? divergence.mergify_leads.records : [];
	const unmatched = new Map();
	for (const rec of records) {
		if (unmatched.has(rec.context)) {
			failures.push(`${DIVERGENCE}: duplicate record for \`${rec.context}\`. One record per context is the most that can ever match; the extra can never be satisfied and would pad the list.`);
			continue;
		}
		unmatched.set(rec.context, rec);
	}
	for (const c of mergify.filter((x) => !devHcl.includes(x))) {
		const rec = unmatched.get(c);
		if (rec) {
			unmatched.delete(c);
			notes.push(`\`${c}\` is required by Mergify and not yet by the \`${DEV_RULESET}\` ruleset — declared in ${DIVERGENCE}: ${rec.reason ?? "no reason recorded"}${rec.issue ? ` (${rec.issue})` : ""}.`);
			continue;
		}
		failures.push(
			`\`${c}\` is a \`check-success=\` condition in ${MERGIFY} but is not in \`required_status_checks\` (${VARIABLES}). ` +
				`Leading the ruleset is the documented order and is safe — Mergify simply holds the PR — but an undeclared lead is indistinguishable from a forgotten one, and this pair has now been out of step for a month twice. ` +
				`Either add \`${c}\` to the HCL, or record it in ${DIVERGENCE} under \`mergify_leads\` with the reason and the issue tracking the apply.`,
		);
	}
	for (const [c, rec] of unmatched) {
		failures.push(
			`${DIVERGENCE}: the record for \`${c}\` no longer corresponds to a divergence — it is either in both lists now, or in neither. ` +
				`Delete it; this list only shrinks. A record for something that does not exist is the same stale-evidence shape the record was meant to expose.` +
				(rec.issue ? ` It named ${rec.issue}.` : ""),
		);
	}

	return { failures, notes, devHcl, mergify };
}

/**
 * The live rulesets, read from GitHub. Returns `null` with a reason when it cannot read them —
 * "could not look" and "looked and found nothing" must never render the same.
 */
export function readLiveRulesets(repo, run = (args) => ghRead(args)) {
	try {
		const rulesets = [];
		for (const [branch, name] of RULESET_BRANCHES) {
			const rules = JSON.parse(run(["api", `repos/${repo}/rules/branches/${branch}`]));
			if (!Array.isArray(rules)) return { rulesets: null, error: `the rules endpoint returned no array for \`${branch}\`` };
			const checks = rules
				.filter((x) => x.type === "required_status_checks")
				.flatMap((x) => (x.parameters?.required_status_checks ?? []).map((c) => c.context));
			// The SAME response carries the review requirements (#4942) — reading them costs no call.
			// A shape this does not recognise THROWS, and it is caught HERE, per branch, into
			// `review: null` + `reviewError`: "could not look" for the review half only. Letting it reach
			// the outer catch nulled every ruleset, lost the status-check comparison that worked before
			// the review half existed, and blamed the token's permissions for a parse problem.
			let review = null;
			let reviewError = null;
			try {
				review = reviewFromBranchRules(rules, branch);
			} catch (e) {
				reviewError = String(e instanceof Error ? e.message : e).split("\n")[0];
			}
			// And the unattributed-changes flag (#7654), from the same response. Its reader does not throw.
			const unattributed = unattributedFromBranchRules(rules);
			rulesets.push({ name, branch, checks, review, reviewError, unattributed });
		}
		return { rulesets, error: null };
	} catch (e) {
		return { rulesets: null, error: String(e.message ?? e).split("\n")[0] };
	}
}

/** Drift between the HCL's intent and what the rulesets actually enforce today. */
export function compareLive({ rulesets, hclAll, devExcluded }) {
	const rows = [];
	for (const rs of rulesets) {
		const excluded = rs.name === DEV_RULESET ? devExcluded : [];
		const expected = hclAll.filter((c) => !excluded.includes(c));
		const missing = expected.filter((c) => !rs.checks.includes(c));
		const extra = rs.checks.filter((c) => !expected.includes(c));
		rows.push({ name: rs.name, branch: rs.branch, missing, extra, live: rs.checks.length, expected: expected.length });
	}
	return rows;
}

// ── THE FIFTH LIST: the release-gate LEG NAMES, TYPED here and DERIVED there (#4438) ──────────────
//
// `infra/github` names the gate's legs as literal strings — `"Release gate (hero)"` and six
// siblings in variables.tf, and the same seven again in main.tf's dev filter (and, until 2026-11-22,
// in a staging filter too).
// `.github/workflows/release-gate.yml` DERIVES them: one `const legs = [{ project: "hero", … }]`
// table feeds the matrix, and the job renders its name from it. Two lists of one fact, kept in step
// by hand, and until this nothing compared them.
//
// IT HAS ALREADY FIRED ONCE. On 2026-09-09 #4266's lane added an `audit-interaction` leg and typed
// `"Release gate (interaction)"` into variables.tf — the name the issue body used. The job reports
// `Release gate (audit-interaction)`. Caught by eye in review (941795be3, PR #4435), by a reader who
// happened to compare it against #4432, which derives the names properly. No check saw it.
//
// WHAT IT WOULD HAVE COST, and why this is not a tidiness lint. The gate legs are required on `main`
// and filtered out of dev (and then staging), so after the apply in #4286 the `protect-main` ruleset would
// have required a context that no job can ever produce. A context that is never REPORTED is not a
// failure, it is an ABSENCE: every promotion into `main` would sit blocked with nothing red, no
// failing job to open, and `--admin` as the only way past. That is the fourth question's shape one
// list further out — there the leg exists and has never passed; here it does not exist at all.
//
// THE DIRECTIONS ARE ASYMMETRIC, exactly as they are for Mergify above, and for the same reason:
//
//   TYPED ∖ DERIVED — `infra/github` names a gate context no leg produces. This is the wedge, and
//   there is no state of the world in which it is what someone meant. UNDECLARABLE.
//
//   DERIVED ∖ TYPED — the workflow runs a leg that nothing requires. The leg gates nothing, which
//   is the defect the release-gate wave exists to remove — but it is also the legitimate FIRST HALF
//   of adding one: #4510's lesson is that a leg must have been observed green once before it may be
//   required, or requiring it is itself the wedge. So it fails by default and is declarable in
//   required-checks-divergence.json under `gate_legs_unrequired`, shrink-only like `mergify_leads`.
//
// A one-directional check would pass on the case that actually happened if you picked the wrong
// direction, so both are fixtured — and the derived→typed one is fixtured first, because
// under-reporting is the direction that passes silently on the very regression it exists for.
//
// WHY THE JOB'S OWN `name:` TEMPLATE, rather than hardcoding `Release gate (%s)`. That string is a
// sixth copy of the same fact, and the one this file would be wrong about most quietly: rename the
// job to `Gate (${…})` and a hardcoded renderer would still "agree" with the typed list while every
// context in it became unreportable. So the template is read from the gate job and the leg is
// substituted into it, and a template this script cannot render is an ERROR rather than a guess.

/** The workflow that owns the leg table. Read, never written, by this check. */
const GATE_WORKFLOW = ".github/workflows/release-gate.yml";

/** Escape a literal for use inside a RegExp. */
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * The workflow's top-level jobs, as `{key, line, body}`.
 *
 * Line-wise, like every other parser here and in check-guards-independent.mjs: `yaml` is a
 * dependency of apps/console, not of the root, and this runs under plain `node`. The discipline
 * that makes that safe is INDENTATION, and it is load-bearing twice over — release-gate.yml's
 * picker job embeds a `node - <<'EOF'` heredoc full of JavaScript, and its gate job has an artifact
 * step whose `name:` also interpolates `matrix.project`. Anchoring on exact column counts is what
 * keeps a step's name out of a job's.
 *
 * @param {string} text
 * @returns {{key: string, line: number, body: string}[]}
 */
export function parseWorkflowJobs(text) {
	const lines = text.split("\n");
	const at = lines.findIndex((l) => /^jobs:\s*$/.test(l));
	if (at < 0) throw new Error(`${GATE_WORKFLOW}: no top-level \`jobs:\` key. This script's model of the workflow is wrong, and a parse that finds nothing must not read as "no legs to disagree about".`);
	const starts = [];
	for (let i = at + 1; i < lines.length; i++) {
		const m = /^ {2}([A-Za-z0-9_-]+):\s*$/.exec(lines[i]);
		if (m) starts.push({ key: m[1], at: i });
	}
	if (starts.length === 0) throw new Error(`${GATE_WORKFLOW}: \`jobs:\` contains no job at two-space indent. A workflow with no jobs is not a state this file has ever been in — the parse is wrong.`);
	return starts.map((s, i) => ({
		key: s.key,
		line: s.at + 1,
		body: lines.slice(s.at, i + 1 < starts.length ? starts[i + 1].at : lines.length).join("\n"),
	}));
}

/**
 * The `const legs = [ … ]` table and the job that holds it.
 *
 * The same shape deploy-console.yml's promotion receipt reads (#4432) — that receipt is the reason
 * #4435's typo was caught at all — and the same `"?project"?` tolerance scripts/merge-signal-health.sh
 * uses, because the table is a JS array today and becomes JSON under #4440; matching both means that
 * change cannot silently empty this list. Those two are the OTHER derived readers, and this is the
 * third; the copy that decays is always the typed one, which is what this compares them against.
 *
 * @param {string} workflowText
 * @returns {{job: string, legs: string[]}}
 */
export function parseGateLegTable(workflowText) {
	const jobs = parseWorkflowJobs(workflowText);
	const holders = jobs.filter((j) => j.body.includes("const legs = ["));
	if (holders.length === 0) throw new Error(`${GATE_WORKFLOW}: no \`const legs = [\` table in any job. That table is the one place that decides which legs exist; without it there is nothing to compare \`infra/github\`'s typed contexts against, and reporting agreement from an empty list would be agreement about nothing.`);
	if (holders.length > 1) throw new Error(`${GATE_WORKFLOW}: ${holders.length} jobs carry a \`const legs = [\` table (${holders.map((h) => h.key).join(", ")}). This script models exactly one; with two it cannot say which one feeds the matrix.`);
	const job = holders[0];
	const from = job.body.slice(job.body.indexOf("const legs = ["));
	const end = from.indexOf("];");
	if (end < 0) throw new Error(`${GATE_WORKFLOW}: the \`const legs = [\` table in job \`${job.key}\` is never closed by \`];\`. Reading to end-of-job would harvest project names out of the rules below it.`);
	const legs = [...from.slice(0, end).matchAll(/\{\s*"?project"?:\s*"([^"]+)"/g)].map((m) => m[1]);
	if (legs.length === 0) throw new Error(`${GATE_WORKFLOW}: the leg table in job \`${job.key}\` parsed to ZERO legs. A gate with no legs is not a gate — this is a broken parse, and it must not render as "nothing disagrees".`);
	const seen = new Set();
	for (const l of legs) {
		if (seen.has(l)) throw new Error(`${GATE_WORKFLOW}: leg \`${l}\` appears twice in the table. Two matrix rows with one project produce two check-runs under ONE context name, and the second to finish decides the verdict.`);
		seen.add(l);
	}
	return { job: job.key, legs };
}

/**
 * The gate job's `name:` template and the expression its matrix reads.
 *
 * The job is identified by its name interpolating `matrix.project`, not by its key — the key is
 * `gate` today and is not what GitHub reports. A job with NO `name:` is an error rather than a
 * fallback to the key: GitHub would then report `gate (hero)`, every typed context would be
 * unreportable, and silently modelling that is precisely the wedge this exists to refuse.
 *
 * @param {string} workflowText
 * @returns {{job: string, template: string, matrixInclude: string | null}}
 */
export function parseGateNameTemplate(workflowText) {
	const found = [];
	for (const j of parseWorkflowJobs(workflowText)) {
		// EXACTLY four spaces. A step's `name:` sits at eight and the artifact-upload step in the
		// real gate job is `name: release-gate-${{ matrix.project }}` — a decoy that a
		// leading-whitespace-agnostic match harvests as the job name, yielding a template whose
		// rendered contexts nothing requires and a repo-wide false red.
		const m = /^ {4}name:[ \t]*(.+?)[ \t]*$/m.exec(j.body);
		if (!m || !/matrix\.project/.test(m[1])) continue;
		const mat = j.body.indexOf("\n      matrix:");
		const inc = mat < 0 ? null : (/^ {8}include:[ \t]*(.+?)[ \t]*$/m.exec(j.body.slice(mat))?.[1] ?? null);
		found.push({ job: j.key, template: m[1].replace(/^(['"])(.*)\1$/, "$2"), matrixInclude: inc });
	}
	if (found.length === 0) throw new Error(`${GATE_WORKFLOW}: no job whose \`name:\` interpolates \`matrix.project\`. Either the gate job lost its name — in which case GitHub reports the job KEY and every \`Release gate (…)\` context in \`infra/github\` is already unreportable — or this parser has stopped reading the file. Both are failures, not passes.`);
	if (found.length > 1) throw new Error(`${GATE_WORKFLOW}: ${found.length} jobs (${found.map((f) => f.job).join(", ")}) render a name from \`matrix.project\`. This script models one gate matrix; with two it would compare the typed contexts against whichever it happened to read first.`);
	return found[0];
}

/**
 * The literal text either side of the `matrix.project` substitution.
 *
 * The empty-affix refusal is the bound worth stating: with `name: ${{ matrix.project }}` the shape
 * that identifies a gate context is `^(.+)$`, which matches EVERY required check in the repository
 * — so the wedge direction below would flag all of them, and a guard whose cheapest escape route is
 * to stop believing it is worse than no guard. Refuse instead.
 */
export function gateContextParts(template) {
	const exprs = template.match(/\$\{\{[^}]*\}\}/g) ?? [];
	if (exprs.length !== 1) throw new Error(`${GATE_WORKFLOW}: the gate job's name is \`${template}\`, which interpolates ${exprs.length} expression(s). This script renders a context by substituting exactly one; with any other count it would be guessing at what GitHub reports.`);
	const [expr] = exprs;
	if (!/^\$\{\{\s*matrix\.project\s*\}\}$/.test(expr)) throw new Error(`${GATE_WORKFLOW}: the gate job's name interpolates \`${expr}\`, which this script cannot evaluate. Only a bare \`matrix.project\` is modelled; extend this deliberately rather than letting it guess which contexts the matrix reports.`);
	const i = template.indexOf(expr);
	const prefix = template.slice(0, i);
	const suffix = template.slice(i + expr.length);
	if (prefix.trim() === "" && suffix.trim() === "") throw new Error(`${GATE_WORKFLOW}: the gate job's name is the leg and nothing else (\`${template}\`), so a gate context is indistinguishable from any other required check and this script cannot tell them apart. Give the job a literal prefix or suffix.`);
	return { prefix, suffix };
}

/** The context GitHub reports for one leg. */
export function renderGateContext(template, leg) {
	const { prefix, suffix } = gateContextParts(template);
	return `${prefix}${leg}${suffix}`;
}

/** A matcher for "a context of the gate's shape", capturing the leg it names. */
export function gateContextShape(template) {
	const { prefix, suffix } = gateContextParts(template);
	return new RegExp(`^${escapeRe(prefix)}(.+)${escapeRe(suffix)}$`);
}

/**
 * Reconcile the typed gate contexts in `infra/github` against the derived leg table.
 *
 * @param {object} args
 * @param {string[]} args.legs           the leg table's projects
 * @param {string}   args.template       the gate job's `name:`
 * @param {string|null} args.matrixInclude the expression the gate matrix reads
 * @param {string}   args.legTableJob    the job that holds the leg table
 * @param {string[]} args.hclAll         `required_status_checks`, unfiltered — what main takes
 * @param {{where: string, contexts: string[]}[]} args.filters main.tf's exclusion lists
 * @param {object=}  args.divergence     the declaration ledger
 */
export function compareGateLegs({ legs, template, matrixInclude, legTableJob, hclAll, filters = [], divergence }) {
	const failures = [];
	const notes = [];

	// THE MATRIX MUST BE FED BY THE TABLE THIS READ, verified rather than assumed — the same
	// question the dev ruleset's `for_each` gets above. Wired to anything else, the leg list and the
	// job name belong to two different mechanisms and every comparison below is true about nothing.
	// It RETURNS rather than continuing, because a comparison against the wrong set is worse than
	// no comparison: it would report agreement.
	const want = `\${{ fromJSON(needs.${legTableJob}.outputs.include) }}`;
	if (matrixInclude !== want) {
		failures.push(
			`${GATE_WORKFLOW}: the gate job's matrix reads \`${matrixInclude ?? "nothing this script could find"}\`, not \`${want}\` — the job holding the \`const legs\` table. ` +
				`The leg list derived here may not be the one the matrix runs, so the contexts it renders would be compared against \`infra/github\` on a guess.`,
		);
		return { failures, notes };
	}

	const shape = gateContextShape(template);
	const rendered = new Map(legs.map((l) => [renderGateContext(template, l), l]));

	// ── the wedge direction: infra/github names a context no leg produces ──
	for (const { where, contexts } of [{ where: VARIABLES, contexts: hclAll }, ...filters]) {
		for (const c of contexts) {
			const m = shape.exec(c);
			if (!m || rendered.has(c)) continue;
			failures.push(
				`${where}: \`${c}\` has the shape of a release-gate context, but no leg named \`${m[1]}\` exists in ${GATE_WORKFLOW}'s \`const legs\` table (${legs.map((l) => `\`${l}\``).join(", ")}). ` +
					`No job will ever report it. A required context that is never reported is not a failure, it is an ABSENCE: every PR into the branch requiring it blocks with nothing red to open and \`--admin\` as the only way past. ` +
					`Fix the spelling here, or add the leg there. This direction cannot be declared away — #4435 typed \`Release gate (interaction)\` for a leg called \`audit-interaction\`, and it was caught by eye.`,
			);
		}
	}

	// ── the declarable direction: a leg nothing requires ──
	const records = Array.isArray(divergence?.gate_legs_unrequired?.records) ? divergence.gate_legs_unrequired.records : [];
	const unmatched = new Map();
	for (const rec of records) {
		if (unmatched.has(rec.leg)) {
			failures.push(`${DIVERGENCE}: duplicate \`gate_legs_unrequired\` record for leg \`${rec.leg}\`. One record per leg is the most that can ever match; the extra can never be satisfied and would pad the list.`);
			continue;
		}
		unmatched.set(rec.leg, rec);
	}
	for (const [ctx, leg] of rendered) {
		if (hclAll.includes(ctx)) continue;
		const rec = unmatched.get(leg);
		if (rec) {
			unmatched.delete(leg);
			notes.push(`${GATE_WORKFLOW}: leg \`${leg}\` (\`${ctx}\`) runs but is required nowhere — declared in ${DIVERGENCE}: ${rec.reason ?? "no reason recorded"}${rec.issue ? ` (${rec.issue})` : ""}.`);
			continue;
		}
		failures.push(
			`${GATE_WORKFLOW}: leg \`${leg}\` renders \`${ctx}\`, which \`required_status_checks\` (${VARIABLES}) does not name. ` +
				`The leg burns its runner-minutes on every promotion and gates nothing — a green promotion proves less than it appears to, which is the defect the release-gate wave exists to remove. ` +
				`Either add \`${ctx}\` to the HCL, or — if the leg has not yet been observed green even once, which is its own way of wedging \`main\` (#4510) — record it in ${DIVERGENCE} under \`gate_legs_unrequired\` with the reason and the issue that will remove it.`,
		);
	}
	for (const [leg, rec] of unmatched) {
		failures.push(
			`${DIVERGENCE}: the \`gate_legs_unrequired\` record for leg \`${leg}\` no longer corresponds to a divergence — the leg is either required now, or no longer in the table. ` +
				`Delete it; this list only shrinks. A record for something that does not exist is the same stale-evidence shape the record was meant to expose.` +
				(rec.issue ? ` It named ${rec.issue}.` : ""),
		);
	}

	if (failures.length === 0) {
		notes.push(`${GATE_WORKFLOW}: ${legs.length} leg(s) — ${legs.map((l) => `\`${l}\``).join(", ")} — rendered through \`${template}\`; every one is required in ${VARIABLES}, and every gate-shaped context there names one of them.`);
	}
	return { failures, notes };
}

// ── THE FOURTH QUESTION: has a required context ever been SATISFIED? ──────────────────────────────
//
// The three comparisons above all ask whether the LISTS agree. None of them asks whether the checks
// on those lists can go green — and a context nothing has ever satisfied is the one failure that
// cannot be recovered from without `--admin`: it blocks every PR into the branch, permanently, with
// nothing red to point at. The merge box just says a required check has not run.
//
// This was reached twice in one day. #4435 added `Release gate (audit-interaction)` under a name no
// job produced (a NAME mismatch, since fixed). #4510 then found the same context under the RIGHT
// name with no observed success, because `apps/console/e2e/gate-baseline.json` carried no baseline
// for it and the ratchet fails closed on an uncaptured one — correctly, since a gate that passes
// against an empty ledger is vacuous. The three lists agreed perfectly in both cases.
//
// The hazard is at APPLY time, not now: `infra/github` is applied by hand, so the HCL's INTENT is
// what this is measured against. The question is "would an apply wedge this branch", and it is worth
// answering before the apply rather than discovering it afterwards on a promotion that will not move.

/**
 * Fold observed CI jobs into `context → Set(conclusion)`.
 *
 * Pure, so the fixtures exercise it without the network. A job that has not finished contributes its
 * `status` (`queued`, `in_progress`) rather than a conclusion, and that distinction is load-bearing:
 * a queued job is evidence the leg EXISTS, and is NOT evidence it can pass. Collapsing the two is
 * exactly how #4510's leg read as "present" while never having gone green.
 */
export function collectObservedConclusions(jobs) {
	const observed = new Map();
	for (const j of jobs ?? []) {
		const name = j?.name;
		if (typeof name !== "string" || name === "") continue;
		const outcome = j.conclusion ?? j.status ?? "unknown";
		if (!observed.has(name)) observed.set(name, new Set());
		observed.get(name).add(outcome);
	}
	return observed;
}

/**
 * Required contexts nothing has ever been seen to satisfy.
 *
 * `unseen` and `neverGreen` are reported apart on purpose — they call for different actions. A
 * context no job has ever produced is usually a NAME or a trigger (#4435's case); a context whose
 * every run failed is a real red someone has to fix (#4510's case, and #4445's `canvas` today).
 * Merging them into one "bad" list would have made those two indistinguishable in the report.
 */
export function neverSatisfied({ contexts, observed }) {
	const unseen = [];
	const neverGreen = [];
	for (const c of contexts) {
		const seen = observed.get(c);
		if (!seen || seen.size === 0) {
			unseen.push(c);
			continue;
		}
		if (!seen.has("success")) neverGreen.push({ context: c, seen: [...seen].sort() });
	}
	return { unseen, neverGreen };
}

/**
 * Re-ask, deeper, about the contexts the shallow pass flagged.
 *
 * The shallow window is uniform across workflows, so a leg that passes RARELY reads as never-green
 * purely because its last success fell outside it — measured: at 8 runs per workflow `Release gate
 * (audit)` was flagged, and it had in fact gone green 12 runs back. Deepening everything to cover
 * that costs a multiple of the API calls for a question already answered about most contexts.
 *
 * So deepen only where the answer is still "no", and only in the workflows that emit the context —
 * which pass 1 recorded, by its EXACT name or by its TEMPLATE. The second half is not optional: an
 * `unseen` context used to be declared un-deepenable ("no workflow emits that name"), and that was
 * false for every matrix leg. A matrix job whose `if:` skips it never expands, so GitHub reports it
 * under its literal template — `Release gate (${{ matrix.project }})` — and on a day of skipped dev
 * PR runs the shallow window held ONLY that name. All seven `Release gate (<leg>)` contexts then read
 * as "NO job by this name … every PR into `main` blocks" an hour after a run had produced two of them
 * green (run 35851828028, 2026-09-23). A context matched by no exact name AND no template still stays
 * flagged — that is the case the warning exists for.
 *
 * Jobs pages are cached by run id: several contexts deepen through the same workflow's runs.
 */
export function deepenNeverGreen({ repo, neverGreen, jobs, depth, maxPages = DEEPEN_MAX_PAGES, run, seenOut }) {
	const cleared = [];
	const jobsOfRun = new Map();
	for (const n of neverGreen) {
		const wfs = workflowsEmitting(n.context, jobs);
		let green = false;
		for (const wf of wfs) {
			if (green) break;
			try {
				// `depth` counts runs that DID something, not runs listed (#8469). A run whose conclusion
				// is `skipped` skipped every job in it, so it cannot hold the context under any name — and
				// release-gate skips on every unlabelled dev PR event. On 2026-12-02 at 03:07 UTC the newest
				// 100 release-gate runs were ALL `skipped` (the last promotion was 16 hours back), so a
				// 100-run window read all seven legs as "NO job by this name" while every promotion that
				// day had carried all seven green. Skipped runs are passed over without a jobs fetch, and
				// the walk pages back until it has read `depth` decided runs or `maxPages` pages.
				let decided = 0;
				for (let page = 1; page <= maxPages && decided < depth && !green; page++) {
					const runs = JSON.parse(run(["api", `repos/${repo}/actions/workflows/${wf}/runs?per_page=${DEEPEN_PAGE_SIZE}&page=${page}`]))?.workflow_runs ?? [];
					for (const r of runs) {
						if (r.conclusion === "skipped") continue;
						if (decided >= depth) break;
						decided++;
						if (!jobsOfRun.has(r.id)) jobsOfRun.set(r.id, JSON.parse(run(["api", `repos/${repo}/actions/runs/${r.id}/jobs?per_page=100`]))?.jobs ?? []);
						// Record every conclusion seen for the context, not only success: an `unseen` context the
						// deeper look finds FAILING exists and belongs in neverGreen, not "NO job by this name".
						if (seenOut) for (const j of jobsOfRun.get(r.id)) if (j.name === n.context && j.conclusion) (seenOut.get(n.context) ?? seenOut.set(n.context, new Set()).get(n.context)).add(j.conclusion);
						if (jobsOfRun.get(r.id).some((j) => j.name === n.context && j.conclusion === "success")) {
							green = true;
							break;
						}
					}
					if (runs.length < DEEPEN_PAGE_SIZE) break; // the workflow's history ends here
				}
			} catch {
				// A deepening that cannot read leaves the flag STANDING. Failing to clear an alarm is
				// the safe direction; clearing one on an unread page is not.
			}
		}
		if (green) cleared.push(n.context);
	}
	return cleared;
}

/** One page of `actions/workflows/<id>/runs` — the API's ceiling. */
const DEEPEN_PAGE_SIZE = 100;
/**
 * How far back the deeper look pages: 500 listed runs. Skipped runs cost one page read per hundred
 * and no jobs fetch, so this bounds the API calls at five list pages plus `depth` jobs pages per
 * workflow. Past it the flag stands — over-reporting is the deliberate direction (see readObservedJobs).
 */
const DEEPEN_MAX_PAGES = 5;

/**
 * `execFileSync`'s default maxBuffer is 1 MiB, and a 100-run page of `actions/workflows/<id>/runs`
 * is ~1.4 MB (measured on release-gate.yml, 2026-09-23). Past the buffer the call THROWS, and every
 * reader here treats a throw as "could not look" and leaves the flag standing — the safe direction,
 * but it meant the deeper look silently never happened.
 */
const GH_MAX_BUFFER = 64 * 1024 * 1024;

// ── READING THE API: retry what is transient, refuse what is not (#8751) ──────────────────────────
// The 2026-12-03 run of workflow-health.yml (47061485079) went red on ONE `gh: Server Error (HTTP
// 502)` while reading the live rulesets, and the same shape cost merge-signal-health two weekly
// verdicts until #8545 gave its shell reader retries. This file makes hundreds of reads per `--live`
// run (a jobs page per sampled run of every workflow), so one transient anywhere was a red job.
//
// The same classification as scripts/merge-signal-health.sh's `gh_read`: a 5xx, a 429, a 403 that
// names the secondary rate limit, and a network failure with no HTTP status are retried; everything
// else (404, 401, a plain 403) is TERMINAL on the first answer, because it will say the same thing
// three times. After the last attempt the error is rethrown unchanged, so every caller's existing
// "could not look ⇒ fail closed" path still sees it. The status is read from gh's stderr rendering
// (`HTTP 502`) — execFileSync gives no other handle on it.

/** Seconds slept before attempt 2 and attempt 3; attempts = 1 + this length. */
const GH_READ_BACKOFF = [2, 5];

/**
 * Why a failed `gh` call is worth retrying, or null when it is terminal.
 *
 * @param {unknown} e the error execFileSync threw
 * @returns {string | null}
 */
export function transientGhReason(e) {
	const text = `${e?.stderr ?? ""}\n${e?.message ?? e ?? ""}`;
	const status = /HTTP (\d{3})\b/.exec(text)?.[1];
	if (status) {
		if (status.startsWith("5")) return `HTTP ${status}`;
		if (status === "429") return "HTTP 429 rate limit";
		if (status === "403" && /secondary rate limit/i.test(text)) return "HTTP 403 secondary rate limit";
		return null;
	}
	if (/ECONNRESET|ETIMEDOUT|connection reset|timed out|timeout|unexpected EOF|TLS handshake/i.test(text)) return "network error";
	return null;
}

/** Blocks the (synchronous) caller for `seconds`. */
function sleepSync(seconds) {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, seconds * 1000);
}

/**
 * Runs `gh <args>` and returns its stdout, retrying transient failures per GH_READ_BACKOFF and
 * rethrowing the last error otherwise. `exec` and `sleep` are injectable for the self-test.
 *
 * @param {string[]} args
 * @param {{ exec?: (args: string[]) => string, sleep?: (seconds: number) => void, backoff?: number[], log?: (line: string) => void }} [opts]
 * @returns {string}
 */
export function ghRead(args, { exec = (a) => execFileSync("gh", a, { encoding: "utf8", maxBuffer: GH_MAX_BUFFER }), sleep = sleepSync, backoff = GH_READ_BACKOFF, log = (l) => console.error(l) } = {}) {
	const max = backoff.length + 1;
	for (let attempt = 1; ; attempt++) {
		try {
			return exec(args);
		} catch (e) {
			const reason = transientGhReason(e);
			if (!reason || attempt >= max) throw e;
			const delay = backoff[attempt - 1];
			log(`↻ gh ${args.join(" ")} → ${reason} (attempt ${attempt}/${max}); retrying in ${delay}s`);
			sleep(delay);
		}
	}
}

/**
 * The workflows that emit `context`: those where pass 1 saw a job by that exact name, plus those
 * where it saw an UNEXPANDED template name (`Leg (${{ matrix.x }})`) whose shape matches it.
 *
 * @param {string} context
 * @param {{name: string, workflow: number}[]} jobs
 * @returns {number[]}
 */
export function workflowsEmitting(context, jobs) {
	const out = new Set();
	for (const j of jobs) {
		if (!j.name) continue;
		if (j.name === context) {
			out.add(j.workflow);
			continue;
		}
		if (!j.name.includes("${{")) continue;
		const rx = j.name
			.split(/\$\{\{[^}]*\}\}/)
			.map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
			.join(".+");
		if (new RegExp(`^${rx}$`).test(context)) out.add(j.workflow);
	}
	return [...out];
}

/**
 * Read recent job names + conclusions across the repo's workflow runs.
 *
 * Bounded by `runLimit` because the question is "has this EVER gone green recently", not "produce a
 * history" — and an unbounded walk over a repo with this much CI is a rate-limit incident.
 *
 * SAMPLE BY WORKFLOW, NOT BY RECENCY. This took three tries, and each wrong one over-reported:
 *
 *   1. The most recent runs, unfiltered, reported ALL 19 required contexts as never-green —
 *      including `TypeScript (lint · types · test · docs)`, which passes on essentially every push.
 *      On a busy queue the newest runs are `in_progress`, so the window held runs with no verdict.
 *   2. `status=completed` reported the same 19, now all `cancelled`: Mergify's speculative queue
 *      drafts are cancelled constantly, so recent COMPLETED runs are mostly cancellations.
 *   3. `status=success` finally cleared the 12 ordinary contexts, but still flagged all seven
 *      release-gate legs. Four of those seven were wrong — `hero`, `elench-ai`, `console` and
 *      `audit` HAVE each gone green, inside runs whose overall conclusion was `failure`. A job's
 *      conclusion is independent of its run's, so filtering by run status discards real evidence.
 *
 * Every one of those windows sampled by RECENCY, and recency is dominated by the chattiest
 * workflow. A required context emitted by a rare, label-gated workflow (`release-gate.yml` runs
 * only on a labelled PR) is crowded out of any recency window long before it is crowded out of its
 * own workflow's history. So the frame is one slice per WORKFLOW: every workflow gets equal
 * representation and a rare leg is as visible as a chatty one.
 *
 * The remaining bound is stated rather than hidden: only the last `perWorkflow` runs of each
 * workflow are read, so a context that last passed longer ago than that reads as never-green. That
 * direction is deliberate — it over-reports a wedge risk rather than under-reporting one, and a
 * missed wedge is unrecoverable without `--admin` while a false alarm costs one look.
 *
 * FAIL-CLOSED, like every other reader in this file: an API error, or a walk that yields no jobs at
 * all, returns an error rather than an empty map. "I could not look" must never render as "I looked
 * and everything is fine" — that is the green-on-blindness defect this file exists to argue against.
 */
export function readObservedJobs(repo, { perWorkflow = 8, run = (args) => ghRead(args) } = {}) {
	try {
		const wfs = JSON.parse(run(["api", `repos/${repo}/actions/workflows?per_page=100`]));
		const wfIds = (wfs?.workflows ?? []).filter((w) => w.state === "active").map((w) => w.id);
		if (wfIds.length === 0) return { jobs: null, error: "the workflows endpoint returned no active workflows" };
		const jobs = [];
		let runsRead = 0;
		for (const wf of wfIds) {
			const runs = JSON.parse(run(["api", `repos/${repo}/actions/workflows/${wf}/runs?per_page=${perWorkflow}`]));
			for (const r of runs?.workflow_runs ?? []) {
				runsRead++;
				const page = JSON.parse(run(["api", `repos/${repo}/actions/runs/${r.id}/jobs?per_page=100`]));
				for (const j of page?.jobs ?? []) jobs.push({ name: j.name, conclusion: j.conclusion, status: j.status, workflow: wf });
			}
		}
		if (runsRead === 0) return { jobs: null, error: `read ${wfIds.length} workflow(s) and found no runs at all` };
		if (jobs.length === 0) return { jobs: null, error: `read ${runsRead} run(s) and found no jobs at all` };
		return { jobs, error: null };
	} catch (e) {
		return { jobs: null, error: String(e.message ?? e).split("\n")[0] };
	}
}

// ── THE SIXTH QUESTION: what REVIEW does a branch require, and does any document claim more? ──────
//
// Every question above is about STATUS CHECKS. None of them read the ruleset's `pull_request` rule,
// so a document could claim a review control that no ruleset has, and the one instrument that reads
// the live rulesets would never say so. That is #4942, measured 2026-09-23:
//
//   .github/workflows/e2e-nightly.yml justifies the e2e-dev OIDC widening with "a ruleset on `dev`
//   requiring CODEOWNERS review for `.github/workflows/**` and `infra/**`". .github/CODEOWNERS says
//   enforcement "comes from the branch protection rulesets on `main`/`staging`". The live rulesets
//   carry `require_code_owner_review: false` and `required_approving_review_count: 0` on ALL THREE
//   branches, and infra/github/main.tf declares the same. Both documents were false, and they also
//   disagreed with each other.
//
// RESOLVED 2026-09-23 by maintainer ruling on #4942: correct the documents, add no control. Both
// sentences were rewritten to say what is enforced, and their three records were deleted from
// REVIEW_CLAIMS, which is now EMPTY. The mechanism stays: the next document that claims a review
// control gets a record here, and is measured rather than believed. The self-test exercises the
// mechanism against `FIXTURE_REVIEW_CLAIMS` (the three historical records, over the historical text),
// and asserts that none of those sentences has come back into the real files.
//
// So this section does two things, and neither is a decision:
//
//   1. REPORT, per protected branch, `require_code_owner_review`, `required_approving_review_count`
//      and the number of path-scoped `required_reviewers` — live under `--live`, and HCL-vs-live as
//      drift, the same way the contexts are compared.
//   2. HOLD EACH ENUMERATED CLAIM against those settings, and say plainly when a document claims a
//      control the ruleset does not have.
//
// ⚠️ THE BOUND, stated because it is the shape this repo's worst guards have had: the claims are a
// HAND-WRITTEN list (`REVIEW_CLAIMS` below). A new sentence somewhere else that claims enforcement is
// not read by anything here. What the list does guarantee is that each claim it names is still where
// it says (a record whose text has gone fails, so the list cannot outlive its subject) and that each
// is measured against the ruleset rather than believed.
//
// WHY A FALSE CLAIM IS A WARNING AT PR TIME AND NOT A FAILURE. Both #4942 claims were false for a
// while before the fix — add the control, or withdraw the sentence — was chosen, and that choice is the
// maintainer's. Failing here
// would red every PR into dev over a decision no PR author can make. So a false claim that carries an
// `acknowledged` issue is a warning in-tree and a finding in the `--live` report; a false claim
// WITHOUT one fails; and an acknowledgement on a claim that now HOLDS fails too, so the ledger only
// shrinks. That is the same two-direction contract as `mergify_leads`.
//
// WHAT COUNTS AS THE CONTROL. `require_code_owner_review: true` on the claimed branch. A non-empty
// `required_reviewers` (GitHub's path-scoped reviewer rule, the natural way to express "CODEOWNERS
// review for these two globs") is reported as UNVERIFIED rather than as holding or refuted: this
// script has no captured shape of a populated one and does not evaluate its `file_patterns`, and
// guessing either way would be a verdict it has not earned.

/**
 * Enumerated places the tree CLAIMS a review control exists. Each `text` must match the file's
 * prose (comment markers and line breaks folded away — see `foldProse`).
 */
/** @type {typeof FIXTURE_REVIEW_CLAIMS} */
export const REVIEW_CLAIMS = [];

/**
 * The three records #4942 carried, kept for the self-test only: they exercise every verdict the
 * mechanism can reach, and the self-test asserts that none of their sentences is back in the tree.
 * They are NOT evaluated against the real files at PR time.
 */
const FIXTURE_REVIEW_CLAIMS = [
	{
		id: "codeowners-header",
		file: ".github/CODEOWNERS",
		text: /Required-review enforcement comes from the branch protection rulesets on `main`\/`staging`/,
		branches: ["main", "staging"],
		says: "code-owner review is enforced by the rulesets on `main` and `staging`",
		acknowledged: "#4942",
	},
	{
		id: "e2e-dev-compensating-control",
		file: ".github/workflows/e2e-nightly.yml",
		text: /a ruleset on `dev` requiring CODEOWNERS review for `\.github\/workflows\/\*\*` and `infra\/\*\*`/,
		branches: ["dev"],
		says: "a ruleset on `dev` requires CODEOWNERS review for `.github/workflows/**` and `infra/**` — the stated compensating control for the e2e-dev OIDC widening",
		acknowledged: "#4942",
	},
	{
		id: "e2e-advisory-off-main-staging",
		file: ".github/workflows/e2e-nightly.yml",
		text: /CODEOWNERS is advisory off `main`\/`staging`/,
		branches: ["main", "staging"],
		says: "CODEOWNERS is advisory only OFF `main`/`staging` — i.e. enforced on them",
		acknowledged: "#4942",
	},
];

/**
 * The text the #4942 records were written against, verbatim as it stood before the correction, so the
 * self-test can drive the mechanism without the real files still carrying a false sentence.
 */
const HISTORICAL_CLAIM_TEXT = new Map([
	[".github/CODEOWNERS", [
		"# Code owners — auto-requested as reviewers on PRs that touch matching paths.",
		"# Required-review enforcement comes from the branch protection rulesets on",
		"# `main`/`staging` (see deploy/prod/README.md). Replace @bobikenobi12 with an",
		"# @alethialabs-io/<team> once teams exist.",
		"",
	].join("\n")],
	[".github/workflows/e2e-nightly.yml", [
		"jobs:",
		"  provision:",
		"    # THE COMPENSATING CONTROL, and the reason this is safe at all: a ruleset on `dev` requiring",
		"    # CODEOWNERS review for `.github/workflows/**` and `infra/**`. Widening to `dev` is only dangerous",
		"    # because Mergify auto-lands PRs there and CODEOWNERS is advisory off `main`/`staging`; two globs",
		"    # remove exactly that path — a PR editing the file that HOLDS the credential — and leave every other",
		"    # lane autonomous.",
		"",
	].join("\n")],
]);

/**
 * Fold a file into one line of prose, dropping each line's indentation and leading comment markers,
 * and keep the map back to line numbers — so a claim wrapped across two `#` comment lines is found,
 * and reported at the line it starts on.
 *
 * @param {string} text
 * @returns {{flat: string, lineOf: (index: number) => number}}
 */
export function foldProse(text) {
	const starts = [];
	const parts = [];
	let at = 0;
	for (const line of text.split("\n")) {
		const body = line.replace(/^\s*(?:#+|\/\/+)?\s*/, "");
		starts.push(at);
		parts.push(body);
		at += body.length + 1;
	}
	const flat = parts.join(" ");
	const lineOf = (index) => {
		let i = 0;
		while (i + 1 < starts.length && starts[i + 1] <= index) i++;
		return i + 1;
	};
	return { flat, lineOf };
}

/**
 * The effective review requirement on one branch, from `GET /repos/{o}/{r}/rules/branches/{branch}`.
 *
 * Several rulesets can each contribute a `pull_request` rule, and GitHub enforces the strictest, so
 * the counts take the max and the code-owner flag is true if ANY rule sets it. A `pull_request` rule
 * whose fields are not the types this expects THROWS — reading a missing boolean as `false` is the
 * jq `//` trap #4942 nearly shipped the opposite finding from.
 *
 * @param {unknown[]} rules
 * @param {string} branch
 * @returns {{pullRequestRules: number, requiredApprovingReviewCount: number, requireCodeOwnerReview: boolean, requiredReviewers: number}}
 */
export function reviewFromBranchRules(rules, branch) {
	const prs = rules.filter((r) => r?.type === "pull_request");
	let requiredApprovingReviewCount = 0;
	let requireCodeOwnerReview = false;
	let requiredReviewers = 0;
	for (const r of prs) {
		const p = r.parameters;
		if (typeof p?.required_approving_review_count !== "number" || typeof p?.require_code_owner_review !== "boolean") {
			throw new Error(`the \`pull_request\` rule on \`${branch}\` (ruleset ${r.ruleset_id ?? "?"}) does not carry a numeric \`required_approving_review_count\` and a boolean \`require_code_owner_review\` — an unknown shape, not a "no"`);
		}
		requiredApprovingReviewCount = Math.max(requiredApprovingReviewCount, p.required_approving_review_count);
		requireCodeOwnerReview = requireCodeOwnerReview || p.require_code_owner_review;
		if (p.required_reviewers !== undefined && !Array.isArray(p.required_reviewers)) {
			throw new Error(`the \`pull_request\` rule on \`${branch}\` carries a \`required_reviewers\` that is not an array`);
		}
		requiredReviewers += (p.required_reviewers ?? []).length;
	}
	return { pullRequestRules: prs.length, requiredApprovingReviewCount, requireCodeOwnerReview, requiredReviewers };
}

/**
 * The review requirement each `github_repository_ruleset` in main.tf DECLARES.
 *
 * `require_code_owner_review` absent means `false` (the provider's default — and what protect-dev
 * relies on today). `required_approving_review_count` absent, or either one set to
 * anything but a literal, is an ERROR: this script would otherwise be reporting a number it made up.
 *
 * It also reads WHICH BRANCHES each ruleset targets (`target`, `enforcement`, and
 * `conditions.ref_name`), because GitHub enforces the MERGE of every active ruleset that targets a
 * branch — see `hclReviewByBranch`. A `ref_name` list that is not string literals is an ERROR, for
 * the same reason a non-literal count is.
 *
 * @param {string} mainText
 * @returns {{name: string, target: string | null, enforcement: string | null, include: string[], exclude: string[], review: {pullRequestRules: number, requiredApprovingReviewCount: number, requireCodeOwnerReview: boolean, requiredReviewers: number}}[]}
 */
export function parseHclReview(mainText) {
	const src = stripHclComments(mainText);
	const out = [];
	const re = /resource\s+"github_repository_ruleset"\s+"([^"]+)"\s*\{/g;
	for (let m = re.exec(src); m; m = re.exec(src)) {
		const nextBlock = src.indexOf('resource "github_repository_ruleset"', re.lastIndex);
		const body = src.slice(m.index, nextBlock < 0 ? src.length : nextBlock);
		const name = /\bname\s*=\s*"([^"]+)"/.exec(body)?.[1] ?? m[1];
		const blocks = hclBlocks(body, "pull_request", name);
		const target = /\btarget\s*=\s*"([^"]+)"/.exec(body)?.[1] ?? null;
		const enforcement = /\benforcement\s*=\s*"([^"]+)"/.exec(body)?.[1] ?? null;
		const refName = hclBlocks(hclBlocks(body, "conditions", name).join("\n"), "ref_name", name).join("\n");
		const refList = (key) => {
			const raw = new RegExp(`\\b${key}\\s*=\\s*(\\[[^\\]]*\\]|\\S+)`).exec(refName)?.[1];
			if (raw === undefined) return [];
			if (!raw.startsWith("[")) throw new Error(`${MAIN}: ruleset \`${name}\`'s \`ref_name.${key}\` is \`${raw}\`; only a list of string literals is modelled.`);
			const inner = raw.slice(1, -1).trim();
			if (inner === "") return [];
			return inner.split(",").map((s) => s.trim()).filter((s) => s !== "").map((s) => {
				const lit = /^"([^"]*)"$/.exec(s);
				if (!lit) throw new Error(`${MAIN}: ruleset \`${name}\`'s \`ref_name.${key}\` carries \`${s}\`; only string literals are modelled.`);
				return lit[1];
			});
		};
		const include = refList("include");
		const exclude = refList("exclude");
		let requiredApprovingReviewCount = 0;
		let requireCodeOwnerReview = false;
		let requiredReviewers = 0;
		for (const b of blocks) {
			const count = /\brequired_approving_review_count\s*=\s*(\S+)/.exec(b)?.[1];
			if (count === undefined || !/^\d+$/.test(count)) throw new Error(`${MAIN}: ruleset \`${name}\`'s \`pull_request\` block sets \`required_approving_review_count\` to ${count === undefined ? "nothing" : `\`${count}\``}; only a literal number is modelled.`);
			requiredApprovingReviewCount = Math.max(requiredApprovingReviewCount, Number(count));
			const owner = /\brequire_code_owner_review\s*=\s*(\S+)/.exec(b)?.[1];
			if (owner !== undefined && owner !== "true" && owner !== "false") throw new Error(`${MAIN}: ruleset \`${name}\`'s \`require_code_owner_review\` is \`${owner}\`; only a literal true/false is modelled.`);
			requireCodeOwnerReview = requireCodeOwnerReview || owner === "true";
			requiredReviewers += (b.match(/\brequired_reviewers\s*\{/g) ?? []).length;
		}
		out.push({ name, target, enforcement, include, exclude, review: { pullRequestRules: blocks.length, requiredApprovingReviewCount, requireCodeOwnerReview, requiredReviewers } });
	}
	if (out.length === 0) throw new Error(`${MAIN}: no \`github_repository_ruleset\` resources found to read review requirements from.`);
	return out;
}

/**
 * The bodies of every `<name> { … }` block in `text`, brace-matched (comments already stripped).
 *
 * @param {string} text
 * @param {string} block
 * @param {string} ruleset only for the error message
 * @returns {string[]}
 */
function hclBlocks(text, block, ruleset) {
	const bodies = [];
	const open = new RegExp(`\\b${block}\\s*\\{`, "g");
	for (let p = open.exec(text); p; p = open.exec(text)) {
		let depth = 1;
		let i = open.lastIndex;
		for (; i < text.length && depth > 0; i++) {
			if (text[i] === "{") depth++;
			else if (text[i] === "}") depth--;
		}
		if (depth !== 0) throw new Error(`${MAIN}: the \`${block}\` block in ruleset \`${ruleset}\` is never closed.`);
		bodies.push(text.slice(open.lastIndex, i - 1));
	}
	return bodies;
}

/**
 * Whether one `ref_name` pattern names `branch`, as GitHub evaluates it: `~ALL`, `~DEFAULT_BRANCH`,
 * or `refs/heads/<fnmatch>` where `*` stays inside one path segment and `**` crosses them. Anything
 * else THROWS — a pattern this does not model must not silently read as "does not target".
 *
 * @param {string} pattern
 * @param {string} branch
 * @param {string} defaultBranch the repository's default branch (`main` here)
 * @returns {boolean}
 */
export function refPatternTargets(pattern, branch, defaultBranch = "main") {
	if (pattern === "~ALL") return true;
	if (pattern === "~DEFAULT_BRANCH") return branch === defaultBranch;
	if (!pattern.startsWith("refs/heads/")) throw new Error(`${MAIN}: the ref_name pattern \`${pattern}\` is not modelled (only \`~ALL\`, \`~DEFAULT_BRANCH\` and \`refs/heads/…\`).`);
	const glob = pattern.slice("refs/heads/".length);
	const rx = glob
		.split("**")
		.map((part) => part.split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join("[^/]*"))
		.join(".*");
	return new RegExp(`^${rx}$`).test(branch);
}

/**
 * Where live and declared review requirements differ, per ruleset. Only the fields this reports are
 * compared; a difference is drift for the same reason a context is — the HCL is the intent, the live
 * ruleset is what binds, and an apply would move one onto the other.
 *
 * @param {{rulesets: {name: string, branch: string, review: object}[], hcl: {name: string, review: object}[]}} args
 */
export function compareLiveReview({ rulesets, hcl }) {
	// Per BRANCH, not per ruleset name: `rules/branches/<branch>` is the merge of every active
	// ruleset targeting it, so the HCL side must be the same merge (PR #4966 review).
	const declaredByBranch = hclReviewByBranch(hcl, rulesets.map((rs) => rs.branch));
	return rulesets.map((rs) => {
		const declared = declaredByBranch.get(rs.branch) ?? null;
		const drift = [];
		// A review rule this could not parse is "could not look", never "no drift" and never drift.
		if (rs.review === null) return { name: rs.name, branch: rs.branch, live: null, hcl: declared, drift, unreadable: rs.reviewError ?? "unknown error" };
		if (!declared) drift.push(`infra/github declares no active ruleset targeting \`${rs.branch}\``);
		else {
			// PRESENCE first: a deleted live `pull_request` rule reads as false/0/0 — which is exactly
			// what the HCL declares today — so without this the field comparison below reports
			// agreement while pushes no longer need a PR at all (PR #4966 review, second pass).
			if ((declared.pullRequestRules > 0) !== (rs.review.pullRequestRules > 0)) {
				drift.push(
					rs.review.pullRequestRules > 0
						? "a `pull_request` rule is live but the HCL declares none"
						: "the HCL declares a `pull_request` rule but none is live — pushes to this branch no longer need a PR",
				);
			}
			for (const k of ["requireCodeOwnerReview", "requiredApprovingReviewCount", "requiredReviewers"]) {
				if (declared[k] !== rs.review[k]) drift.push(`\`${REVIEW_FIELD[k]}\` is ${String(rs.review[k])} live but ${String(declared[k])} in the HCL`);
			}
		}
		return { name: rs.name, branch: rs.branch, live: rs.review, hcl: declared, drift, unreadable: null };
	});
}

/** The API's field names, so the report says what `gh api` would show rather than a JS identifier. */
const REVIEW_FIELD = {
	requireCodeOwnerReview: "require_code_owner_review",
	requiredApprovingReviewCount: "required_approving_review_count",
	requiredReviewers: "required_reviewers",
};

/**
 * Hold each enumerated claim against a branch → review map (live or declared).
 *
 * Per claim: `missing-file` or `stale` when the claim cannot be found where the record says (the
 * record has outlived its subject); otherwise, per claimed branch, `holds` when code-owner review is
 * required, `unverified` when only path-scoped reviewers exist (not evaluated — see the header),
 * `refuted` when neither. The claim's verdict is the worst of its branches.
 *
 * @param {{claims: typeof FIXTURE_REVIEW_CLAIMS, readFile: (f: string) => string | null, reviewByBranch: Map<string, object>}} args
 */
export function evaluateReviewClaims({ claims, readFile, reviewByBranch }) {
	return claims.map((claim) => {
		const text = readFile(claim.file);
		if (text === null) return { claim, line: null, verdict: "missing-file", branches: [] };
		const { flat, lineOf } = foldProse(text);
		const m = claim.text.exec(flat);
		if (!m) return { claim, line: null, verdict: "stale", branches: [] };
		const branches = claim.branches.map((branch) => {
			const r = reviewByBranch.get(branch);
			// Present but null: the live review rule could not be parsed. Not refuted — unknown.
			if (r === null) return { branch, verdict: "unverified", why: "the live `pull_request` rule on this branch could not be parsed (see the review requirements above)", unreadable: true };
			if (!r) return { branch, verdict: "refuted", why: "no ruleset protects this branch" };
			if (r.requireCodeOwnerReview === true) return { branch, verdict: "holds", why: "`require_code_owner_review: true`" };
			if (r.requiredReviewers > 0) return { branch, verdict: "unverified", why: `\`require_code_owner_review: false\`, but ${r.requiredReviewers} path-scoped \`required_reviewers\` entr${r.requiredReviewers === 1 ? "y" : "ies"} this script does not evaluate` };
			return { branch, verdict: "refuted", why: `\`require_code_owner_review: false\`, \`required_approving_review_count: ${r.requiredApprovingReviewCount}\`, no path-scoped reviewers` };
		});
		const rank = { refuted: 2, unverified: 1, holds: 0 };
		const verdict = branches.reduce((w, b) => (rank[b.verdict] > rank[w] ? b.verdict : w), "holds");
		return { claim, line: lineOf(m.index), verdict, branches };
	});
}

/**
 * The in-tree (PR-time) reading of the claims, measured against the HCL. See the header for why a
 * false-but-acknowledged claim warns rather than fails, and why an acknowledgement on a claim that
 * now holds is itself a failure.
 */
export function compareReviewClaims(evaluated, source) {
	const failures = [];
	const notes = [];
	for (const e of evaluated) {
		const { claim } = e;
		if (e.verdict === "missing-file") {
			failures.push(`${claim.file}: the review claim \`${claim.id}\` points at a file that does not exist. Update or delete its record in REVIEW_CLAIMS (scripts/ci/check-required-checks.mjs) — a record for a claim nobody makes is stale evidence.`);
			continue;
		}
		if (e.verdict === "stale") {
			failures.push(`${claim.file}: the review claim \`${claim.id}\` (${claim.says}) is no longer in the file. If the sentence was corrected or withdrawn, delete its record in REVIEW_CLAIMS (scripts/ci/check-required-checks.mjs); if it was reworded, update the record's \`text\` so the claim is still measured.`);
			continue;
		}
		const where = `${claim.file}:${e.line}`;
		const detail = e.branches.filter((b) => b.verdict !== "holds").map((b) => `\`${b.branch}\`: ${b.why}`).join("; ");
		if (e.verdict === "holds") {
			if (claim.acknowledged) failures.push(`${where}: the review claim \`${claim.id}\` now HOLDS against ${source}, but its record still carries \`acknowledged: "${claim.acknowledged}"\`. Delete the acknowledgement — this list only shrinks.`);
			continue;
		}
		const msg = `${where} claims ${claim.says}. ${source} ${e.verdict === "refuted" ? "does NOT have that control" : "cannot confirm it"} — ${detail}.`;
		if (claim.acknowledged) notes.push(`${msg} Known and tracked in ${claim.acknowledged}; the fix (add the control, or correct the sentence) is the maintainer's.`);
		else failures.push(`${msg} Either the control must exist or the sentence must say what is true. If it is a known gap awaiting a decision, record it with \`acknowledged: "#<issue>"\` in REVIEW_CLAIMS.`);
	}
	return { failures, notes };
}

/**
 * The `--live` reading of the claims: the report lines, and whether any of them is LIVE DRIFT.
 *
 * WHAT MAY SET THE DRIFT EXIT, and why so little. Exit 2 from `--live` opens the
 * `tracker:required-checks-drift` issue, whose body promises "it closes itself once an apply lands".
 * So only a finding an apply could clear may set it. An ACKNOWLEDGED false claim cannot be cleared
 * that way — the HCL refutes it too, so it would hold the issue open forever and bury every real
 * status-check drift under an issue that is always open. It is REPORTED, not counted. A stale or
 * missing record is a TREE problem, and the PR-time run already fails on it (`compareReviewClaims`);
 * it is reported here with that said, and not counted either. An acknowledged claim that now HOLDS
 * live is reported as such; the PR-time run fails it once the HCL declares the control too (and if
 * the HCL does not, `compareLiveReview` reports that as review drift).
 *
 * What DOES count: an UNacknowledged claim the live ruleset does not honour. The PR-time run fails an
 * unacknowledged claim the HCL refutes, so reaching here means the HCL declares the control and the
 * live ruleset lacks it — which is exactly what an apply fixes.
 *
 * @param {ReturnType<typeof evaluateReviewClaims>} evaluated
 * @returns {{lines: string[], drift: boolean}}
 */
export function reportLiveClaims(evaluated) {
	const lines = [];
	let drift = false;
	let anyFalse = false;
	for (const e of evaluated) {
		const { claim } = e;
		if (e.verdict === "missing-file" || e.verdict === "stale") {
			lines.push(`- \`${claim.id}\` — the claim is no longer in \`${claim.file}\`; its record in REVIEW_CLAIMS is stale. That is a tree problem, not live drift: the PR-time run fails on it, and no apply would fix it.`);
			continue;
		}
		const where = `\`${claim.file}:${e.line}\``;
		if (e.verdict === "holds") {
			lines.push(`- ${where} claims ${claim.says} — **holds** live.${claim.acknowledged ? ` Its record still carries \`acknowledged: "${claim.acknowledged}"\`; delete it (the PR-time run fails on this once the HCL declares the control).` : ""}`);
			continue;
		}
		anyFalse = true;
		const verb = e.verdict === "refuted" ? "**The live ruleset does NOT have this control.**" : "**UNVERIFIED** — this script cannot confirm it.";
		lines.push(`- ${where} claims ${claim.says}. ${verb}`);
		for (const b of e.branches.filter((x) => x.verdict !== "holds")) lines.push(`  - \`${b.branch}\`: ${b.why}`);
		if (claim.acknowledged) lines.push(`  - known and tracked in ${claim.acknowledged} — reported, not counted as drift: no apply can clear it.`);
		// A branch whose live rule could not be parsed is a blind spot, not drift.
		else if (e.branches.some((b) => b.verdict !== "holds" && b.unreadable !== true)) drift = true;
	}
	if (anyFalse) lines.push("", `A false claim is fixed one of two ways, and choosing is the maintainer's: add the control in \`infra/github/\` and apply it, or correct the sentence. Correcting it also means deleting its record in \`REVIEW_CLAIMS\` (scripts/ci/check-required-checks.mjs).`);
	return { lines, drift };
}

/**
 * Branch → the review the HCL declares for it: the MERGE of every active branch ruleset whose
 * `ref_name` conditions target that branch, strictest wins — the same merge GitHub applies and
 * `reviewFromBranchRules` reads back from `rules/branches/<branch>`. Counts take the max, the
 * code-owner flag is true if ANY ruleset sets it, path-scoped reviewers add up.
 *
 * Reading only the ruleset NAMED `protect-<branch>` was wrong the moment the control lands as its own
 * ruleset — the natural shape of the #4942 fix: the HCL would declare it and still read as refuted,
 * and the applied result would read as permanent drift. A ruleset in `evaluate` or `disabled` mode
 * enforces nothing and does not appear in the live merge, so it is left out here too.
 *
 * @param {ReturnType<typeof parseHclReview>} hcl
 * @param {string[]} branches the branches to answer for (default: the three protected ones)
 * @returns {Map<string, {pullRequestRules: number, requiredApprovingReviewCount: number, requireCodeOwnerReview: boolean, requiredReviewers: number, rulesets: string[]}>}
 */
export function hclReviewByBranch(hcl, branches = RULESET_BRANCHES.map(([b]) => b)) {
	const byBranch = new Map();
	for (const branch of branches) {
		const targeting = hcl.filter(
			(h) =>
				h.target === "branch" &&
				h.enforcement === "active" &&
				h.include.some((p) => refPatternTargets(p, branch)) &&
				!h.exclude.some((p) => refPatternTargets(p, branch)),
		);
		if (targeting.length === 0) continue;
		byBranch.set(branch, {
			pullRequestRules: targeting.reduce((n, h) => n + h.review.pullRequestRules, 0),
			requiredApprovingReviewCount: Math.max(...targeting.map((h) => h.review.requiredApprovingReviewCount)),
			requireCodeOwnerReview: targeting.some((h) => h.review.requireCodeOwnerReview),
			requiredReviewers: targeting.reduce((n, h) => n + h.review.requiredReviewers, 0),
			rulesets: targeting.map((h) => h.name),
		});
	}
	return byBranch;
}

// ── THE SEVENTH QUESTION: can a label create a run that SUPERSEDES a required context? (#7654) ─────
//
// Every question above asks what is REQUIRED. This one asks whether what reports a required context
// can be HIDDEN after it reported. On #7640 all seven `Release gate (<leg>)` contexts passed, and
// protect-main still read them as "Expected — Waiting for status to be reported": release-please had
// added `autorelease: pending` in the same second it opened the PR, release-gate.yml listed `labeled`
// in its `pull_request` types, and the `labeled` run (every job skipped) was newer than the `opened`
// run on the same head sha, so its check suite was the one GitHub showed for that workflow. No list
// above could see it. Every name agreed; a run that should never have existed hid the ones that did.
//
// THE RULE IS AN ALLOWLIST OF ACTIVITY TYPES, not a ban on `labeled`. A workflow that reports a
// context protect-main requires may trigger on `pull_request` / `pull_request_target` only for
// `opened`, `synchronize`, `reopened` and `ready_for_review` (or for no `types:` at all, which GitHub
// reads as the first three). Each of those runs the full workflow on a non-draft PR. `labeled` is the
// type that fired; `unlabeled`, `edited`, `assigned` and the rest are the same shape on a different
// day, and a deny-list naming only the one that fired is the guard whose cheapest escape route is to
// deepen the defect.
//
// WHICH WORKFLOWS, and the bound. A workflow is in scope when it is release-gate.yml (its job name is
// a TEMPLATE that renders all seven gate contexts, read by the fifth question's parser), or when one
// of its jobs carries a literal `name:` (or, with no name, a job key) equal to a context in
// `required_status_checks`. A context rendered from an expression other than the gate's
// `matrix.project`, or one reported by an app rather than a job, is outside that net. Today all of
// protect-main's contexts are in it (ci.yml's `CI required`, branch-flow-guard.yml, cla.yml's
// `contribution-legal`, and the seven legs), and the self-test asserts the real tree finds them.

/** Activity types a required-context workflow may trigger on. See the section note above. */
export const SAFE_PR_TYPES = ["opened", "synchronize", "reopened", "ready_for_review"];

/**
 * The `pull_request` / `pull_request_target` triggers in a workflow's `on:` block, each with the
 * activity types it lists, or `null` when it lists none (GitHub's default set).
 *
 * Line-wise, like every parser here. It understands `on: pull_request`, `on: [a, b]`, and a block
 * `on:` whose event keys sit at two spaces with `types:` at four, as a flow list or a block list. A
 * `types:` it cannot read THROWS: an unreadable trigger is not a safe one.
 *
 * @param {string} text the workflow file
 * @param {string} file its path, for messages
 * @returns {{event: string, types: string[] | null}[]}
 */
export function parsePullRequestTriggers(text, file) {
	const lines = text.split("\n");
	const at = lines.findIndex((l) => /^(on|"on"|'on'):/.test(l));
	if (at < 0) throw new Error(`${file}: no top-level \`on:\` key. A workflow with no trigger is not a shape this check has seen; the parse is wrong.`);
	const inline = lines[at].replace(/^[^:]+:/, "").replace(/\s+#.*$/, "").trim();
	const PR = /^(pull_request|pull_request_target)$/;
	if (inline !== "") {
		const names = inline.replace(/^\[|\]$/g, "").split(",").map((s) => s.trim()).filter(Boolean);
		return names.filter((n) => PR.test(n)).map((event) => ({ event, types: null }));
	}
	const block = [];
	for (let i = at + 1; i < lines.length; i++) {
		if (/^\S/.test(lines[i])) break;
		block.push(lines[i]);
	}
	const out = [];
	for (let i = 0; i < block.length; i++) {
		const m = /^ {2}(pull_request|pull_request_target):\s*(.*?)\s*(#.*)?$/.exec(block[i]);
		if (!m) continue;
		const event = m[1];
		if (m[2] !== "" && m[2] !== "{}" && m[2] !== "null") throw new Error(`${file}: \`${event}: ${m[2]}\` is a shape this check does not read.`);
		let types = null;
		for (let j = i + 1; j < block.length && !/^ {0,2}\S/.test(block[j]); j++) {
			const t = /^ {4}types:\s*(.*?)\s*(#.*)?$/.exec(block[j]);
			if (!t) continue;
			if (/^\[.*\]$/.test(t[1])) {
				types = t[1].slice(1, -1).split(",").map((s) => s.trim().replace(/^(['"])(.*)\1$/, "$2")).filter(Boolean);
			} else if (t[1] === "") {
				types = [];
				for (let k = j + 1; k < block.length; k++) {
					const item = /^ {6}- +['"]?([A-Za-z_]+)['"]?\s*(#.*)?$/.exec(block[k]);
					if (item) types.push(item[1]);
					else if (/^\s*(#.*)?$/.test(block[k])) continue;
					else break;
				}
			} else {
				types = [t[1].replace(/^(['"])(.*)\1$/, "$2")];
			}
			if (types.length === 0) throw new Error(`${file}: \`${event}.types\` parsed to ZERO types. An empty list is not GitHub's default; the parse is wrong.`);
		}
		out.push({ event, types });
	}
	return out;
}

/**
 * The required contexts a workflow reports through a literal job `name:` (or a nameless job's key).
 *
 * @param {string} text
 * @param {string[]} required
 * @returns {string[]}
 */
export function literalRequiredContexts(text, required) {
	let jobs;
	try {
		jobs = parseWorkflowJobs(text);
	} catch {
		return [];
	}
	const out = [];
	for (const j of jobs) {
		const m = /^ {4}name:[ \t]*(.+?)[ \t]*$/m.exec(j.body);
		const name = m ? m[1].replace(/^(['"])(.*)\1$/, "$2") : j.key;
		if (required.includes(name)) out.push(name);
	}
	return out;
}

/**
 * Findings for every in-scope workflow whose `pull_request` triggers list an activity type outside
 * SAFE_PR_TYPES. Pure, so the self-test drives it with fixture texts.
 *
 * @param {object} args
 * @param {{path: string, text: string}[]} args.workflows every workflow file
 * @param {string[]} args.required `required_status_checks`, unfiltered (what protect-main takes)
 * @param {string} args.gateWorkflow the path of the gate workflow, always in scope
 * @returns {{failures: string[], scoped: {path: string, contexts: string[]}[]}}
 */
export function compareTriggerTypes({ workflows, required, gateWorkflow }) {
	const failures = [];
	const scoped = [];
	for (const w of workflows) {
		const contexts = literalRequiredContexts(w.text, required);
		if (w.path === gateWorkflow) contexts.push("Release gate (<leg>)");
		if (contexts.length === 0) continue;
		scoped.push({ path: w.path, contexts });
		for (const { event, types } of parsePullRequestTriggers(w.text, w.path)) {
			const bad = (types ?? []).filter((t) => !SAFE_PR_TYPES.includes(t));
			if (bad.length === 0) continue;
			failures.push(
				`${w.path} reports ${contexts.map((c) => `\`${c}\``).join(", ")}, which protect-main requires, and its \`${event}\` trigger lists ${bad.map((t) => `\`${t}\``).join(", ")}. ` +
					`Such an event creates a newer run on the SAME head sha; when its jobs skip, GitHub shows that run's suite for the workflow and the required context reads "Expected" with nothing red (#7640, #7654). ` +
					`Allowed: ${SAFE_PR_TYPES.join(", ")}. Serve the event from a separate workflow that calls this one (release-gate-label.yml is the pattern): a called job reports as \`<caller job> / <job>\`, which no required check names.`,
			);
		}
	}
	return { failures, scoped };
}

// ── THE EIGHTH QUESTION: require_extra_approval_for_unattributed_changes stays FALSE (#7654) ───────
//
// Maintainer decision, 2026-11-25: false on protect-dev and protect-main. The provider cannot set it
// and GitHub defaults it TRUE on any ruleset write that omits it, so infra/github/main.tf re-asserts it
// after every ruleset write with a `terraform_data` per ruleset. Two halves, as everywhere here:
//
//   · IN-TREE: every `github_repository_ruleset` with a `pull_request` block has a `terraform_data`
//     whose `replace_triggered_by` names it and whose environment passes its `ruleset_id`. Deleting
//     one, or adding a ruleset without one, fails the PR.
//   · LIVE (`--live`): `rules/branches/<branch>` carries the parameter in each `pull_request` rule.
//     `true` on any of them is DRIFT (exit 2, workflow-health.yml's tracker issue). A rule that does
//     not carry the field at all is "could not look" (exit 1 when nothing else drifted), never a pass:
//     a field GitHub stops returning is not a field that is false.

/** The parameter, named once. */
export const UNATTRIBUTED = "require_extra_approval_for_unattributed_changes";

/**
 * Each ruleset label in main.tf that declares a `pull_request` block, and whether a `terraform_data`
 * re-asserts the flag for it.
 *
 * @param {string} mainText
 * @returns {{failures: string[], wired: string[]}}
 */
export function compareUnattributedReassert(mainText) {
	const src = stripHclComments(mainText);
	const rulesets = parseRulesetWiring(mainText).map((r) => r.label);
	const blocks = [];
	const re = /resource\s+"terraform_data"\s+"([^"]+)"\s*\{/g;
	for (let m = re.exec(src); m; m = re.exec(src)) {
		const next = src.indexOf("\nresource ", re.lastIndex);
		blocks.push({ label: m[1], body: src.slice(m.index, next < 0 ? src.length : next) });
	}
	const failures = [];
	const wired = [];
	for (const label of rulesets) {
		const start = src.search(new RegExp(`resource\\s+"github_repository_ruleset"\\s+"${escapeRe(label)}"`));
		const next = src.indexOf("\nresource ", start + 1);
		const body = src.slice(start, next < 0 ? src.length : next);
		if (!/\bpull_request\s*\{/.test(body)) continue;
		const ref = `github_repository_ruleset.${label}`;
		const hit = blocks.find(
			(b) =>
				new RegExp(`replace_triggered_by\\s*=\\s*\\[[^\\]]*\\b${escapeRe(ref)}\\b(?!\\.)`).test(b.body) &&
				new RegExp(`\\b${escapeRe(ref)}\\.ruleset_id\\b`).test(b.body) &&
				/local-exec/.test(b.body),
		);
		if (hit) wired.push(`${label} → terraform_data.${hit.label}`);
		else
			failures.push(
				`${MAIN}: ruleset \`${label}\` has a \`pull_request\` block and no \`terraform_data\` re-asserts \`${UNATTRIBUTED} = false\` after it is written (a block with \`replace_triggered_by = [${ref}]\`, \`${ref}.ruleset_id\` and a local-exec). ` +
					`The provider omits the field and GitHub then sets it TRUE, so the next apply would undo the maintainer's 2026-11-25 decision without the plan showing it (#7654).`,
			);
	}
	return { failures, wired };
}

/**
 * The flag's value in every `pull_request` rule GitHub returns for one branch.
 *
 * @param {unknown[]} rules the `rules/branches/<branch>` response
 * @returns {{values: (boolean|undefined)[], rulesetIds: (number|undefined)[]}}
 */
export function unattributedFromBranchRules(rules) {
	const prs = rules.filter((r) => r?.type === "pull_request");
	return {
		values: prs.map((r) => {
			const v = r?.parameters?.[UNATTRIBUTED];
			return typeof v === "boolean" ? v : undefined;
		}),
		rulesetIds: prs.map((r) => r?.ruleset_id),
	};
}

/**
 * The `--live` verdict for the flag across the protected branches.
 *
 * @param {{branch: string, name: string, unattributed: ReturnType<typeof unattributedFromBranchRules> | null}[]} rulesets
 * @returns {{lines: string[], drift: boolean, blind: boolean}}
 */
export function reportUnattributed(rulesets) {
	const lines = [];
	let drift = false;
	let blind = false;
	for (const rs of rulesets) {
		const u = rs.unattributed;
		if (!u) {
			blind = true;
			lines.push(`- **${rs.name}** (branch \`${rs.branch}\`) — could not read the rules. Not "false"; no measurement.`);
			continue;
		}
		if (u.values.length === 0) {
			lines.push(`- **${rs.name}** (branch \`${rs.branch}\`) — no \`pull_request\` rule, so the flag does not apply (the review-requirements section above reports that absence).`);
			continue;
		}
		const on = u.values.map((v, i) => ({ v, id: u.rulesetIds[i] }));
		const tru = on.filter((x) => x.v === true);
		const unknown = on.filter((x) => x.v === undefined);
		if (tru.length) {
			drift = true;
			lines.push(`- **${rs.name}** (branch \`${rs.branch}\`) — \`${UNATTRIBUTED}: true\` on ruleset ${tru.map((x) => x.id ?? "?").join(", ")}. DRIFT from the maintainer's 2026-11-25 decision (false). A ruleset write that omitted the field (any provider write does) or a hand edit put it back; re-run the apply, whose \`terraform_data\` re-asserts it, or PUT it false (infra/github/README.md).`);
		} else if (unknown.length) {
			blind = true;
			lines.push(`- **${rs.name}** (branch \`${rs.branch}\`) — the \`pull_request\` rule on ruleset ${unknown.map((x) => x.id ?? "?").join(", ")} does not carry a boolean \`${UNATTRIBUTED}\`. An absent field is not a false one; no measurement.`);
		} else {
			lines.push(`- **${rs.name}** (branch \`${rs.branch}\`) — \`${UNATTRIBUTED}: false\` · as decided`);
		}
	}
	return { lines, drift, blind };
}

// ── THE NINTH QUESTION: every `pull_request_target` workflow is allowed by a declared policy (#8572) ─
//
// Since 2026-12-02 GitHub blocks `pull_request_target` on public repos unless an Actions event policy
// allows it. A blocked run is a `startup_failure`: no job, no log, nothing in the workflow that says
// why. cla.yml's required `contribution-legal` ran that way for thirteen hours and nothing merged. So
// a NEW `pull_request_target` workflow, or a renamed one, would silently never start — the class this
// question exists for. The policies are declared in infra/github/main.tf
// (`local.actions_event_policies`, applied by a `terraform_data` because the provider has no
// resource for them). In-tree only:
//
//   · every workflow that triggers on `pull_request_target` is named, by exact path, in the
//     `workflows` of a declared policy whose `events` include `pull_request_target`;
//   · every event a covered workflow triggers on is in the `events` of EVERY policy that includes
//     it — an event rule allows only the events it lists, for the workflows it targets, so adding a
//     `workflow_dispatch:` to cla.yml would make that trigger the one that never starts;
//   · every path a policy names exists (a stale entry is how a rename hides), and names are unique.
//
// THE BOUND, stated. This compares the workflows with the DECLARATION, not with GitHub. There is no
// `--live` half: reading `/actions/policies` needs Administration read, which the GITHUB_TOKEN that
// workflow-health.yml's drift job runs under cannot be granted. A policy edited by hand is the
// apply's to re-assert (infra/github/README.md). And it reads `on:` the way the seventh question
// does — inline or a block with event keys at two spaces; a `pull_request_target:` key it finds
// anywhere else in the file but cannot place in `on:` THROWS, so an unread shape is never a pass.

/**
 * The top-level event names a workflow triggers on.
 *
 * @param {string} text the workflow file
 * @param {string} file its path, for messages
 * @returns {string[]}
 */
export function parseWorkflowEvents(text, file) {
	const lines = text.split("\n");
	const at = lines.findIndex((l) => /^(on|"on"|'on'):/.test(l));
	if (at < 0) throw new Error(`${file}: no top-level \`on:\` key. A workflow with no trigger is not a shape this check has seen; the parse is wrong.`);
	const inline = lines[at].replace(/^[^:]+:/, "").replace(/\s+#.*$/, "").trim();
	let events;
	if (inline !== "") {
		events = inline.replace(/^\[|\]$/g, "").split(",").map((s) => s.trim().replace(/^(['"])(.*)\1$/, "$2")).filter(Boolean);
	} else {
		events = [];
		for (let i = at + 1; i < lines.length; i++) {
			if (/^\S/.test(lines[i])) break;
			const m = /^ {2}([A-Za-z_]+):/.exec(lines[i]);
			if (m) events.push(m[1]);
		}
	}
	if (events.length === 0) throw new Error(`${file}: \`on:\` parsed to ZERO events. A workflow always has one; the parse is wrong.`);
	const mentions = /^[^#\n]*\bpull_request_target\s*:/m.test(text);
	if (mentions && !events.includes("pull_request_target")) {
		throw new Error(`${file}: a \`pull_request_target:\` key appears in the file but not as an event of \`on:\` as this check reads it. An unread trigger is not an allowed one; teach parseWorkflowEvents the shape.`);
	}
	return events;
}

/**
 * The `local.actions_event_policies` map in infra/github/main.tf.
 *
 * Reads only the map's own shape (see the comment above it in main.tf) and THROWS on anything else:
 * a declaration this parser cannot read must not render as "no workflow is covered" or, worse, as
 * "every workflow is".
 *
 * @param {string} mainText
 * @returns {{key: string, id: number | null, name: string, workflows: string[], events: string[]}[]}
 */
export function parseActionsEventPolicies(mainText) {
	const src = stripHclComments(mainText);
	const start = src.search(/\bactions_event_policies\s*=\s*\{/);
	if (start < 0) throw new Error(`${MAIN}: no \`actions_event_policies = {\` map in a \`locals\` block. The pull_request_target policies are declared there (#8572); without it no workflow can be shown to be allowed.`);
	let depth = 0;
	let end = -1;
	for (let i = src.indexOf("{", start); i < src.length; i++) {
		if (src[i] === "{") depth++;
		else if (src[i] === "}" && --depth === 0) {
			end = i;
			break;
		}
	}
	if (end < 0) throw new Error(`${MAIN}: \`actions_event_policies\` never closes.`);
	const body = src.slice(src.indexOf("{", start) + 1, end);
	const list = (s, field, key) => {
		const m = new RegExp(`\\b${field}\\s*=\\s*\\[([^\\]]*)\\]`).exec(s);
		if (!m) throw new Error(`${MAIN}: policy \`${key}\` has no \`${field} = [ … ]\` list this check can read.`);
		const items = [...m[1].matchAll(/"([^"]*)"/g)].map((x) => x[1]);
		if (items.length === 0) throw new Error(`${MAIN}: policy \`${key}\`'s \`${field}\` is empty. An empty list targets EVERY workflow (GitHub's rule), which is not what this map is for.`);
		return items;
	};
	const out = [];
	const re = /\b([A-Za-z_][A-Za-z0-9_-]*)\s*=\s*\{([^{}]*)\}/g;
	for (let m = re.exec(body); m; m = re.exec(body)) {
		const [, key, entry] = m;
		const name = /\bname\s*=\s*"([^"]+)"/.exec(entry);
		const id = /\bid\s*=\s*(\d+|null)\b/.exec(entry);
		if (!name) throw new Error(`${MAIN}: policy \`${key}\` has no \`name = "…"\`.`);
		if (!id) throw new Error(`${MAIN}: policy \`${key}\` has no \`id = <number> | null\`.`);
		out.push({ key, id: id[1] === "null" ? null : Number(id[1]), name: name[1], workflows: list(entry, "workflows", key), events: list(entry, "events", key) });
	}
	if (out.length === 0) throw new Error(`${MAIN}: \`actions_event_policies\` parsed to ZERO policies. cla.yml alone needs one; the parse is wrong.`);
	return out;
}

/**
 * Findings for `pull_request_target` workflows no declared policy allows, covered workflows that
 * trigger on an event their policy does not allow, and stale or duplicate policy entries. Pure, so the
 * self-test drives it with fixture texts.
 *
 * @param {object} args
 * @param {{path: string, text: string}[]} args.workflows every workflow file
 * @param {ReturnType<typeof parseActionsEventPolicies>} args.policies
 * @returns {{failures: string[], covered: string[]}}
 */
export function comparePullRequestTargetPolicies({ workflows, policies }) {
	const failures = [];
	const covered = [];
	const paths = new Set(workflows.map((w) => w.path));
	const names = new Set();
	for (const p of policies) {
		if (names.has(p.name)) failures.push(`${MAIN}: two policies in \`actions_event_policies\` are named \`${p.name}\`. The apply looks a policy up by name when it has no id, so a duplicate makes it refuse.`);
		names.add(p.name);
		for (const wf of p.workflows) {
			if (!paths.has(wf)) failures.push(`${MAIN}: policy \`${p.key}\` names \`${wf}\`, which is not a workflow in .github/workflows. A renamed workflow loses its policy here, and its runs stop starting; point the entry at the new path or delete it.`);
		}
	}
	for (const w of workflows) {
		const events = parseWorkflowEvents(w.text, w.path);
		const mine = policies.filter((p) => p.workflows.includes(w.path));
		if (events.includes("pull_request_target")) {
			if (!mine.some((p) => p.events.includes("pull_request_target"))) {
				failures.push(
					`${w.path} triggers on \`pull_request_target\`, and no policy in ${MAIN} (\`actions_event_policies\`) includes it with that event allowed. ` +
						`Since 2026-12-02 GitHub blocks that event on public repos without an allowing Actions event policy: every run would be a \`startup_failure\` with no job and no log (#8572). ` +
						`Add an entry (with the review its comment asks for — base checkout only, no PR code, narrowest token), or move the job to \`pull_request\`.`,
				);
				continue;
			}
			covered.push(w.path);
		}
		for (const p of mine) {
			const blocked = events.filter((e) => !p.events.includes(e));
			if (blocked.length) {
				failures.push(
					`${w.path} triggers on ${blocked.map((e) => `\`${e}\``).join(", ")}, which policy \`${p.key}\` (${MAIN}) does not allow. An event rule allows ONLY the events it lists for the workflows it targets, so ${blocked.length === 1 ? "that trigger" : "those triggers"} would never start. Add ${blocked.length === 1 ? "it" : "them"} to the policy's \`events\`, or serve ${blocked.length === 1 ? "it" : "them"} from a separate workflow.`,
				);
			}
		}
	}
	return { failures, covered };
}

function ok(label, cond, detail = "") {
	if (cond) {
		console.log(`ok   - ${label}`);
		return true;
	}
	console.log(`FAIL - ${label}${detail ? `: ${detail}` : ""}`);
	return false;
}

function selfTest() {
	let pass = true;
	const P = (l, c, d) => {
		pass = ok(l, c, d) && pass;
	};

	const vars = `
variable "required_status_checks" {
  description = "CI check contexts"
  type        = list(string)
  # A comment that names "branch-flow-guard" in quotes, which a naive parser would harvest.
  default = [
    "A",
    "B",
    "branch-flow-guard",
  ]
}
`;
	const main = `
locals {
  dev_required_status_checks = [for c in var.required_status_checks : c if c != "branch-flow-guard"]
}
resource "github_repository_ruleset" "dev" {
  name = "protect-dev"
  rules {
    required_status_checks {
      dynamic "required_check" {
        for_each = local.dev_required_status_checks
      }
    }
  }
}
resource "github_repository_ruleset" "main" {
  name = "protect-main"
  rules {
    required_status_checks {
      dynamic "required_check" {
        for_each = var.required_status_checks
      }
    }
  }
}
`;
	const mergify = (list) => `
queue_rules:
  - name: dev
    queue_conditions:
      - base = dev
      - "-draft"
    merge_conditions:
${list.map((c) => `      - "check-success=${c}"`).join("\n")}
merge_protections:
  - name: dev required CI
    success_conditions:
${list.map((c) => `      - "check-success=${c}"`).join("\n")}
`;

	// A comment that quotes a context name must not become part of the list. This is the parse the
	// real variables.tf demands: every entry there sits under several paragraphs of prose.
	P("a context quoted inside a comment is not harvested", JSON.stringify(parseRequiredStatusChecks(vars)) === JSON.stringify(["A", "B", "branch-flow-guard"]), JSON.stringify(parseRequiredStatusChecks(vars)));
	P("the dev filter is read from the local, not assumed", JSON.stringify(parseDevFilter(main)) === JSON.stringify(["branch-flow-guard"]));
	P("the dev ruleset's wiring is resolved", parseRulesetWiring(main).find((w) => w.name === "protect-dev")?.forEach === "local.dev_required_status_checks");
	P("...and so is a sibling's", parseRulesetWiring(main).find((w) => w.name === "protect-main")?.forEach === "var.required_status_checks");

	// ── protect-staging was retired on 2026-11-22 (and its filtered local with it). A ruleset still
	//    wired to some other local is no longer a special case: it is reported, not failed, and it
	//    does not disturb the dev comparison.
	{
		const mainOther = main + `
locals {
  other_required_status_checks = [for c in var.required_status_checks : c if c != "B"]
}
resource "github_repository_ruleset" "other" {
  name = "protect-other"
  rules {
    required_status_checks {
      dynamic "required_check" {
        for_each = local.other_required_status_checks
      }
    }
  }
}
`;
		const a = compare({ hclAll: parseRequiredStatusChecks(vars), devExcluded: parseDevFilter(mainOther), wiring: parseRulesetWiring(mainOther), mergifyBlocks: parseMergifyCheckBlocks(mergify(["A", "B"])), divergence: undefined });
		P("a non-dev ruleset wired to its own local is a note, not a failure", a.failures.length === 0 && a.notes.some((n) => /protect-other/.test(n) && /local\.other_required_status_checks/.test(n)), JSON.stringify(a));
		P("the live rulesets read are dev and main only — staging is retired", JSON.stringify(RULESET_BRANCHES.map(([b]) => b)) === JSON.stringify(["dev", "main"]));
	}
	P("both Mergify blocks are found separately", parseMergifyCheckBlocks(mergify(["A", "B"])).length === 2);
	P("...and queue_conditions, which names no check, is not one of them", parseMergifyCheckBlocks(mergify(["A", "B"])).every((b) => b.key !== "queue_conditions"));

	// ── The review-findings gate (#3498). Its placement is its correctness, and `compare` cannot
	//    see it: it names no check, so parseMergifyCheckBlocks drops the block entirely.
	const GATE = '      - "#review-threads-unresolved = 0"';
	const withGate = (where) => {
		const base = mergify(["A", "B"]).split("\n");
		const out = [];
		for (const line of base) {
			out.push(line);
			const k = /^\s*([a-z_]+conditions):\s*$/.exec(line);
			if (k && where.includes(k[1])) out.push(GATE);
		}
		// auto_merge_conditions does not exist in the fixture's shape; append one when asked for.
		if (where.includes("auto_merge_conditions")) out.push("merge_protections_settings:", "  auto_merge_conditions:", "    - base = dev", '    - "#review-threads-unresolved = 0"');
		return out.join("\n");
	};
	const gateFails = (where) => compareThreadGate(parseMergifyConditionBlocks(withGate(where)));

	P("the gate in BOTH eligibility blocks is accepted", gateFails(["queue_conditions", "auto_merge_conditions"]).length === 0, JSON.stringify(gateFails(["queue_conditions", "auto_merge_conditions"])));
	P("the gate in merge_conditions is a failure", gateFails(["merge_conditions", "queue_conditions", "auto_merge_conditions"]).some((f) => /merge_conditions/.test(f)));
	P("...and the message names the dead-condition half, not just 'wrong block'", gateFails(["merge_conditions", "queue_conditions", "auto_merge_conditions"]).some((f) => /TEMPORARY MERGE/.test(f) && /0 = 0/.test(f)));
	P("the gate in success_conditions is a failure too", gateFails(["success_conditions", "queue_conditions", "auto_merge_conditions"]).some((f) => /success_conditions/.test(f)));
	P("the gate in only queue_conditions is a failure", gateFails(["queue_conditions"]).some((f) => /auto_merge_conditions/.test(f)));
	P("the gate in only auto_merge_conditions is a failure", gateFails(["auto_merge_conditions"]).some((f) => /queue_conditions/.test(f)));
	// ⚠️ RECORDED ON PURPOSE, not an oversight: absence is NOT a failure. Asserting presence would
	//    make the one-line rollback red CI, turning an emergency revert into a two-file change.
	P("the gate being ABSENT everywhere is not a failure — the rollback stays one line", gateFails([]).length === 0);
	// And the parser must still be a parser: a condition that is not the gate is not the gate.
	// ⚠️ The silent footgun, found by mutating the real file: unquoting makes YAML see null, and a
	//    parser that harvests the text anyway reports the gate PRESENT over an absent gate.
	const unquoted = withGate(["queue_conditions", "auto_merge_conditions"]).replace('      - "#review-threads-unresolved = 0"', "      - #review-threads-unresolved = 0");
	P("an UNQUOTED gate is a failure — YAML reads it as a comment and the item is null", compareThreadGate(parseMergifyConditionBlocks(unquoted)).some((f) => /UNQUOTED/.test(f)));
	P("...and the parser does not count it as present", parseMergifyConditionBlocks(unquoted).filter((b) => b.key === "queue_conditions").every((b) => !b.items.some((i) => i.startsWith("#review-threads-unresolved"))));
	P("a different condition in merge_conditions is not mistaken for the gate", compareThreadGate(parseMergifyConditionBlocks(mergify(["A"]).replace("    merge_conditions:", '    merge_conditions:\n      - "#commits-behind > 0"'))).length === 0);

	// ── THREE MORE BLIND SPOTS, each found by mutating the REAL .mergify.yml and each silent. ──
	//
	// The placement rules above all matched the gate by its KEY, so the operator and the value went
	// unchecked in both directions.
	const both = ["queue_conditions", "auto_merge_conditions"];
	const withOp = (op) => compareThreadGate(parseMergifyConditionBlocks(withGate(both).replaceAll("#review-threads-unresolved = 0", `#review-threads-unresolved ${op}`)));
	P("`>= 0` is a failure — it can never be false, so the gate is installed and inert", withOp(">= 0").some((f) => /not the gate/.test(f)));
	P("`> 0` is a failure — inverted, nothing without findings could ever queue", withOp("> 0").some((f) => /not the gate/.test(f)));
	P("...and the exact gate still passes, so the check is not just 'any gate is wrong'", withOp("= 0").length === 0);

	// SINGLE quotes are valid YAML and were invisible: not caught as the `#` comment footgun, and
	// the leading quote defeated the key match — so a gate single-quoted in one block read as
	// absent from BOTH, and the missing-eviction half (#3444) shipped green.
	const singleQuoted = withGate(both).replace('      - "#review-threads-unresolved = 0"', "      - '#review-threads-unresolved = 0'");
	P("a SINGLE-quoted gate is seen (valid YAML, and it was invisible)", compareThreadGate(parseMergifyConditionBlocks(singleQuoted)).length === 0);
	const singleQuotedOneSided = singleQuoted.replace("      - '#review-threads-unresolved = 0'", "");
	P("...so a single-quoted gate in only ONE block is still caught as one-sided", compareThreadGate(parseMergifyConditionBlocks(singleQuotedOneSided)).some((f) => /but not/.test(f)));

	// A gate nested under `- or:` is bypassable by anything else in the or — and flattening on
	// indent alone attributed it to the enclosing block, so a fully bypassable gate read as
	// correctly placed.
	const nested = withGate(both).replace('      - "#review-threads-unresolved = 0"', '      - or:\n        - "#review-threads-unresolved = 0"\n        - "label=override"');
	P("a gate nested under `- or:` does not count as a top-level condition", compareThreadGate(parseMergifyConditionBlocks(nested)).some((f) => /but not/.test(f)));

	const wiring = parseRulesetWiring(main);
	const hclAll = parseRequiredStatusChecks(vars);
	const devExcluded = parseDevFilter(main);
	const run = (m, divergence) => compare({ hclAll, devExcluded, wiring, mergifyBlocks: parseMergifyCheckBlocks(m), divergence });

	// The agreeing case. `branch-flow-guard` is in the HCL and in NEITHER Mergify list, and that must
	// raise nothing at all — it is filtered out of dev by the local, so it was never dev's to require.
	let r = run(mergify(["A", "B"]));
	P("lists that agree raise nothing", r.failures.length === 0, JSON.stringify(r.failures));
	P("...and a context the dev filter removes is not treated as missing", !r.failures.some((f) => /branch-flow-guard/.test(f)), JSON.stringify(r.failures));

	// The hazardous direction.
	r = run(mergify(["A"]));
	P("a check the ruleset requires and Mergify does not is a failure", r.failures.some((f) => /`B` is required by the `protect-dev` ruleset/.test(f)), JSON.stringify(r.failures));
	P("...and the message names the consequence, not just the difference", r.failures.some((f) => /stuck queue entry/.test(f)), JSON.stringify(r.failures));
	P("...and it says to add it to BOTH blocks", r.failures.some((f) => /BOTH/.test(f)), JSON.stringify(r.failures));
	// It must not be declarable. A hazard with an escape hatch is a hazard with a habit.
	r = run(mergify(["A"]), { mergify_leads: { records: [{ context: "B", reason: "nope" }] } });
	P("...and it cannot be declared away", r.failures.some((f) => /`B` is required by the `protect-dev` ruleset/.test(f)), JSON.stringify(r.failures));

	// The deliberate direction.
	r = run(mergify(["A", "B", "C"]));
	P("an undeclared Mergify lead is a failure", r.failures.some((f) => /`C` is a `check-success=` condition/.test(f)), JSON.stringify(r.failures));
	r = run(mergify(["A", "B", "C"]), { mergify_leads: { records: [{ context: "C", reason: "awaiting the apply", issue: "#2606" }] } });
	P("a declared Mergify lead is not a failure", r.failures.length === 0, JSON.stringify(r.failures));
	P("...but it is still reported, with its reason", r.notes.some((n) => /`C`/.test(n) && /awaiting the apply/.test(n)), JSON.stringify(r.notes));

	// Shrink-only.
	r = run(mergify(["A", "B"]), { mergify_leads: { records: [{ context: "C", reason: "gone" }] } });
	P("a record for a divergence that no longer exists is a failure", r.failures.some((f) => /no longer corresponds to a divergence/.test(f)), JSON.stringify(r.failures));
	r = run(mergify(["A", "B", "C"]), { mergify_leads: { records: [{ context: "C" }, { context: "C" }] } });
	P("a duplicate record is a failure", r.failures.some((f) => /duplicate record/.test(f)), JSON.stringify(r.failures));

	// The two Mergify lists against each other — the fourth place these can disagree.
	const skewed = mergify(["A", "B"]).replace('      - "check-success=B"\nmerge_protections', "merge_protections");
	r = run(skewed);
	P("the two Mergify blocks disagreeing is a failure", r.failures.some((f) => /do not require the same checks/.test(f)), JSON.stringify(r.failures));

	// Blindness. Every one of these used to be, or would naturally be, a silent pass.
	P("an absent variable is an error, not an empty list", (() => { try { parseRequiredStatusChecks("variable \"other\" {}"); return false; } catch { return true; } })());
	P("an empty default is an error, not agreement about nothing", (() => { try { parseRequiredStatusChecks('variable "required_status_checks" {\n default = [\n]\n}'); return false; } catch { return true; } })());
	P("an unmodelled dev filter is an error, not an unfiltered list", (() => { try { parseDevFilter('dev_required_status_checks = [for c in var.required_status_checks : c if length(c) > 3]'); return false; } catch { return true; } })());
	P("an absent dev filter is an error", (() => { try { parseDevFilter("locals {}"); return false; } catch { return true; } })());
	P("no rulesets at all is an error", (() => { try { parseRulesetWiring("locals {}"); return false; } catch { return true; } })());
	r = run("queue_rules:\n  - name: dev\n");
	P("a Mergify file naming no checks is a failure, not a pass", r.failures.some((f) => /this parser is blind/.test(f)), JSON.stringify(r.failures));
	const rewired = main.replace("for_each = local.dev_required_status_checks", "for_each = var.required_status_checks");
	r = compare({ hclAll, devExcluded, wiring: parseRulesetWiring(rewired), mergifyBlocks: parseMergifyCheckBlocks(mergify(["A", "B"])), divergence: undefined });
	P("the dev ruleset wired to a different expression is a failure", r.failures.some((f) => /iterates `var.required_status_checks`/.test(f)), JSON.stringify(r.failures));

	// A duplicate in the source list.
	P("a context listed twice in the HCL is a failure", compare({ hclAll: ["A", "A"], devExcluded: [], wiring, mergifyBlocks: parseMergifyCheckBlocks(mergify(["A"])), divergence: undefined }).failures.some((f) => /listed twice/.test(f)));

	// The live half: "could not look" must never render as "looked and found nothing".
	const boom = readLiveRulesets("x/y", () => { throw new Error("HTTP 403: Resource not accessible by integration"); });
	P("an unreadable rulesets API returns an error, not an empty result", boom.rulesets === null && /403/.test(boom.error), JSON.stringify(boom));
	const live = compareLive({ rulesets: [{ name: "protect-dev", checks: ["A"] }], hclAll, devExcluded });
	P("live drift names what the ruleset is missing", live[0].missing.includes("B") && !live[0].missing.includes("branch-flow-guard"), JSON.stringify(live));
	const liveExtra = compareLive({ rulesets: [{ name: "protect-dev", checks: ["A", "B", "Z"] }], hclAll, devExcluded });
	P("...and what it requires that the HCL does not", liveExtra[0].extra.includes("Z"), JSON.stringify(liveExtra));

	// ── the fourth question: a required context nothing can satisfy ──────────────────────────────
	const jobsFixture = [
		{ name: "TypeScript (lint · types · test · docs)", conclusion: "success", status: "completed" },
		{ name: "TypeScript (lint · types · test · docs)", conclusion: "failure", status: "completed" },
		{ name: "Release gate (canvas)", conclusion: "failure", status: "completed" },
		{ name: "Release gate (audit-interaction)", conclusion: null, status: "queued" },
	];
	const obs = collectObservedConclusions(jobsFixture);
	P("a context seen green at least once is satisfiable", neverSatisfied({ contexts: ["TypeScript (lint · types · test · docs)"], observed: obs }).neverGreen.length === 0);
	P("a context observed only as failure is neverGreen, not unseen", (() => { const r = neverSatisfied({ contexts: ["Release gate (canvas)"], observed: obs }); return r.unseen.length === 0 && r.neverGreen[0]?.context === "Release gate (canvas)"; })(), JSON.stringify(neverSatisfied({ contexts: ["Release gate (canvas)"], observed: obs })));
	// A QUEUED job must not read as satisfiable. This is the #4510 shape exactly: the leg existed,
	// one run carried it, and it had never concluded — "present" was mistaken for "can pass".
	P("a context only ever queued is NOT satisfied", neverSatisfied({ contexts: ["Release gate (audit-interaction)"], observed: obs }).neverGreen.some((n) => n.context === "Release gate (audit-interaction)"));
	P("a context no job has ever produced is unseen, not neverGreen", (() => { const r = neverSatisfied({ contexts: ["Release gate (nobody-emits-this)"], observed: obs }); return r.unseen.length === 1 && r.neverGreen.length === 0; })());
	// MUTATION CONTROL: drop the green fixture and the same context must flip to a finding. Without
	// this the two assertions above would both pass against a predicate that never fires.
	P("...and removing the only success flips it to a finding", neverSatisfied({ contexts: ["TypeScript (lint · types · test · docs)"], observed: collectObservedConclusions(jobsFixture.filter((j) => j.conclusion !== "success")) }).neverGreen.length === 1);
	P("a job with no name is ignored rather than recorded as an empty context", collectObservedConclusions([{ name: "", conclusion: "success" }, { conclusion: "success" }]).size === 0);
	// "Could not look" must never render as "looked and found nothing" — same rule as the rulesets reader.
	// The deepening pass: it must CLEAR a context that passed outside the shallow window, and must
	// leave one standing when the deeper look is unreadable (failing to clear is the safe direction).
	const deepJobs = [{ name: "Release gate (audit)", conclusion: "failure", workflow: 7 }];
	const deepRun = (a) => (a[1].includes("/runs?per_page") ? JSON.stringify({ workflow_runs: [{ id: 99 }] }) : JSON.stringify({ jobs: [{ name: "Release gate (audit)", conclusion: "success" }] }));
	P("deepening clears a context that passed outside the shallow window", deepenNeverGreen({ repo: "x/y", neverGreen: [{ context: "Release gate (audit)", seen: ["failure"] }], jobs: deepJobs, depth: 30, run: deepRun }).includes("Release gate (audit)"));
	P("deepening that cannot read leaves the flag standing", deepenNeverGreen({ repo: "x/y", neverGreen: [{ context: "Release gate (audit)", seen: ["failure"] }], jobs: deepJobs, depth: 30, run: () => { throw new Error("HTTP 500"); } }).length === 0);
	P("deepening never invents a clear for a context nothing emits", deepenNeverGreen({ repo: "x/y", neverGreen: [{ context: "Nobody emits this", seen: ["failure"] }], jobs: deepJobs, depth: 30, run: deepRun }).length === 0);
	// A skipped matrix leg is reported under its TEMPLATE; the context must still deepen through it.
	const tmplJobs = [{ name: "Release gate (${{ matrix.project }})", conclusion: "skipped", workflow: 7 }];
	P("an UNSEEN context deepens through a workflow that emitted its TEMPLATE", deepenNeverGreen({ repo: "x/y", neverGreen: [{ context: "Release gate (audit)", seen: [] }], jobs: tmplJobs, depth: 30, run: deepRun }).includes("Release gate (audit)"));
	P("the template matcher binds the literal parts", workflowsEmitting("Release gate (audit)", tmplJobs).length === 1 && workflowsEmitting("Release gates (audit)", tmplJobs).length === 0 && workflowsEmitting("Release gate ()", tmplJobs).length === 0);
	const failSeen = new Map();
	const failRun = (a) => (a[1].includes("/runs?per_page") ? JSON.stringify({ workflow_runs: [{ id: 5 }] }) : JSON.stringify({ jobs: [{ name: "Release gate (canvas)", conclusion: "failure" }] }));
	const notCleared = deepenNeverGreen({ repo: "x/y", neverGreen: [{ context: "Release gate (canvas)", seen: [] }], jobs: tmplJobs, depth: 30, run: failRun, seenOut: failSeen });
	P("an unseen context the deeper look finds only FAILING is not cleared, and its failure is recorded", notCleared.length === 0 && failSeen.get("Release gate (canvas)")?.has("failure") === true, JSON.stringify([...failSeen]));
	P("an exact-name job still counts", workflowsEmitting("Release gate (audit)", deepJobs).length === 1);
	// #8469: a full page of SKIPPED runs must not end the walk, and must not cost a jobs fetch. The
	// shape is 2026-12-02 03:07 UTC: 100 skipped dev-PR runs, then the promotion with all legs green.
	const pagedCalls = [];
	const pagedRun = (a) => {
		pagedCalls.push(a[1]);
		if (a[1].includes("/runs?per_page")) {
			const page = Number(/[?&]page=(\d+)/.exec(a[1])?.[1] ?? 1);
			if (page === 1) return JSON.stringify({ workflow_runs: Array.from({ length: 100 }, (_, i) => ({ id: 1000 + i, conclusion: "skipped" })) });
			if (page === 2) return JSON.stringify({ workflow_runs: [{ id: 42, conclusion: "success" }] });
			return JSON.stringify({ workflow_runs: [] });
		}
		return JSON.stringify({ jobs: /runs\/42\/jobs/.test(a[1]) ? [{ name: "Release gate (audit)", conclusion: "success" }] : [{ name: "Release gate (${{ matrix.project }})", conclusion: "skipped" }] });
	};
	P("deepening pages PAST a full page of skipped runs to the promotion behind it (#8469)", deepenNeverGreen({ repo: "x/y", neverGreen: [{ context: "Release gate (audit)", seen: [] }], jobs: tmplJobs, depth: 30, run: pagedRun }).includes("Release gate (audit)"), JSON.stringify(pagedCalls.slice(0, 3)));
	P("...and fetches no jobs page for a skipped run", pagedCalls.filter((c) => /\/jobs/.test(c)).length === 1, JSON.stringify(pagedCalls.filter((c) => /\/jobs/.test(c))));
	// MUTATION CONTROL: one page only, and the same history must leave the flag standing.
	P("...while a one-page walk over the same history leaves it standing", deepenNeverGreen({ repo: "x/y", neverGreen: [{ context: "Release gate (audit)", seen: [] }], jobs: tmplJobs, depth: 30, maxPages: 1, run: pagedRun }).length === 0);
	const jobsBoom = readObservedJobs("x/y", { run: () => { throw new Error("HTTP 403: Resource not accessible by integration"); } });
	P("an unreadable runs API returns an error, not an empty job list", jobsBoom.jobs === null && /403/.test(jobsBoom.error), JSON.stringify(jobsBoom));
	const jobsEmpty = readObservedJobs("x/y", { run: () => JSON.stringify({ workflows: [] }) });
	P("zero active workflows is an error, not 'every context is satisfiable'", jobsEmpty.jobs === null && /no active workflows/.test(jobsEmpty.error), JSON.stringify(jobsEmpty));
	// A workflow list that yields no RUNS is also no measurement — the second fail-closed arm.
	const jobsNoRuns = readObservedJobs("x/y", { run: (a) => (a[1].includes("/workflows?") ? JSON.stringify({ workflows: [{ id: 1, state: "active" }] }) : JSON.stringify({ workflow_runs: [] })) });
	P("workflows with no runs is an error, not a clean bill", jobsNoRuns.jobs === null && /no runs at all/.test(jobsNoRuns.error), JSON.stringify(jobsNoRuns));

	// ── the fifth list: the leg names, typed in infra/github and derived in the workflow (#4438) ──
	//
	// The fixture is shaped like the real workflow in the two ways that matter and are NOT obvious:
	// the leg table lives inside a `node - <<'EOF'` heredoc in the picker job, and the gate job
	// carries a STEP whose name also interpolates `matrix.project`. Both are decoys — a parser that
	// reads the heredoc as YAML, or that matches `name:` at any indent, produces a different answer
	// here than the intended path does, so no assertion below can pass for the wrong reason.
	const GATE_NAME = "Release gate (${{ matrix.project }})";
	const gateWf = (projects, { name = GATE_NAME, include = "${{ fromJSON(needs.legs.outputs.include) }}", table = true } = {}) =>
		[
			"name: Release gate",
			"on:",
			"  pull_request:",
			"jobs:",
			"  legs:",
			"    name: Which legs run",
			"    outputs:",
			"      include: ${{ steps.pick.outputs.include }}",
			"    steps:",
			"      - id: pick",
			"        run: |",
			"          node - <<'EOF'",
			...(table
				? ["          const legs = [", ...projects.map((p) => `            { project: "${p}", args: "--project=${p}", workers: 1 },`), "          ];"]
				: ["          const rules = [];"]),
			"          EOF",
			"  gate:",
			...(name === null ? [] : [`    name: ${name}`]),
			"    needs: [legs]",
			"    strategy:",
			"      fail-fast: false",
			"      matrix:",
			`        include: ${include}`,
			"    steps:",
			"      - name: Upload the report",
			"        with:",
			"          name: release-gate-${{ matrix.project }}",
		].join("\n");

	const wf = gateWf(["hero", "audit-interaction"]);
	const legTable = parseGateLegTable(wf);
	const gateName = parseGateNameTemplate(wf);
	P("the leg table is read out of the heredoc, in order", JSON.stringify(legTable.legs) === JSON.stringify(["hero", "audit-interaction"]), JSON.stringify(legTable));
	P("...and attributed to the job that holds it", legTable.job === "legs", legTable.job);
	// The decoy. A step's `name:` interpolates matrix.project too; only the four-space match skips it.
	P("the JOB's name template is read, not the step's", gateName.template === GATE_NAME && gateName.job === "gate", JSON.stringify(gateName));
	P("...and the matrix's source expression comes with it", gateName.matrixInclude === "${{ fromJSON(needs.legs.outputs.include) }}", String(gateName.matrixInclude));
	P("a leg renders through the template rather than a hardcoded string", renderGateContext(GATE_NAME, "audit-interaction") === "Release gate (audit-interaction)");
	P("...and a renamed job renames every context with it", renderGateContext("Gate · ${{ matrix.project }}", "qa") === "Gate · qa");

	const GOOD = ["A", "Release gate (hero)", "Release gate (audit-interaction)"];
	const gl = (hclAll, extra = {}) =>
		compareGateLegs({ legs: legTable.legs, template: gateName.template, matrixInclude: gateName.matrixInclude, legTableJob: legTable.job, hclAll, ...extra });

	P("a typed list that matches the derived legs raises nothing", gl(GOOD).failures.length === 0, JSON.stringify(gl(GOOD).failures));
	P("...and a non-gate context is not dragged into the comparison", !JSON.stringify(gl(GOOD).failures).includes('"A"'));

	// ── DIRECTION 1 (the one that fired): a leg TYPED that the workflow does not derive. #4435
	//    verbatim — `interaction` for a leg called `audit-interaction`.
	const typo = gl([...GOOD, "Release gate (interaction)"]);
	P("a typed gate context no leg produces is a failure", typo.failures.some((f) => /`Release gate \(interaction\)`/.test(f)), JSON.stringify(typo.failures));
	P("...and it names the missing LEG, and the legs that do exist", typo.failures.some((f) => /no leg named `interaction`/.test(f) && /`audit-interaction`/.test(f)), JSON.stringify(typo.failures));
	P("...and it names the consequence — an absence, not a red", typo.failures.some((f) => /ABSENCE/.test(f) && /--admin/.test(f)), JSON.stringify(typo.failures));
	// UNDECLARABLE. A wedge with an escape hatch is a wedge with a habit.
	const typoDeclared = gl([...GOOD, "Release gate (interaction)"], { divergence: { gate_legs_unrequired: { records: [{ leg: "interaction", reason: "nope" }] } } });
	P("...and it cannot be declared away", typoDeclared.failures.some((f) => /no leg named `interaction`/.test(f)), JSON.stringify(typoDeclared.failures));
	// main.tf retypes every leg in its filters, so the same typo lands there too.
	const inFilter = gl(GOOD, { filters: [{ where: `${MAIN} (dev)`, contexts: ["Release gate (interaction)"] }] });
	P("a bogus gate context in main.tf's filter is a failure too", inFilter.failures.some((f) => /main\.tf \(dev\)/.test(f) && /interaction/.test(f)), JSON.stringify(inFilter.failures));
	P("...and a filter naming only REAL legs is not", gl(GOOD, { filters: [{ where: `${MAIN} (dev)`, contexts: ["Release gate (hero)", "branch-flow-guard"] }] }).failures.length === 0);

	// ── DIRECTION 2 (the dangerous one to omit): a leg DERIVED that nobody typed. Tested because a
	//    one-directional check passes silently on exactly the regression it exists for.
	const orphan = gl(["A", "Release gate (hero)"]);
	P("a leg the workflow runs and nothing requires is a failure", orphan.failures.some((f) => /leg `audit-interaction` renders/.test(f)), JSON.stringify(orphan.failures));
	P("...and it says the leg gates nothing rather than just 'missing'", orphan.failures.some((f) => /gates nothing/.test(f)), JSON.stringify(orphan.failures));
	const orphanDeclared = gl(["A", "Release gate (hero)"], { divergence: { gate_legs_unrequired: { records: [{ leg: "audit-interaction", reason: "awaiting a first observed green", issue: "#4510" }] } } });
	P("a declared unrequired leg is not a failure", orphanDeclared.failures.length === 0, JSON.stringify(orphanDeclared.failures));
	P("...but it is still reported, with its reason", orphanDeclared.notes.some((n) => /audit-interaction/.test(n) && /awaiting a first observed green/.test(n)), JSON.stringify(orphanDeclared.notes));
	// Shrink-only, both ways — a ledger that only fails on an undeclared hit lets an entry outlive
	// its subject and suppress a real finding forever.
	const stale = gl(GOOD, { divergence: { gate_legs_unrequired: { records: [{ leg: "audit-interaction", reason: "gone", issue: "#4510" }] } } });
	P("a record for a leg that IS required now is a failure", stale.failures.some((f) => /no longer corresponds to a divergence/.test(f)), JSON.stringify(stale.failures));
	const dupRec = gl(["A", "Release gate (hero)"], { divergence: { gate_legs_unrequired: { records: [{ leg: "audit-interaction" }, { leg: "audit-interaction" }] } } });
	P("a duplicate record is a failure", dupRec.failures.some((f) => /duplicate `gate_legs_unrequired` record/.test(f)), JSON.stringify(dupRec.failures));

	// ── the rename that a hardcoded `Release gate (%s)` would have been silently wrong about ──
	const renamed = gateWf(["hero", "audit-interaction"], { name: "Gate (${{ matrix.project }})" });
	const rn = parseGateNameTemplate(renamed);
	const renamedCmp = compareGateLegs({ legs: legTable.legs, template: rn.template, matrixInclude: rn.matrixInclude, legTableJob: legTable.job, hclAll: GOOD });
	P("renaming the gate job makes every typed context unreportable, and that is caught", renamedCmp.failures.some((f) => /leg `hero` renders `Gate \(hero\)`/.test(f)), JSON.stringify(renamedCmp.failures));
	P("...and the old `Release gate (…)` strings are no longer read as gate contexts", !renamedCmp.failures.some((f) => /shape of a release-gate context/.test(f)), JSON.stringify(renamedCmp.failures));

	// ── the wiring: the matrix must be fed by the table this parsed ──
	const rewiredWf = gateWf(["hero"], { include: "${{ fromJSON(vars.SOMETHING_ELSE) }}" });
	const rw = parseGateNameTemplate(rewiredWf);
	const rwCmp = compareGateLegs({ legs: ["hero"], template: rw.template, matrixInclude: rw.matrixInclude, legTableJob: "legs", hclAll: ["Release gate (hero)"] });
	P("a matrix fed from somewhere other than the leg table is a failure", rwCmp.failures.some((f) => /the gate job's matrix reads/.test(f)), JSON.stringify(rwCmp.failures));
	P("...and it stops there rather than comparing against a set it does not trust", rwCmp.failures.length === 1, JSON.stringify(rwCmp.failures));

	// ── blindness. Every one of these is a shape where "found nothing" would otherwise pass. ──
	const throws = (fn) => { try { fn(); return false; } catch { return true; } };
	P("a workflow with no leg table is an error, not zero legs", throws(() => parseGateLegTable(gateWf(["hero"], { table: false }))));
	P("a leg table with no project rows is an error", throws(() => parseGateLegTable(gateWf([]))));
	P("a leg listed twice in the table is an error", throws(() => parseGateLegTable(gateWf(["hero", "hero"]))));
	P("a workflow with no `jobs:` is an error", throws(() => parseWorkflowJobs("name: x\non:\n  push:\n")));
	// The decoy again, from the other side: with the JOB name gone, the STEP name must not stand in
	// for it. GitHub would report the job KEY here, so every typed context is already unreportable.
	P("a gate job with no name is an error, and the step's name does not stand in", throws(() => parseGateNameTemplate(gateWf(["hero"], { name: null }))));
	P("two matrix-named jobs is an error, not a coin flip", throws(() => parseGateNameTemplate(`${gateWf(["hero"])}\n  gate2:\n    name: ${GATE_NAME}\n    steps: []\n`)));
	P("a name that is the leg and nothing else is an error — every context would match its shape", throws(() => gateContextParts("${{ matrix.project }}")));
	P("...and so is one this script cannot render", throws(() => gateContextParts("Release gate (${{ matrix.project }}) on ${{ github.ref }}")));
	P("...and one interpolating something other than the leg", throws(() => gateContextParts("Release gate (${{ matrix.leg }})")));

	// ── THE REAL FILES. Every fixture above is one this file wrote; these are the two it guards.
	//    A parser that has silently stopped understanding the real workflow passes every synthetic
	//    case and finds nothing where it matters.
	if (fs.existsSync(GATE_WORKFLOW) && fs.existsSync(VARIABLES)) {
		const realWf = fs.readFileSync(GATE_WORKFLOW, "utf8");
		const realLegs = parseGateLegTable(realWf);
		const realName = parseGateNameTemplate(realWf);
		P("the REAL release-gate.yml yields a plural leg table", realLegs.legs.length >= 2, JSON.stringify(realLegs));
		P("...and the real gate job's name is the one GitHub reports", realName.template.includes("${{ matrix.project }}") && realName.template !== "${{ matrix.project }}", realName.template);
		const realHcl = parseRequiredStatusChecks(fs.readFileSync(VARIABLES, "utf8"));
		// MUTATION, against the real pair: rename one real leg in the workflow and the typed context
		// for it must go red. This is the assertion that cannot pass for the wrong reason — the leg
		// name comes from the file, not from this test.
		const victim = realLegs.legs[realLegs.legs.length - 1];
		const mutated = parseGateLegTable(realWf.replace(`project: "${victim}"`, `project: "${victim}-renamed"`));
		const mutCmp = compareGateLegs({ legs: mutated.legs, template: realName.template, matrixInclude: realName.matrixInclude, legTableJob: mutated.job, hclAll: realHcl });
		P("renaming a REAL leg reds both directions at once", mutCmp.failures.some((f) => f.includes(renderGateContext(realName.template, victim))) && mutCmp.failures.some((f) => f.includes(`${victim}-renamed`)), JSON.stringify(mutCmp.failures));
	} else {
		// Said out loud rather than skipped quietly: run from anywhere but the repo root, the four
		// assertions above do not run, and a silent skip reads exactly like four passes.
		console.log(`skip - the real-file assertions need ${GATE_WORKFLOW} and ${VARIABLES}; run the self-test from the repo root`);
	}

	// ── the sixth question: review requirements and the claims made about them (#4942) ──────────
	//
	// CAPTURED, NOT COMPOSED. The branch-rules responses below are the live API's own bytes
	// (scripts/ci/fixtures/rules-branches.2026-09-23.json), so the reader is exercised against the
	// shape GitHub actually returns — including the `required_reviewers: []` field a composed fixture
	// would not have thought to include. Every mutation below starts from that capture.
	const RULES_FIXTURE = "scripts/ci/fixtures/rules-branches.2026-09-23.json";
	if (fs.existsSync(RULES_FIXTURE)) {
		const cap = JSON.parse(fs.readFileSync(RULES_FIXTURE, "utf8"));
		const clone = (x) => JSON.parse(JSON.stringify(x));
		const liveRun = (a) => {
			const b = /rules\/branches\/(\w+)$/.exec(a[1])?.[1];
			return JSON.stringify(cap[b]);
		};
		const lr = readLiveRulesets("alethialabs-io/alethialabs", liveRun);
		P("the captured branch rules read without error", lr.rulesets !== null, String(lr.error));
		const byName = new Map((lr.rulesets ?? []).map((r) => [r.name, r]));
		P("...and the status-check half is unchanged by the review half (19 contexts on main, as captured)", byName.get("protect-main")?.checks.length === 19, JSON.stringify(byName.get("protect-main")?.checks));
		for (const n of ["protect-dev", "protect-main"]) {
			const r = byName.get(n)?.review;
			// `false` must be READ as false — #4942's jq `//` nearly turned these into "n/a".
			P(`${n}: the captured \`require_code_owner_review: false\` reads as false, count 0, one pull_request rule`, r?.requireCodeOwnerReview === false && r?.requiredApprovingReviewCount === 0 && r?.pullRequestRules === 1 && r?.requiredReviewers === 0, JSON.stringify(r));
		}
		// MUTATION CONTROL: flip the captured flag and it must read true — otherwise the assertion
		// above would pass against a reader that always says false.
		const flipped = clone(cap.dev);
		flipped.find((x) => x.type === "pull_request").parameters.require_code_owner_review = true;
		P("flipping the captured flag to true reads as true", reviewFromBranchRules(flipped, "dev").requireCodeOwnerReview === true);
		// Two rulesets contributing pull_request rules: the strictest binds.
		const twoRules = clone(cap.dev);
		const extra = clone(twoRules.find((x) => x.type === "pull_request"));
		extra.parameters.required_approving_review_count = 2;
		extra.ruleset_id = 1;
		// FIRST, so a last-one-wins reader reads the captured 0 and fails this.
		twoRules.unshift(extra);
		P("two pull_request rules — the max count binds", reviewFromBranchRules(twoRules, "dev").requiredApprovingReviewCount === 2 && reviewFromBranchRules(twoRules, "dev").pullRequestRules === 2);
		// Fail closed: a missing boolean is an unknown shape, not `false`.
		const noFlag = clone(cap.dev);
		delete noFlag.find((x) => x.type === "pull_request").parameters.require_code_owner_review;
		P("a pull_request rule missing the boolean is an ERROR, not a false", throws(() => reviewFromBranchRules(noFlag, "dev")));
		// ...but ONLY for the review half, and only for that branch (PR #4966 review). Before, the throw
		// reached readLiveRulesets' outer catch: every ruleset went null, the status-check comparison
		// that predates the review half was lost, and the report blamed the token's permissions.
		const badDev = readLiveRulesets("x/y", (a) => (a[1].endsWith("/dev") ? JSON.stringify(noFlag) : liveRun(a)));
		const badByName = new Map((badDev.rulesets ?? []).map((r) => [r.name, r]));
		P("a review parse error does NOT null the rulesets — the status-check half survives", badDev.rulesets !== null && badDev.error === null && badByName.get("protect-main")?.checks.length === 19 && badByName.get("protect-dev")?.checks.length === cap.dev.filter((x) => x.type === "required_status_checks").flatMap((x) => x.parameters.required_status_checks).length, JSON.stringify(badDev.error));
		P("...the broken branch carries `review: null` and a PARSE error; the others still read", badByName.get("protect-dev")?.review === null && /unknown shape/.test(badByName.get("protect-dev")?.reviewError ?? "") && badByName.get("protect-main")?.review !== null, JSON.stringify(badByName.get("protect-dev")));
		const badCmp = compareLiveReview({ rulesets: badDev.rulesets ?? [], hcl: fs.existsSync(MAIN) ? parseHclReview(fs.readFileSync(MAIN, "utf8")) : [] });
		P("...and compareLiveReview reports it as UNREADABLE, not as drift and not as agreement", badCmp.find((r) => r.name === "protect-dev")?.unreadable !== null && badCmp.find((r) => r.name === "protect-dev")?.drift.length === 0, JSON.stringify(badCmp.find((r) => r.name === "protect-dev")));
		P("...and still compares the status checks for the same branch", compareLive({ rulesets: badDev.rulesets ?? [], hclAll: ["x"], devExcluded: [] }).length === 2);
		const blindClaims = evaluateReviewClaims({ claims: FIXTURE_REVIEW_CLAIMS.map((c) => ({ ...c, acknowledged: undefined })), readFile: () => "a ruleset on `dev` requiring CODEOWNERS review for `.github/workflows/**` and `infra/**`", reviewByBranch: new Map((badDev.rulesets ?? []).map((r) => [r.branch, r.review])) }).find((e) => e.claim.id === "e2e-dev-compensating-control");
		P("...a claim on the unreadable branch is UNVERIFIED (not refuted) and does not set drift", blindClaims?.verdict === "unverified" && reportLiveClaims([blindClaims]).drift === false, JSON.stringify(blindClaims));
		P("no pull_request rule at all reads as zero rules, not an error", reviewFromBranchRules(cap.dev.filter((x) => x.type !== "pull_request"), "dev").pullRequestRules === 0);

		// The HCL half, against the REAL main.tf when present.
		if (fs.existsSync(MAIN)) {
			const hcl = parseHclReview(fs.readFileSync(MAIN, "utf8"));
			P("the REAL main.tf yields a review block for both rulesets", ["protect-dev", "protect-main"].every((n) => hcl.find((h) => h.name === n)?.review.pullRequestRules === 1), JSON.stringify(hcl));
			const cmp = compareLiveReview({ rulesets: lr.rulesets, hcl });
			P("the captured live rules and the real HCL agree on review (as measured 2026-09-23)", cmp.every((r) => r.drift.length === 0), JSON.stringify(cmp));
			const noPr = lr.rulesets.map((rs) => (rs.branch === "dev" ? { ...rs, review: { ...rs.review, pullRequestRules: 0 } } : rs));
			P("a live `pull_request` rule that was DELETED is drift, though false/0/0 matches the HCL's values", compareLiveReview({ rulesets: noPr, hcl }).some((r) => r.branch === "dev" && r.drift.some((d) => /none is live/.test(d))));
			const hclOwner = parseHclReview(fs.readFileSync(MAIN, "utf8").replace("require_code_owner_review       = false", "require_code_owner_review       = true"));
			P("...and an HCL that declares code-owner review on main is reported as drift against the capture", compareLiveReview({ rulesets: lr.rulesets, hcl: hclOwner }).some((r) => r.name === "protect-main" && r.drift.some((d) => /require_code_owner_review/.test(d))));

			// THE CONTROL AS ITS OWN RULESET (PR #4966 review) — the natural shape of the #4942 fix.
			// `rules/branches/dev` returns the MERGE of every ruleset on dev, so the HCL side must be
			// merged too; reading only `protect-dev` got both directions wrong.
			const ownRuleset = `
resource "github_repository_ruleset" "dev_codeowners" {
  name        = "codeowners-dev"
  repository  = var.repository
  target      = "branch"
  enforcement = "active"
  conditions {
    ref_name {
      include = ["refs/heads/dev"]
      exclude = []
    }
  }
  rules {
    pull_request {
      required_approving_review_count = 1
      require_code_owner_review       = true
    }
  }
}
`;
			const hclPlus = parseHclReview(fs.readFileSync(MAIN, "utf8") + ownRuleset);
			const plusDev = hclReviewByBranch(hclPlus).get("dev");
			P("a separate ruleset targeting dev is MERGED into dev's declared review", plusDev?.requireCodeOwnerReview === true && plusDev?.requiredApprovingReviewCount === 1 && plusDev?.rulesets.length === 2, JSON.stringify(plusDev));
			P("...and main's declared review is untouched by it", hclReviewByBranch(hclPlus).get("main")?.requireCodeOwnerReview === false);
			// (1) PR time: the dev claim now HOLDS against the HCL, so its acknowledgement must fail.
			const prTime = compareReviewClaims(evaluateReviewClaims({ claims: FIXTURE_REVIEW_CLAIMS, readFile: (f) => HISTORICAL_CLAIM_TEXT.get(f) ?? null, reviewByBranch: hclReviewByBranch(hclPlus) }), "infra/github (the HCL)");
			P("...so at PR time the dev claim HOLDS and its stale acknowledgement fails", prTime.failures.some((f) => /e2e-dev-compensating-control/.test(f) && /now HOLDS/.test(f)), JSON.stringify(prTime.failures));
			// (2) After the apply: live dev carries the second ruleset's pull_request rule too.
			const appliedDev = clone(cap.dev);
			const ownRule = clone(appliedDev.find((x) => x.type === "pull_request"));
			ownRule.parameters.require_code_owner_review = true;
			ownRule.parameters.required_approving_review_count = 1;
			ownRule.ruleset_id = 2;
			appliedDev.push(ownRule);
			const applied = readLiveRulesets("x/y", (a) => (a[1].endsWith("/dev") ? JSON.stringify(appliedDev) : liveRun(a)));
			const appliedCmp = compareLiveReview({ rulesets: applied.rulesets ?? [], hcl: hclPlus });
			P("...and once applied, live dev and the merged HCL AGREE — no permanent review drift", appliedCmp.length === 2 && appliedCmp.every((r) => r.drift.length === 0), JSON.stringify(appliedCmp.map((r) => [r.name, r.drift])));
			// Only ACTIVE rulesets bind: the same ruleset in evaluate mode must not count.
			const evalMode = hclReviewByBranch(parseHclReview(fs.readFileSync(MAIN, "utf8") + ownRuleset.replace('enforcement = "active"', 'enforcement = "evaluate"'))).get("dev");
			P("...but a ruleset in `evaluate` mode is NOT merged in", evalMode?.requireCodeOwnerReview === false && evalMode?.rulesets.length === 1, JSON.stringify(evalMode));
			const allRefs = hclReviewByBranch(parseHclReview(fs.readFileSync(MAIN, "utf8") + ownRuleset.replace('["refs/heads/dev"]', '["~ALL"]')));
			P("...a `~ALL` ruleset targets every protected branch", ["dev", "main"].every((b) => allRefs.get(b)?.requireCodeOwnerReview === true));
			const excluded = hclReviewByBranch(parseHclReview(fs.readFileSync(MAIN, "utf8") + ownRuleset.replace('["refs/heads/dev"]', '["~ALL"]').replace("exclude = []", 'exclude = ["refs/heads/main"]')));
			P("...and an `exclude` removes a branch from it", excluded.get("main")?.requireCodeOwnerReview === false && excluded.get("dev")?.requireCodeOwnerReview === true);
			P("a ref_name list that is not literals is an error", throws(() => parseHclReview(fs.readFileSync(MAIN, "utf8") + ownRuleset.replace('["refs/heads/dev"]', "var.branches"))));
		}
		P("ref patterns: a `*` stays inside one segment, `**` crosses them", refPatternTargets("refs/heads/release/*", "release/1") && !refPatternTargets("refs/heads/release/*", "release/1/x") && refPatternTargets("refs/heads/release/**", "release/1/x") && !refPatternTargets("refs/heads/dev", "develop"));
		P("ref patterns: an unmodelled pattern throws rather than reading as 'not targeted'", throws(() => refPatternTargets("refs/tags/v*", "dev")));
		P("a non-literal count in the HCL is an error", throws(() => parseHclReview('resource "github_repository_ruleset" "x" {\n name = "p"\n rules {\n pull_request {\n required_approving_review_count = var.n\n }\n }\n}')));
		P("an absent count in a pull_request block is an error", throws(() => parseHclReview('resource "github_repository_ruleset" "x" {\n name = "p"\n rules {\n pull_request {\n dismiss_stale_reviews_on_push = true\n }\n }\n}')));

		// The claims, against the REAL documents and the captured live rules.
		const liveByBranch = new Map(lr.rulesets.map((r) => [r.branch, r.review]));
		const realRead = (f) => (fs.existsSync(f) ? fs.readFileSync(f, "utf8") : null);
		// The #4942 records against the HISTORICAL text: the mechanism, exercised on every verdict.
		const histRead = (f) => HISTORICAL_CLAIM_TEXT.get(f) ?? null;
		if (FIXTURE_REVIEW_CLAIMS.every((c) => fs.existsSync(c.file))) {
			// THE CORRECTION HOLDS: every #4942 sentence is gone from the real file (a record over the real
			// tree reads STALE), and the live REVIEW_CLAIMS list raises nothing against the real tree.
			const nowReal = evaluateReviewClaims({ claims: FIXTURE_REVIEW_CLAIMS, readFile: realRead, reviewByBranch: liveByBranch });
			P("#4942: none of the corrected sentences is back in the real files", nowReal.every((e) => e.verdict === "stale"), JSON.stringify(nowReal.map((e) => [e.claim.id, e.verdict, e.line])));
			P("the live REVIEW_CLAIMS raise no failure against the real tree", compareReviewClaims(evaluateReviewClaims({ claims: REVIEW_CLAIMS, readFile: realRead, reviewByBranch: liveByBranch }), "the live ruleset").failures.length === 0);
			// MUTATION CONTROL for the first assertion: put one sentence back and it must be FOUND.
			const reverted = (f) => (f === ".github/CODEOWNERS" ? `${histRead(f)}${realRead(f)}` : realRead(f));
			P("...and a sentence put back into the real file IS found (so 'stale' above is measured)", evaluateReviewClaims({ claims: FIXTURE_REVIEW_CLAIMS.slice(0, 1), readFile: reverted, reviewByBranch: liveByBranch })[0]?.verdict === "refuted");
			const ev = evaluateReviewClaims({ claims: FIXTURE_REVIEW_CLAIMS, readFile: histRead, reviewByBranch: liveByBranch });
			P("every #4942 record is FOUND in its historical text (wrapped across comment lines)", ev.every((e) => e.line !== null), JSON.stringify(ev.map((e) => [e.claim.id, e.verdict])));
			const ch = ev.find((e) => e.claim.id === "codeowners-header");
			P("CODEOWNERS' claim is located on its line 2", ch?.line === 2, String(ch?.line));
			P("...and against the captured rules every claim is REFUTED — the #4942 finding, reproduced", ev.every((e) => e.verdict === "refuted"), JSON.stringify(ev.map((e) => [e.claim.id, e.verdict])));
			const inTree = compareReviewClaims(ev, "the live ruleset");
			P("acknowledged false claims warn rather than fail", inTree.failures.length === 0 && inTree.notes.length === FIXTURE_REVIEW_CLAIMS.length, JSON.stringify(inTree));
			P("...and the warning names the branch and the missing field", inTree.notes.some((n) => /`main`: `require_code_owner_review: false`/.test(n)), JSON.stringify(inTree.notes));
			const unack = compareReviewClaims(evaluateReviewClaims({ claims: FIXTURE_REVIEW_CLAIMS.map((c) => ({ ...c, acknowledged: undefined })), readFile: histRead, reviewByBranch: liveByBranch }), "the live ruleset");
			P("an UNacknowledged false claim is a failure", unack.failures.length === FIXTURE_REVIEW_CLAIMS.length, JSON.stringify(unack.failures));
			// Flip the captured dev flag: the dev claim now holds, so its acknowledgement is stale.
			const fixedDev = new Map(liveByBranch);
			fixedDev.set("dev", reviewFromBranchRules(flipped, "dev"));
			const afterFix = compareReviewClaims(evaluateReviewClaims({ claims: FIXTURE_REVIEW_CLAIMS, readFile: histRead, reviewByBranch: fixedDev }), "the live ruleset");
			P("a claim that now HOLDS but is still acknowledged fails — the ledger only shrinks", afterFix.failures.some((f) => /e2e-dev-compensating-control/.test(f) && /now HOLDS/.test(f)), JSON.stringify(afterFix.failures));
			// A path-scoped reviewer rule is not evaluated, so it must not read as holding.
			const scoped = new Map(liveByBranch);
			scoped.set("dev", { ...liveByBranch.get("dev"), requiredReviewers: 1 });
			const sc = evaluateReviewClaims({ claims: FIXTURE_REVIEW_CLAIMS, readFile: histRead, reviewByBranch: scoped }).find((e) => e.claim.id === "e2e-dev-compensating-control");
			P("path-scoped reviewers make a claim UNVERIFIED, never 'holds'", sc?.verdict === "unverified", JSON.stringify(sc));
			// The record must not outlive its sentence: correct the CODEOWNERS text and the record fails.
			const corrected = (f) => (f === ".github/CODEOWNERS" ? histRead(f).replace("Required-review enforcement comes from", "Review is advisory; nothing enforces it on") : histRead(f));
			const st = compareReviewClaims(evaluateReviewClaims({ claims: FIXTURE_REVIEW_CLAIMS, readFile: corrected, reviewByBranch: liveByBranch }), "the live ruleset");
			P("a corrected sentence makes its record STALE, and that fails", st.failures.some((f) => /codeowners-header/.test(f) && /no longer in the file/.test(f)), JSON.stringify(st.failures));
			P("a record naming a missing file fails", compareReviewClaims(evaluateReviewClaims({ claims: FIXTURE_REVIEW_CLAIMS.slice(0, 1), readFile: () => null, reviewByBranch: liveByBranch }), "x").failures.some((f) => /does not exist/.test(f)));

			// THE --live EXIT (PR #4966 review). Exit 2 opens a tracker issue that says it closes on an
			// apply; an acknowledged claim the HCL refutes too can never be cleared by one, so counting
			// it held that issue open forever. As captured today: every claim refuted, every one
			// acknowledged — and the claim half must NOT set drift.
			const liveNow = reportLiveClaims(ev);
			P("--live: acknowledged refuted claims are REPORTED but do not set the drift exit", liveNow.drift === false && liveNow.lines.filter((l) => /does NOT have this control/.test(l)).length === FIXTURE_REVIEW_CLAIMS.length, JSON.stringify(liveNow));
			// The other direction, so the assertion above cannot pass against a reader that never drifts.
			const liveUnack = reportLiveClaims(evaluateReviewClaims({ claims: FIXTURE_REVIEW_CLAIMS.map((c) => ({ ...c, acknowledged: undefined })), readFile: histRead, reviewByBranch: liveByBranch }));
			P("--live: an UNacknowledged refuted claim DOES set the drift exit", liveUnack.drift === true, JSON.stringify(liveUnack));
			const liveStale = reportLiveClaims(evaluateReviewClaims({ claims: FIXTURE_REVIEW_CLAIMS, readFile: corrected, reviewByBranch: liveByBranch }));
			P("--live: a STALE record is reported as a tree problem, not live drift", liveStale.drift === false && liveStale.lines.some((l) => /codeowners-header/.test(l) && /tree problem/.test(l)), JSON.stringify(liveStale));
			const liveHolds = reportLiveClaims(evaluateReviewClaims({ claims: FIXTURE_REVIEW_CLAIMS, readFile: histRead, reviewByBranch: fixedDev }));
			P("--live: an acknowledged claim that now HOLDS says its acknowledgement is stale", liveHolds.lines.some((l) => /holds/.test(l) && /acknowledged: "#4942"/.test(l)), JSON.stringify(liveHolds.lines));
		} else {
			console.log("skip - the real-claim assertions need the claimed files; run the self-test from the repo root");
		}
	} else {
		console.log(`skip - the captured branch-rules assertions need ${RULES_FIXTURE}; run the self-test from the repo root`);
	}
	// ── the seventh question: trigger types on required-context workflows (#7654) ───────────────
	{
		const req = ["CI required", "Release gate (hero)"];
		const wf = (on, jobs = "jobs:\n  agg:\n    name: CI required\n    runs-on: x\n") => `name: X\n${on}\n${jobs}`;
		const GATE = ".github/workflows/release-gate.yml";
		const run = (text, path = ".github/workflows/x.yml") => compareTriggerTypes({ workflows: [{ path, text }], required: req, gateWorkflow: GATE });
		P("trigger: `pull_request:` with no types (GitHub's default three) is allowed", run(wf("on:\n  pull_request:\n  push:\n    branches: [main]")).failures.length === 0);
		P("trigger: the four safe types in a flow list are allowed", run(wf("on:\n  pull_request:\n    branches: [main]\n    types: [opened, synchronize, reopened, ready_for_review]")).failures.length === 0);
		// The regression itself — the exact line release-gate.yml carried until #7654.
		const regressed = run(wf("on:\n  pull_request:\n    branches: [main, staging, dev]\n    types: [opened, synchronize, reopened, ready_for_review, labeled]"));
		P("trigger: `labeled` on a required-context workflow FAILS (#7640's shape)", regressed.failures.length === 1 && /`labeled`/.test(regressed.failures[0]), JSON.stringify(regressed));
		P("trigger: a block-list `types:` carrying `unlabeled` FAILS (an allowlist, not a `labeled` deny-list)", run(wf("on:\n  pull_request_target:\n    types:\n      - opened\n      # a comment\n      - unlabeled")).failures.length === 1);
		P("trigger: `on: [push, pull_request]` reads as default types — allowed", run(wf("on: [push, pull_request]")).failures.length === 0);
		P("trigger: a workflow reporting NO required context may trigger on `labeled`", run(wf("on:\n  pull_request:\n    types: [labeled]", "jobs:\n  gate:\n    name: Gate by label\n    uses: ./.github/workflows/release-gate.yml\n")).failures.length === 0);
		P("trigger: the gate workflow is in scope by PATH even with no literal required name", run(wf("on:\n  pull_request:\n    types: [opened, labeled]", "jobs:\n  gate:\n    name: Release gate (${{ matrix.project }})\n"), GATE).failures.length === 1);
		P("trigger: a nameless job whose KEY is a required context is in scope", compareTriggerTypes({ workflows: [{ path: ".github/workflows/y.yml", text: wf("on:\n  pull_request:\n    types: [edited]", "jobs:\n  branch-flow-guard:\n    runs-on: x\n") }], required: ["branch-flow-guard"], gateWorkflow: GATE }).failures.length === 1);
		P("trigger: an unreadable `types:` (empty block list) is an ERROR, not a pass", throws(() => run(wf("on:\n  pull_request:\n    types:\n  push:"))));
		P("trigger: a workflow with no `on:` is an ERROR", throws(() => run("name: x\njobs:\n  agg:\n    name: CI required\n")));
		// THE REAL TREE: every workflow that reports a protect-main context must be found, or the
		// green above is a guard that stopped looking.
		if (fs.existsSync(VARIABLES) && fs.existsSync(GATE_WORKFLOW)) {
			const dir = ".github/workflows";
			const workflows = fs.readdirSync(dir).filter((f) => /\.ya?ml$/.test(f)).map((f) => ({ path: `${dir}/${f}`, text: fs.readFileSync(`${dir}/${f}`, "utf8") }));
			const hcl = parseRequiredStatusChecks(fs.readFileSync(VARIABLES, "utf8"));
			const real = compareTriggerTypes({ workflows, required: hcl, gateWorkflow: GATE_WORKFLOW });
			const found = new Set(real.scoped.flatMap((w) => w.contexts));
			const nonGate = hcl.filter((c) => !/^Release gate \(/.test(c));
			P("trigger (real tree): every non-gate required context is reported by a workflow in scope", nonGate.every((c) => found.has(c)), JSON.stringify({ nonGate, found: [...found] }));
			P("trigger (real tree): release-gate.yml is in scope", real.scoped.some((w) => w.path === GATE_WORKFLOW));
			P("trigger (real tree): no finding", real.failures.length === 0, JSON.stringify(real.failures));
			const label = workflows.find((w) => w.path === `${dir}/release-gate-label.yml`);
			P("trigger (real tree): release-gate-label.yml exists, triggers on `labeled`, and reports no required context", label !== undefined && /types:\s*\[labeled\]/.test(label.text) && !real.scoped.some((w) => w.path === label.path));
			// MUTATION CONTROL on the real file: put `labeled` back and the real tree must go red.
			const gate = workflows.find((w) => w.path === GATE_WORKFLOW);
			const mutated = gate.text.replace(/types: \[opened, synchronize, reopened, ready_for_review\]/, "types: [opened, synchronize, reopened, ready_for_review, labeled]");
			P("trigger (real tree): the mutation applied (the types line is where this test expects it)", mutated !== gate.text);
			P("trigger (real tree): release-gate.yml with `labeled` restored FAILS", compareTriggerTypes({ workflows: [{ path: GATE_WORKFLOW, text: mutated }], required: hcl, gateWorkflow: GATE_WORKFLOW }).failures.length === 1);
		} else {
			console.log("skip - the real-tree trigger assertions need the repo root");
		}
	}

	// ── the eighth question: require_extra_approval_for_unattributed_changes (#7654) ────────────
	{
		const tf = (extra) => `
resource "github_repository_ruleset" "dev" {
  name = "protect-dev"
  rules {
    pull_request {
      required_approving_review_count = 0
    }
    required_status_checks {
      dynamic "required_check" {
        for_each = local.dev_required_status_checks
      }
    }
  }
}
resource "github_repository_ruleset" "tags" {
  name = "protect-tags"
  rules {
    deletion = true
  }
}
${extra}`;
		const wiredDev = `resource "terraform_data" "d" {
  triggers_replace = [github_repository_ruleset.dev.ruleset_id]
  lifecycle {
    replace_triggered_by = [github_repository_ruleset.dev]
  }
  provisioner "local-exec" {
    command = "x"
  }
}`;
		P("reassert: a pull_request ruleset with its terraform_data is wired", compareUnattributedReassert(tf(wiredDev)).failures.length === 0);
		P("reassert: a ruleset with no pull_request block needs none", compareUnattributedReassert(tf(wiredDev)).wired.length === 1);
		P("reassert: a pull_request ruleset with NO terraform_data FAILS", compareUnattributedReassert(tf("")).failures.length === 1);
		P("reassert: a terraform_data keyed on an ATTRIBUTE (`.etag`) instead of the resource FAILS", compareUnattributedReassert(tf(wiredDev.replace("replace_triggered_by = [github_repository_ruleset.dev]", "replace_triggered_by = [github_repository_ruleset.dev.etag]"))).failures.length === 1);
		P("reassert: a commented-out terraform_data does not count", compareUnattributedReassert(tf(wiredDev.split("\n").map((l) => `# ${l}`).join("\n"))).failures.length === 1);
		if (fs.existsSync(MAIN)) {
			const real = compareUnattributedReassert(fs.readFileSync(MAIN, "utf8"));
			P("reassert (real main.tf): protect-dev and protect-main are both wired", real.failures.length === 0 && real.wired.length === 2, JSON.stringify(real));
		}

		// LIVE, against two VERBATIM captures: 2026-09-23 (before the decision — `true` on both) and
		// 2026-11-25 (after it — `false` on both). Neither is composed, so the reader meets GitHub's shape.
		const readCap = (f) => (fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, "utf8")) : null);
		const before = readCap("scripts/ci/fixtures/rules-branches.2026-09-23.json");
		const after = readCap("scripts/ci/fixtures/rules-branches.2026-11-25.json");
		if (before && after) {
			const live = (cap) => readLiveRulesets("alethialabs-io/alethialabs", (a) => JSON.stringify(cap[/rules\/branches\/(\w+)$/.exec(a[1])[1]])).rulesets;
			const rAfter = reportUnattributed(live(after));
			P("unattributed (2026-11-25 capture): false on both branches — no drift, not blind", !rAfter.drift && !rAfter.blind && rAfter.lines.length === 2, JSON.stringify(rAfter));
			const rBefore = reportUnattributed(live(before));
			P("unattributed (2026-09-23 capture): TRUE on both — DRIFT", rBefore.drift && rBefore.lines.filter((l) => /DRIFT/.test(l)).length === 2, JSON.stringify(rBefore));
			const flipped = JSON.parse(JSON.stringify(after));
			flipped.main.find((x) => x.type === "pull_request").parameters[UNATTRIBUTED] = true;
			const rFlip = reportUnattributed(live(flipped));
			P("unattributed: one branch flipped to true is drift on that branch alone", rFlip.drift && rFlip.lines.filter((l) => /DRIFT/.test(l)).length === 1 && rFlip.lines.some((l) => /protect-main/.test(l) && /DRIFT/.test(l)));
			const gone = JSON.parse(JSON.stringify(after));
			delete gone.dev.find((x) => x.type === "pull_request").parameters[UNATTRIBUTED];
			const rGone = reportUnattributed(live(gone));
			P("unattributed: a field GitHub stops returning is BLIND, never a pass", !rGone.drift && rGone.blind, JSON.stringify(rGone));
			const noPr = JSON.parse(JSON.stringify(after));
			noPr.dev = noPr.dev.filter((x) => x.type !== "pull_request");
			const rNoPr = reportUnattributed(live(noPr));
			P("unattributed: no pull_request rule is neither drift nor blind (the review section reports it)", !rNoPr.drift && !rNoPr.blind);
		} else {
			console.log("skip - the unattributed-flag captures need scripts/ci/fixtures; run the self-test from the repo root");
		}
	}

	{
		// THE NINTH QUESTION (#8572).
		const pol = (extra = "") => `locals {
  # actions_event_policies = { decoy = { id = 1, name = "x", workflows = ["a"], events = ["b"] } }
  actions_event_policies = {
    cla = {
      id        = 20788
      name      = "contribution-legal-pull-request-target"
      workflows = [".github/workflows/cla.yml"]
      events    = ["pull_request_target"]
    }
${extra}  }
  other = "x"
}`;
		const wf = (path, on) => ({ path, text: `name: x\n${on}\njobs:\n  a:\n    runs-on: ubuntu-latest\n` });
		const cla = wf(".github/workflows/cla.yml", "on:\n  pull_request_target:\n    types: [opened]");
		const plain = wf(".github/workflows/ci.yml", "on:\n  pull_request:\n  push:\n    branches: [dev]");
		const parsed = parseActionsEventPolicies(pol());
		P("prt: the map parses one policy, and a commented-out decoy is not read", parsed.length === 1 && parsed[0].id === 20788 && parsed[0].workflows[0] === ".github/workflows/cla.yml", JSON.stringify(parsed));
		P("prt: an `id = null` entry parses as a policy still to be created", parseActionsEventPolicies(pol(`    b = {\n      id = null\n      name = "b"\n      workflows = [".github/workflows/b.yml"]\n      events = ["pull_request_target"]\n    }\n`))[1]?.id === null);
		P("prt: a covered pull_request_target workflow passes", (() => { const r = comparePullRequestTargetPolicies({ workflows: [cla, plain], policies: parsed }); return r.failures.length === 0 && r.covered.length === 1; })());
		const stray = wf(".github/workflows/new.yml", "on:\n  pull_request_target:");
		P("prt: an UNCOVERED pull_request_target workflow FAILS", comparePullRequestTargetPolicies({ workflows: [cla, stray], policies: parsed }).failures.some((f) => f.startsWith(".github/workflows/new.yml")));
		P("prt: the inline `on: [push, pull_request_target]` form is read, and FAILS uncovered", comparePullRequestTargetPolicies({ workflows: [cla, wf(".github/workflows/new.yml", "on: [push, pull_request_target]")], policies: parsed }).failures.length >= 1);
		P("prt: a covered workflow that adds an event its policy does not allow FAILS", comparePullRequestTargetPolicies({ workflows: [wf(".github/workflows/cla.yml", "on:\n  pull_request_target:\n  workflow_dispatch:")], policies: parsed }).failures.some((f) => /workflow_dispatch/.test(f)));
		P("prt: a policy naming a workflow that does not exist (a rename) FAILS", comparePullRequestTargetPolicies({ workflows: [plain], policies: parsed }).failures.some((f) => /not a workflow/.test(f)));
		P("prt: a `pull_request_target:` key outside `on:` as read THROWS, never passes", (() => { try { parseWorkflowEvents("on:\n    pull_request_target:\n", "x.yml"); return false; } catch { return true; } })());
		P("prt: an `if:` naming the event (no key) is not a trigger", (() => { try { return !parseWorkflowEvents("on:\n  push:\njobs:\n  a:\n    if: github.event_name == 'pull_request_target'\n", "x.yml").includes("pull_request_target"); } catch { return false; } })());
		P("prt: a missing map THROWS", (() => { try { parseActionsEventPolicies("locals {}"); return false; } catch { return true; } })());
		P("prt: an EMPTY workflows list THROWS (empty targets every workflow)", (() => { try { parseActionsEventPolicies(pol().replace('[".github/workflows/cla.yml"]', "[]")); return false; } catch { return true; } })());
		if (fs.existsSync(MAIN) && fs.existsSync(".github/workflows")) {
			const all = fs.readdirSync(".github/workflows").filter((f) => /\.ya?ml$/.test(f)).map((f) => ({ path: `.github/workflows/${f}`, text: fs.readFileSync(`.github/workflows/${f}`, "utf8") }));
			const real = comparePullRequestTargetPolicies({ workflows: all, policies: parseActionsEventPolicies(fs.readFileSync(MAIN, "utf8")) });
			P("prt (real tree): cla.yml and dependabot-overrides-sync.yml are covered, nothing fails", real.failures.length === 0 && real.covered.includes(".github/workflows/cla.yml") && real.covered.includes(".github/workflows/dependabot-overrides-sync.yml"), JSON.stringify(real));
		}
	}

	{
		// ghRead (#8751): a transient is retried, a terminal status is not, and the last error escapes.
		const ghErr = (stderr) => Object.assign(new Error(`Command failed: gh api x\n${stderr}`), { stderr });
		const script = (outcomes) => {
			let calls = 0;
			return {
				exec: () => {
					const o = outcomes[calls++];
					if (o instanceof Error) throw o;
					return o;
				},
				calls: () => calls,
			};
		};
		const quiet = { sleep: () => {}, log: () => {} };
		// A read that THROWS here is a failed assertion, not a crashed self-test.
		const tryRead = (opts) => { try { return ghRead(["api", "x"], opts); } catch { return undefined; } };
		const s502 = script([ghErr("gh: Server Error (HTTP 502)\n"), "[]"]);
		P("ghRead: one HTTP 502 then a 200 returns the body (the 2026-12-03 failure)", tryRead({ ...quiet, exec: s502.exec }) === "[]" && s502.calls() === 2);
		const s404 = script([ghErr("gh: Not Found (HTTP 404)\n"), "[]"]);
		P("ghRead: an HTTP 404 is terminal on the first answer", (() => { try { ghRead(["api", "x"], { ...quiet, exec: s404.exec }); return false; } catch (e) { return /HTTP 404/.test(e.stderr) && s404.calls() === 1; } })());
		const s403 = script([ghErr("gh: Resource not accessible by integration (HTTP 403)\n"), "[]"]);
		P("ghRead: a plain HTTP 403 is terminal", (() => { try { ghRead(["api", "x"], { ...quiet, exec: s403.exec }); return false; } catch { return s403.calls() === 1; } })());
		const sSec = script([ghErr("gh: You have exceeded a secondary rate limit. (HTTP 403)\n"), "ok"]);
		P("ghRead: a 403 naming the secondary rate limit is retried", tryRead({ ...quiet, exec: sSec.exec }) === "ok" && sSec.calls() === 2);
		const sNet = script([ghErr("Get \"https://api.github.com/x\": read tcp: connection reset by peer\n"), "ok"]);
		P("ghRead: a network failure with no HTTP status is retried", tryRead({ ...quiet, exec: sNet.exec }) === "ok" && sNet.calls() === 2);
		const sAll = script([ghErr("gh: Server Error (HTTP 502)\n"), ghErr("gh: Server Error (HTTP 503)\n"), ghErr("gh: Server Error (HTTP 504)\n"), "late"]);
		const slept = [];
		P("ghRead: retries are bounded (3 attempts, backoff 2s then 5s) and the LAST error escapes", (() => { try { ghRead(["api", "x"], { log: () => {}, sleep: (s) => slept.push(s), exec: sAll.exec }); return false; } catch (e) { return /HTTP 504/.test(e.stderr) && sAll.calls() === 3 && slept.join(",") === "2,5"; } })());
		P("ghRead: readLiveRulesets still fails closed when retries are exhausted", readLiveRulesets("x/y", (args) => ghRead(args, { ...quiet, exec: () => { throw ghErr("gh: Server Error (HTTP 502)\n"); } })).rulesets === null);
	}

	P("folded prose finds a claim wrapped across `#` comment lines and reports its first line", (() => { const f = foldProse("x\n# a ruleset on\n#   `dev` here\n"); const m = /ruleset on `dev`/.exec(f.flat); return m !== null && f.lineOf(m.index) === 2; })());

	console.log(pass ? "\nself-test: all passed" : "\nself-test: FAILED");
	return pass;
}

function main() {
	const argv = process.argv.slice(2);
	if (argv.includes("--self-test")) process.exit(selfTest() ? 0 : 1);

	const read = (f) => {
		if (!fs.existsSync(f)) {
			console.error(`::error::check-required-checks: ${f} is missing. Refusing to report agreement between lists one of which does not exist.`);
			process.exit(1);
		}
		return fs.readFileSync(f, "utf8");
	};

	let hclAll;
	let devExcluded;
	let wiring;
	let mergifyBlocks;
	let conditionBlocks;
	let legTable;
	let gateName;
	try {
		hclAll = parseRequiredStatusChecks(read(VARIABLES));
		devExcluded = parseDevFilter(read(MAIN));
		wiring = parseRulesetWiring(read(MAIN));
		mergifyBlocks = parseMergifyCheckBlocks(read(MERGIFY));
		conditionBlocks = parseMergifyConditionBlocks(read(MERGIFY));
		const gateWorkflow = read(GATE_WORKFLOW);
		legTable = parseGateLegTable(gateWorkflow);
		gateName = parseGateNameTemplate(gateWorkflow);
	} catch (e) {
		console.error(`::error::check-required-checks: ${e.message}`);
		process.exit(1);
	}

	// ABSENT MEANS EMPTY, not "skip the rule". Deleting the declaration file must make this LOUDER
	// (every lead becomes a failure), never quieter.
	const divergence = fs.existsSync(DIVERGENCE) ? JSON.parse(fs.readFileSync(DIVERGENCE, "utf8")) : {};

	const { failures, notes, devHcl, mergify } = compare({ hclAll, devExcluded, wiring, mergifyBlocks, divergence });
	// The thread gate names no CHECK, so `compare` above is structurally blind to it — which is
	// exactly why its placement needs its own question asked.
	const gateFailures = compareThreadGate(conditionBlocks);
	failures.push(...gateFailures);

	// The FIFTH list. Measured against `hclAll` unfiltered, because `protect-main` takes the
	// variable whole and main is the branch a never-reportable context wedges. main.tf's dev
	// exclusion list is read as well: it retypes every leg name, so a typo lands there too, and
	// there it is inert — the real leg is not excluded, which the Mergify comparison above also
	// catches on dev.
	const legNameFailures = compareGateLegs({
		legs: legTable.legs,
		template: gateName.template,
		matrixInclude: gateName.matrixInclude,
		legTableJob: legTable.job,
		hclAll,
		filters: [{ where: `${MAIN} (\`${DEV_LOCAL}\`)`, contexts: devExcluded }],
		divergence,
	});
	failures.push(...legNameFailures.failures);
	notes.push(...legNameFailures.notes);

	// THE SIXTH QUESTION, in-tree half: each enumerated review claim, held against what the HCL
	// DECLARES. The live half is below, under `--live`.
	let hclReview;
	try {
		hclReview = parseHclReview(read(MAIN));
	} catch (e) {
		console.error(`::error::check-required-checks: ${e.message}`);
		process.exit(1);
	}
	const readIfPresent = (f) => (fs.existsSync(f) ? fs.readFileSync(f, "utf8") : null);
	const claimsDeclared = compareReviewClaims(evaluateReviewClaims({ claims: REVIEW_CLAIMS, readFile: readIfPresent, reviewByBranch: hclReviewByBranch(hclReview) }), `infra/github (the HCL)`);
	failures.push(...claimsDeclared.failures);
	notes.push(...claimsDeclared.notes);

	// THE SEVENTH QUESTION (#7654): no workflow that reports a context protect-main requires may
	// trigger on an activity type whose run can supersede a decided one on the same head sha.
	const WORKFLOW_DIR = ".github/workflows";
	let triggerFindings;
	let reassert;
	let prTarget;
	try {
		const workflows = fs
			.readdirSync(WORKFLOW_DIR)
			.filter((f) => /\.ya?ml$/.test(f))
			.sort()
			.map((f) => ({ path: `${WORKFLOW_DIR}/${f}`, text: fs.readFileSync(`${WORKFLOW_DIR}/${f}`, "utf8") }));
		triggerFindings = compareTriggerTypes({ workflows, required: hclAll, gateWorkflow: GATE_WORKFLOW });
		// THE EIGHTH, in-tree half: the post-apply re-assertion is wired to every ruleset it must follow.
		reassert = compareUnattributedReassert(read(MAIN));
		// THE NINTH (#8572): every pull_request_target workflow is allowed by a declared Actions policy.
		prTarget = comparePullRequestTargetPolicies({ workflows, policies: parseActionsEventPolicies(read(MAIN)) });
	} catch (e) {
		console.error(`::error::check-required-checks: ${e.message}`);
		process.exit(1);
	}
	failures.push(...triggerFindings.failures);
	failures.push(...reassert.failures);
	failures.push(...prTarget.failures);

	if (argv.includes("--live")) {
		const repo = process.env.GITHUB_REPOSITORY ?? "alethialabs-io/alethialabs";
		const { rulesets, error } = readLiveRulesets(repo);
		console.log(`# Required checks — HCL vs the live rulesets\n`);
		if (!rulesets) {
			console.log(`**Could not read the live rulesets** (\`${error}\`). That is not "no drift" — it is no measurement. This job needs \`administration: read\` on the token.`);
			process.exit(1);
		}
		let drifted = false;
		for (const row of compareLive({ rulesets, hclAll, devExcluded })) {
			const agree = row.missing.length === 0 && row.extra.length === 0;
			drifted = drifted || !agree;
			console.log(`- **${row.name}** (branch \`${row.branch}\`) — live ${row.live}, HCL ${row.expected}${agree ? " · agrees" : ""}`);
			if (row.missing.length) console.log(`  - the HCL requires, the ruleset does NOT: ${row.missing.map((c) => `\`${c}\``).join(", ")} — an unapplied requirement enforces nothing`);
			if (row.extra.length) console.log(`  - the ruleset requires, the HCL does NOT: ${row.extra.map((c) => `\`${c}\``).join(", ")} — an apply would REMOVE these`);
		}
		if (drifted) console.log(`\nThe fix is a \`tofu apply\` in \`infra/github/\`, which is the maintainer's — see #2606. Nothing here can close this by itself.`);

		// THE SIXTH QUESTION, live half (#4942): what a merge needs BESIDES green checks, and whether
		// any document claims more than that.
		console.log(`\n## Review requirements — what a merge needs besides green checks\n`);
		let reviewDrift = false;
		let reviewBlind = false;
		for (const row of compareLiveReview({ rulesets, hcl: hclReview })) {
			const l = row.live;
			if (l === null) {
				reviewBlind = true;
				console.log(`- **${row.name}** (branch \`${row.branch}\`) — **could not read the review rule**: ${row.unreadable}. That is a PARSE problem in this script or a new API shape, not a token-permission one, and it is not "no review drift" — it is no measurement. The status-check comparison above is unaffected.`);
				continue;
			}
			reviewDrift = reviewDrift || row.drift.length > 0;
			console.log(
				`- **${row.name}** (branch \`${row.branch}\`) — \`require_code_owner_review: ${l.requireCodeOwnerReview}\` · ` +
					`\`required_approving_review_count: ${l.requiredApprovingReviewCount}\` · path-scoped \`required_reviewers\`: ${l.requiredReviewers}` +
					`${l.pullRequestRules === 0 ? " · **no `pull_request` rule at all**" : ""}${row.drift.length === 0 ? " · HCL agrees" : ""}`,
			);
			for (const d of row.drift) console.log(`  - drift: ${d}`);
			if (!l.requireCodeOwnerReview && l.requiredApprovingReviewCount === 0 && l.requiredReviewers === 0) {
				console.log(`  - a PR into \`${row.branch}\` can merge with ZERO human review: CODEOWNERS only REQUESTS reviewers here, it does not require them.`);
			}
		}
		const liveClaims = evaluateReviewClaims({ claims: REVIEW_CLAIMS, readFile: readIfPresent, reviewByBranch: new Map(rulesets.map((r) => [r.branch, r.review])) });
		console.log(`\n## Review controls the tree CLAIMS, held against the live rulesets\n`);
		// Only an UNacknowledged false claim counts toward exit 2 — see `reportLiveClaims`.
		const claimReport = reportLiveClaims(liveClaims);
		for (const line of claimReport.lines) console.log(line);
		drifted = drifted || reviewDrift || claimReport.drift;

		// THE EIGHTH QUESTION, live half (#7654): the maintainer's 2026-11-25 decision, false on both.
		console.log(`\n## \`${UNATTRIBUTED}\` — decided false (2026-11-25, #7654)\n`);
		const unattributed = reportUnattributed(rulesets);
		for (const line of unattributed.lines) console.log(line);
		drifted = drifted || unattributed.drift;
		reviewBlind = reviewBlind || unattributed.blind;

		// THE FOURTH QUESTION. `hclAll` is what an apply would require on `main` — main takes the
		// list unfiltered, which is why it is the branch a never-satisfiable context wedges.
		const { jobs, error: jobsError } = readObservedJobs(repo);
		console.log(`\n## Can every required context actually go green?\n`);
		if (!jobs) {
			console.log(`**Could not read recent job conclusions** (\`${jobsError}\`). That is not "every context is fine" — it is no measurement.`);
			process.exit(1);
		}
		const first = neverSatisfied({ contexts: hclAll, observed: collectObservedConclusions(jobs) });
		// `unseen` deepens too, through the workflows whose TEMPLATE matches it (see deepenNeverGreen).
		// 30 DECIDED runs per emitting workflow, paged back through up to 500 listed ones: release-gate
		// runs on every dev PR event and skips on most, so a window of LISTED runs could be all skips.
		const deepSeen = new Map();
		const cleared = deepenNeverGreen({
			repo,
			neverGreen: [...first.neverGreen, ...first.unseen.map((c) => ({ context: c, seen: [] }))],
			jobs,
			depth: 30,
			run: (args) => ghRead(args),
			seenOut: deepSeen,
		});
		// An unseen context the deeper look FOUND, but never green, is a failing job — not a missing one.
		const foundFailing = first.unseen.filter((c) => !cleared.includes(c) && (deepSeen.get(c)?.size ?? 0) > 0);
		const unseen = first.unseen.filter((c) => !cleared.includes(c) && !foundFailing.includes(c));
		const neverGreen = [
			...first.neverGreen.filter((n) => !cleared.includes(n.context)),
			...foundFailing.map((c) => ({ context: c, seen: [...deepSeen.get(c)].sort() })),
		];
		if (cleared.length) console.log(`- cleared on a deeper look (passed further back than the shallow window): ${cleared.map((c) => `\`${c}\``).join(", ")}`);
		if (unseen.length === 0 && neverGreen.length === 0) {
			console.log(`- all ${hclAll.length} context(s) the HCL requires have been observed \`success\` at least once.`);
		}
		for (const c of unseen) console.log(`- **\`${c}\`** — NO job by this name in the last runs read. Applying this would require a context nothing produces: every PR into \`main\` blocks with nothing red to point at, and \`--admin\` becomes the only way past.`);
		for (const n of neverGreen) console.log(`- **\`${n.context}\`** — observed only as ${n.seen.map((x) => `\`${x}\``).join(", ")}, never \`success\`. It exists but has never passed; requiring it wedges \`main\` until it can.`);
		const wedgeRisk = unseen.length > 0 || neverGreen.length > 0;
		if (wedgeRisk) console.log(`\nHold these out of \`required_status_checks\` until each has one observed success, or fix the leg first. See #4510.`);
		// REPORTED HERE TOO. These were computed above and then thrown away: this branch exits
		// without ever reading `failures`, so the drift report could never mention a misplaced
		// review gate it had just found. The PR-time run still catches it, so this was a missing
		// REPORT rather than a missed merge — but a report that silently drops the one finding it
		// already holds is the failure mode this file exists to argue against.
		if (gateFailures.length) {
			console.log(`\n## The review-thread gate\n`);
			for (const f of gateFailures) console.log(`- ${f}`);
			console.log(`\nThis is a \`.mergify.yml\` problem, not ruleset drift — no \`tofu apply\` will fix it.`);
		}
		// AND THE LEG NAMES, for the same reason: this branch already holds the finding, and the
		// drift report is where a human reads about a `main` that will not move. It is also the one
		// finding here that an apply would make WORSE rather than fix.
		if (legNameFailures.failures.length) {
			console.log(`\n## The release-gate leg names\n`);
			for (const f of legNameFailures.failures) console.log(`- ${f}`);
			console.log(`\nThis is a tree problem — \`infra/github\` and \`${GATE_WORKFLOW}\` disagree about which legs exist — and a \`tofu apply\` would not fix it but ENACT it. The PR-time run fails on this too.`);
		}
		// Drift wins over blindness so the tracker issue still opens, and its body carries the
		// "could not read the review rule" line; with no drift, a blind review half is exit 1 — the
		// workflow's "could not look" code — never a clean 0.
		// The seventh and eighth questions' in-tree findings, for the same reason as the two above.
		if (triggerFindings.failures.length || reassert.failures.length || prTarget.failures.length) {
			console.log(`\n## Trigger types, the post-apply re-assertion (#7654) and pull_request_target policies (#8572)\n`);
			for (const f of [...triggerFindings.failures, ...reassert.failures, ...prTarget.failures]) console.log(`- ${f}`);
		}
		process.exit(drifted || gateFailures.length || legNameFailures.failures.length || triggerFindings.failures.length || reassert.failures.length || prTarget.failures.length || wedgeRisk ? 2 : reviewBlind ? 1 : 0);
	}

	for (const n of notes) console.log(`::warning::check-required-checks: ${n}`);
	if (failures.length === 0) {
		// The leg count is stated here because ci.yml's step is named "(HCL vs Mergify)" — true when
		// it was written and now half the question. A reader who sees this line is told what was
		// actually compared, whatever the step above it is called.
		console.log(`check-required-checks: ${devHcl.length} required on ${DEV_RULESET}, ${mergify.length} in ${MERGIFY} — they agree; and ${legTable.legs.length} release-gate leg(s) derived from ${GATE_WORKFLOW} match the contexts typed in ${VARIABLES}.`);
		console.log(`check-required-checks: ${triggerFindings.scoped.length} workflow(s) report a context protect-main requires (${triggerFindings.scoped.map((w) => w.path.replace(/^\.github\/workflows\//, "")).join(", ")}); none triggers on an activity type outside ${SAFE_PR_TYPES.join("/")}. \`${UNATTRIBUTED}\` re-asserted after: ${reassert.wired.join("; ")}. pull_request_target allowed by a declared Actions policy for: ${prTarget.covered.map((p) => p.replace(/^\.github\/workflows\//, "")).join(", ") || "(none use it)"}.`);
		process.exit(0);
	}
	for (const f of failures) console.error(`::error::check-required-checks: ${f}`);
	console.error(`\ncheck-required-checks: ${failures.length} disagreement(s).`);
	process.exit(1);
}

if (import.meta.url === `file://${process.argv[1]}`) main();
