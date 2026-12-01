// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// What the "Alethia plan" check says on GitHub (spec git-app-pr-loop.md §4.6, GIT-G5).
//
// A check's title and summary are shown to EVERYONE who can see the repository — for a public
// repository, the world. So they are rendered from an ALLOW-LIST of fields and nothing else: an
// outcome from a closed set, counts, environment names, a closed reason per environment, the verify
// verdict and the first characters of the plan digest. Raw plan output, refusal text, logs, error
// messages and anything else a job produced never reach a check: there is no field to put them in.
//
// The allow-list is enforced at run time as well as by the type: `renderCheckOutput` parses its input
// with STRICT schemas, so a caller that smuggles an extra key in (a widened object, a spread) is
// refused rather than rendered. The test pins that.
//
// Names come from the design file or the database and are written by whoever pushed, so each is
// stripped of control characters and Markdown syntax and cut short before it is rendered.

import { z } from "zod";
import type { GitCheckConclusion } from "@/lib/git/provider/git-provider";

/** The check's name on GitHub. */
export const CHECK_NAME = "Alethia plan";

/** How many characters of the plan digest the check shows. */
const DIGEST_PREFIX_LENGTH = 12;

/** The longest name rendered. */
const NAME_MAX = 63;

/** Why an environment was not planned, as the check may name it. */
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

/** One environment's line. */
const environmentLine = z
	.object({
		name: z.string(),
		state: z.enum(["planning", "planned", "failed", "not_planned"]),
		reason: notPlannedReason.optional(),
		verdict: z.enum(["pass", "fail", "warn", "not_evaluable"]).optional(),
		digest: z
			.string()
			.regex(/^[0-9a-f]{64}$/)
			.optional(),
	})
	.strict();

/** The counts of the design plan. */
const designCounts = z
	.object({
		environments: z.number().int().nonnegative(),
		components: z.number().int().nonnegative(),
		updates: z.number().int().nonnegative(),
		addon_enables: z.number().int().nonnegative(),
		addon_updates: z.number().int().nonnegative(),
	})
	.strict();

/**
 * Where the loop is for one pull request head. Each is a closed outcome the check states in fixed words.
 *
 *   - `fork`           — the head is in another repository; nothing is planned (§4.6).
 *   - `file_removed`   — the head deletes the design file; nothing is planned, nothing is removed.
 *   - `no_actor`       — the installation's installer can no longer plan this project.
 *   - `design_failed`  — the design file could not be read or planned.
 *   - `design_refused` — the design file plans with problems (`problems` counts them).
 *   - `no_change`      — the file plans as no change.
 *   - `planning`       — the plans of the changed environments are running.
 *   - `done`           — every changed environment has an answer; the lines say which.
 */
const checkSummaryInput = z
	.object({
		outcome: z.enum([
			"fork",
			"file_removed",
			"no_actor",
			"design_failed",
			"design_refused",
			"no_change",
			"planning",
			"done",
		]),
		counts: designCounts.optional(),
		problems: z.number().int().nonnegative().optional(),
		environments: z.array(environmentLine).optional(),
		new_environments: z.array(z.string()).optional(),
	})
	.strict();

/** The allow-listed input of a check. */
export type CheckSummaryInput = z.infer<typeof checkSummaryInput>;

/** One environment line of a check. */
export type CheckEnvironmentLine = z.infer<typeof environmentLine>;

/** A check's rendered output. `conclusion` is null while the check is still in progress. */
export interface CheckOutput {
	title: string;
	summary: string;
	conclusion: GitCheckConclusion | null;
}

/** An input to {@link renderCheckOutput} that carries something outside the allow-list. */
export class CheckSummaryRefusedError extends Error {
	/** Builds the refusal. The message names the offending path, never its value. */
	constructor(path: string) {
		super(`a check summary may not carry ${path || "this input"}`);
		this.name = "CheckSummaryRefusedError";
	}
}

/** A name, safe to render: letters, digits, `.`, `_`, `-` and spaces only, at most {@link NAME_MAX} long. */
export function safeName(name: string): string {
	// The names an environment or component may carry are DNS-label-like; anything else — Markdown,
	// a URL's `:` and `/` (GitHub links a bare URL), a control character — is dropped.
	const plain = name.replace(/[^A-Za-z0-9._ -]/g, "");
	const trimmed = plain.trim();
	const cut = trimmed.length > NAME_MAX ? `${trimmed.slice(0, NAME_MAX - 1)}…` : trimmed;
	return cut === "" ? "(unnamed)" : cut;
}

/** The words for an environment that was not planned. */
const REASON_WORDS: Record<z.infer<typeof notPlannedReason>, string> = {
	not_in_file: "not described by the file",
	new_environment: "created by the file — planned after the merge",
	environment_changes: "the file changes the environment itself — planned after the merge",
	problems: "the file cannot be applied to it as written",
	addon_changes: "add-on changes are planned after the merge",
	no_design_plan: "the design plan is not available",
	superseded: "a newer commit is being planned",
	refused: "the plan was refused — see the project in the console",
};

/** The line of one environment. */
function environmentLineText(line: CheckEnvironmentLine): string {
	const name = `**${safeName(line.name)}**`;
	switch (line.state) {
		case "planning":
			return `- ${name}: planning`;
		case "failed":
			return `- ${name}: the plan failed — see the project in the console`;
		case "not_planned":
			return `- ${name}: not planned — ${REASON_WORDS[line.reason ?? "refused"]}`;
		case "planned": {
			const verdict = line.verdict ? `, verification ${line.verdict.replace("_", " ")}` : "";
			const digest = line.digest ? `, plan \`${line.digest.slice(0, DIGEST_PREFIX_LENGTH)}\`` : "";
			return `- ${name}: planned${verdict}${digest}`;
		}
	}
}

/** The counts line, when there are counts. */
function countsText(counts: CheckSummaryInput["counts"]): string | null {
	if (!counts) return null;
	return [
		`${counts.components} component(s) to create`,
		`${counts.updates} to update`,
		`${counts.environments} environment(s) to create`,
		`${counts.addon_enables} add-on(s) to enable`,
		`${counts.addon_updates} to change`,
	].join(", ");
}

/** The conclusion of a `done` check: failed beats not planned beats planned. */
function doneConclusion(lines: readonly CheckEnvironmentLine[]): GitCheckConclusion {
	if (lines.some((l) => l.state === "failed" || l.verdict === "fail")) return "failure";
	if (lines.length === 0 || lines.some((l) => l.state !== "planned")) return "neutral";
	return "success";
}

/**
 * Renders a check from an allow-listed input. Throws {@link CheckSummaryRefusedError} for an input with
 * any field the allow-list does not name, or a value outside its closed set.
 */
export function renderCheckOutput(input: unknown): CheckOutput {
	const parsed = checkSummaryInput.safeParse(input);
	if (!parsed.success) throw new CheckSummaryRefusedError(parsed.error.issues[0]?.path.join(".") ?? "");
	const s = parsed.data;
	const counts = countsText(s.counts);
	const lines = (s.environments ?? []).map(environmentLineText);
	const created = (s.new_environments ?? []).map((n) => `- **${safeName(n)}**: new — planned after the merge`);
	const body = [counts, [...lines, ...created].join("\n")].filter((p): p is string => p !== null && p !== "").join("\n\n");
	switch (s.outcome) {
		case "fork":
			return {
				title: "Not planned: the change comes from a fork",
				summary:
					"Alethia plans pull requests whose head branch is in this repository. A pull request from a fork is not planned and receives no access.",
				conclusion: "neutral",
			};
		case "file_removed":
			return {
				title: "Not planned: the design file is removed",
				summary: "This change removes the design file. Nothing is planned, and removing the file removes nothing.",
				conclusion: "neutral",
			};
		case "no_actor":
			return {
				title: "Not planned: the installation needs attention",
				summary:
					"The person who installed the Alethia app can no longer plan this project. Reinstall the app as a member who can, then push again.",
				conclusion: "action_required",
			};
		case "design_failed":
			return {
				title: "The design file could not be planned",
				summary: "The design file could not be read or planned. See the project in the console.",
				conclusion: "failure",
			};
		case "design_refused":
			return {
				title: `The design file cannot be applied as written (${s.problems ?? 0} problem(s))`,
				summary: ["Run `alethia plan` on this branch to see each problem.", body].filter((p) => p !== "").join("\n\n"),
				conclusion: "failure",
			};
		case "no_change":
			return { title: "No change", summary: "The design file plans as no change.", conclusion: "success" };
		case "planning":
			return { title: "Planning", summary: body === "" ? "Planning the changed environments." : body, conclusion: null };
		case "done": {
			const conclusion = doneConclusion(s.environments ?? []);
			const title =
				conclusion === "success"
					? "Planned"
					: conclusion === "failure"
						? "A plan failed or did not verify"
						: "Planned in part";
			return { title, summary: body, conclusion };
		}
	}
}
