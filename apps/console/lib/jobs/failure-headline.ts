// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// A FAILED JOB'S HEADLINE, in plain words: what the Jobs verdict and the Approvals strip print in
// place of the raw error. Pure — no React, no client — so both surfaces and their tests share it.

import { z } from "zod";
import type { JobLogEntry } from "@/hooks/use-job-log-stream";
import { groupAdvice, summarizeFailure } from "@/lib/jobs/failure-summary";

/**
 * How many log lines, from the end, are read for errors. A failed apply prints its errors last, and
 * the head of a long log is the plan and the creates that worked.
 */
const LOG_TAIL_LINES = 2000;

// The runner's own classification of the failure (packages/core/provisioner, #9543 and the
// permission classifier): `failure_hint` is a sentence it decided, not prose to parse. Read through a
// schema because the column is typed, not validated (job-result.ts).
const failureHintSchema = z.object({ failure_hint: z.string().min(1) });

/** The runner's failure hint on a job, or null when it recorded none. */
export function readFailureHint(executionMetadata: unknown): string | null {
	const parsed = failureHintSchema.safeParse(executionMetadata);
	return parsed.success ? parsed.data.failure_hint : null;
}

/**
 * Whether `text` opens with a code identifier — a resource address, a path, a snake_case or camelCase
 * name ("aws_iam_role_policy.ci_deployer", "module.vpc", "iamRole"). Capitalising one corrupts it
 * ("Aws_iam_role_policy…", re-audit 3), so a sentence that starts with one keeps its first letter.
 */
export function startsWithIdentifier(text: string): boolean {
	const first = text.trim().split(/\s/, 1)[0] ?? "";
	return /[_./:[\]]/.test(first.replace(/[.,;:]$/, "")) || /^[a-z0-9]+[A-Z]/.test(first);
}

/**
 * `text` as a sentence: its first letter capitalised (the runner's hints are clauses, the page shows
 * sentences) unless it opens with a code identifier, and a full stop when it has none.
 */
export function sentence(text: string): string {
	const trimmed = text.trim();
	const capital = startsWithIdentifier(trimmed) ? trimmed : `${trimmed.charAt(0).toUpperCase()}${trimmed.slice(1)}`;
	return /[.!?]$/.test(capital) ? capital : `${capital}.`;
}

/** The text a failure is read from: the end of the log, else the job's error message. */
export function failureText(logs: readonly JobLogEntry[], errorMessage: string | null): string {
	const tail = logs.slice(-LOG_TAIL_LINES).map((l) => l.log_chunk).join("\n");
	return /(?<![A-Za-z])Error: /.test(tail) ? tail : (errorMessage ?? "");
}

// The region a job ran in, from its frozen config. Read through a schema: the column is JSONB.
/** A verifier refusal as the runner words it: `verify: <rule> failed: <finding>`. */
const VERIFY_REFUSAL = /^\s*verify:\s*\S+\s+failed:\s*([\s\S]+)$/i;
/** The longest headline printed before it is cut at a word. */
const HEADLINE_MAX = 160;

/** The first sentence of `text`, cut at a word past HEADLINE_MAX, as a sentence. */
function firstSentence(text: string): string {
	const one = text.trim().split("\n")[0] ?? "";
	const end = one.search(/\.(\s|$)/);
	const clause = end < 0 ? one : one.slice(0, end);
	const cut = clause.length > HEADLINE_MAX ? `${clause.slice(0, clause.lastIndexOf(" ", HEADLINE_MAX))}…` : clause;
	return sentence(cut);
}

/**
 * A failed job's verdict headline, in plain words (the approved jobs mockup's `.verdict2 .vt`): the
 * runner's hint when it recorded one, else the advice for the first cause read from the log, else
 * the finding of a verifier refusal, else the first sentence of the error. Null when there is nothing
 * to say. The full error stays in the log, on the line the verdict links to.
 */
export function failureHeadline(logs: readonly JobLogEntry[], errorMessage: string | null, executionMetadata: unknown): string | null {
	const hint = readFailureHint(executionMetadata);
	if (hint) return sentence(hint);
	const summary = summarizeFailure(failureText(logs, errorMessage));
	const advice = summary.primary ? groupAdvice(summary.primary) : null;
	if (advice) return advice;
	if (!errorMessage) return null;
	const refusal = VERIFY_REFUSAL.exec(errorMessage);
	return firstSentence((refusal?.[1] ?? errorMessage).replace(/^\s*error:\s*/i, ""));
}

