// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// What the one plan-summary comment on a pull request says (spec git-app-pr-loop.md §4.4 layer 2,
// §4.6, GIT-G11).
//
// A pull request comment is shown to everyone who can see the repository — for a public repository,
// the world — so it is rendered the way the "Alethia plan" check is (lib/git/pr-loop/summary.ts): from
// an ALLOW-LIST of fields and nothing else. The fields are the head commit, and per environment its
// name, a closed state, a closed not-planned reason, the verify verdict, the plan digest and the cost
// the plan's Infracost estimate states as NUMBERS. Raw plan output, refusal text, logs, error messages
// and resource addresses never reach the comment: there is no field to put them in.
//
// The allow-list is enforced at run time as well as by the type: `renderPlanComment` parses its input
// with STRICT schemas, so a caller that smuggles an extra key in is refused rather than rendered.
//
// Environment names are written by whoever pushed, so each goes through the check's `safeName`
// (letters, digits, `.`, `_`, `-` and spaces, cut short): no Markdown, no table pipe, no link. Money
// is formatted by @repo/format only — the comment never writes a currency symbol or rounds itself.

import { formatMonthlyDelta, formatMonthlyRate } from "@repo/format";
import { z } from "zod";
import { safeName } from "@/lib/git/pr-loop/summary";

/** How many characters of the head commit and of a plan digest the comment shows. */
const SHA_PREFIX_LENGTH = 12;

/** The most environment rows rendered; the rest are counted, so a comment stays far below GitHub's cap. */
const MAX_ROWS = 50;

/** Why an environment was not planned, as the comment may name it (the check's closed set). */
const notPlannedReason = z.enum([
	"not_in_file",
	"new_environment",
	"environment_changes",
	"problems",
	"addon_changes",
	"no_design_plan",
	"superseded",
	"refused",
]);

/** What a plan's cost estimate states, as numbers in major units of `currency`. */
const environmentCost = z
	.object({
		/** ISO 4217 — `Intl` throws on a code it does not know. */
		currency: z.string().regex(/^[A-Z]{3}$/),
		/** The monthly cost CHANGE the plan makes; null when the estimate does not state one. */
		delta: z.number().nullable(),
		/** The monthly cost after the plan; null when the estimate does not state one. */
		total: z.number().nullable(),
	})
	.strict();

/** One environment's row. */
const environmentRow = z
	.object({
		name: z.string(),
		state: z.enum(["planning", "planned", "failed", "not_planned"]),
		reason: notPlannedReason.optional(),
		/** How a failed plan failed: its job ended before a runner started it, or it ran and failed. */
		failure: z.enum(["not_started", "failed"]).optional(),
		verdict: z.enum(["pass", "fail", "warn", "not_evaluable"]).optional(),
		digest: z
			.string()
			.regex(/^[0-9a-f]{64}$/)
			.optional(),
		cost: environmentCost.optional(),
	})
	.strict();

/** The allow-listed input of the comment. */
const planCommentInput = z
	.object({
		head_sha: z.string().regex(/^[0-9a-f]{40}$/),
		environments: z.array(environmentRow).max(10_000),
		/**
		 * Set when the pull request is no longer planned at all: `not_git_managed` — the project was
		 * switched back to the console (git → ui, #8501). The environments are then not rendered.
		 */
		status: z.enum(["not_git_managed"]).optional(),
		/**
		 * The changed environments the project's `pr_plan_environments` setting does not plan on a pull
		 * request (#8483), by name: each gets a row with one fixed reason and no cost.
		 */
		skipped_environments: z.array(z.string()).max(10_000).optional(),
	})
	.strict();

/** The allow-listed input of the comment. */
export type PlanCommentInput = z.infer<typeof planCommentInput>;

/** One environment row of the comment. */
export type PlanCommentRow = z.infer<typeof environmentRow>;

/** The cost of one row. */
export type PlanCommentCost = z.infer<typeof environmentCost>;

/** An input to {@link renderPlanComment} that carries something outside the allow-list. */
export class PlanCommentRefusedError extends Error {
	/** Builds the refusal. The message names the offending path, never its value. */
	constructor(path: string) {
		super(`a plan comment may not carry ${path || "this input"}`);
		this.name = "PlanCommentRefusedError";
	}
}

/** The words for an environment that was not planned. */
const REASON_WORDS: Record<z.infer<typeof notPlannedReason>, string> = {
	not_in_file: "not described by the file",
	new_environment: "created by the file, planned after the merge",
	environment_changes: "the environment itself changes, planned after the merge",
	problems: "the file cannot be applied to it as written",
	addon_changes: "add-on changes are planned after the merge",
	no_design_plan: "the design plan is not available",
	superseded: "a newer commit is being planned",
	refused: "the plan was refused, see the project in the console",
};

/** The "Plan" cell of an environment the project's setting does not plan on a pull request (#8483). */
const SKIPPED_BY_SETTING_CELL = "skipped: this project's settings plan it after the merge, not on a pull request";

/** The "Plan" cell of a row. */
function planCell(row: PlanCommentRow): string {
	switch (row.state) {
		case "planning":
			return "planning";
		case "failed":
			return row.failure === "not_started"
				? "not started: the plan job ended before a runner picked it up"
				: "failed, see the project in the console";
		case "not_planned":
			return `not planned: ${REASON_WORDS[row.reason ?? "refused"]}`;
		case "planned":
			return row.digest ? `planned \`${row.digest.slice(0, SHA_PREFIX_LENGTH)}\`` : "planned";
	}
}

/** The "Verification" cell of a row. */
function verdictCell(row: PlanCommentRow): string {
	return row.state === "planned" && row.verdict ? row.verdict.replace("_", " ") : "–";
}

/** The two cost cells of a row: the monthly change and the monthly total after it. */
function costCells(row: PlanCommentRow): [string, string] {
	if (row.state !== "planned") return ["–", "–"];
	if (!row.cost) return ["not estimated", "not estimated"];
	const { currency, delta, total } = row.cost;
	return [
		delta === null ? "not estimated" : formatMonthlyDelta(delta, "exact", currency),
		total === null ? "not estimated" : formatMonthlyRate(total, "exact", currency),
	];
}

/**
 * The sum of the planned rows' monthly changes, or null when there is nothing to sum, or when the
 * rows are not in one currency (adding dollars to euros is not a number).
 */
function totalDelta(rows: readonly PlanCommentRow[]): { amount: number; currency: string } | null {
	const costed = rows.filter((r) => r.state === "planned" && r.cost && r.cost.delta !== null);
	if (costed.length === 0) return null;
	const currencies = new Set(costed.map((r) => r.cost?.currency));
	if (currencies.size !== 1) return null;
	const currency = costed[0]?.cost?.currency;
	if (!currency) return null;
	return { amount: costed.reduce((sum, r) => sum + (r.cost?.delta ?? 0), 0), currency };
}

/**
 * Renders the comment's body from an allow-listed input. Throws {@link PlanCommentRefusedError} for an
 * input with any field the allow-list does not name, or a value outside its closed set. The body does
 * not carry the hidden marker: the host adds it from the comment's key (`upsertComment`).
 */
export function renderPlanComment(input: unknown): string {
	const parsed = planCommentInput.safeParse(input);
	if (!parsed.success) throw new PlanCommentRefusedError(parsed.error.issues[0]?.path.join(".") ?? "");
	const { head_sha: headSha, environments, status } = parsed.data;
	const skipped = parsed.data.skipped_environments ?? [];
	const commit = `\`${headSha.slice(0, SHA_PREFIX_LENGTH)}\``;
	const parts: string[] = ["### Alethia plan"];
	if (status === "not_git_managed") {
		parts.push(
			`Commit ${commit}: this project is no longer managed in git, so this pull request is no longer planned. Its design is now edited in the Alethia console; the design file stays in the repository and is not read.`,
		);
		return parts.join("\n\n");
	}
	if (environments.length === 0 && skipped.length === 0) {
		parts.push(`Commit ${commit}: no existing environment is planned by this change.`);
	} else {
		parts.push(
			environments.length === 0
				? `Commit ${commit}: this project's settings do not plan any environment this change touches on a pull request.`
				: `Commit ${commit}: the plan of each environment this change touches.`,
		);
		const shown = environments.slice(0, MAX_ROWS);
		const shownSkipped = skipped.slice(0, MAX_ROWS - shown.length);
		const table = [
			"| Environment | Plan | Verification | Monthly cost change | Monthly cost after |",
			"| --- | --- | --- | --- | --- |",
			...shown.map((row) => {
				const [delta, total] = costCells(row);
				return `| ${safeName(row.name)} | ${planCell(row)} | ${verdictCell(row)} | ${delta} | ${total} |`;
			}),
			...shownSkipped.map((name) => `| ${safeName(name)} | ${SKIPPED_BY_SETTING_CELL} | – | – | – |`),
		];
		parts.push(table.join("\n"));
		const hidden = environments.length + skipped.length - shown.length - shownSkipped.length;
		if (hidden > 0) {
			parts.push(`${hidden} more environment(s) are listed in the console.`);
		}
		const sum = totalDelta(environments);
		if (sum) parts.push(`**Total monthly cost change:** ${formatMonthlyDelta(sum.amount, "exact", sum.currency)}`);
	}
	parts.push(
		"Costs are the Infracost estimate of each plan. This comment is updated in place on every push; the check on the commit is the authoritative result.",
	);
	return parts.join("\n\n");
}
