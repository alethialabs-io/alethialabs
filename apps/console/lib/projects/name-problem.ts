// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import "server-only";

import { normalizeProjectName } from "@/lib/utils/slugify";
import { PROJECT_NAME_MAX_LENGTH, projectSchema } from "@/lib/validations/project-form.schema";

/**
 * The project-name rule, READ from `project-form.schema.ts` rather than retyped.
 *
 * The content rule (`refineProjectName`) and the `PROJECT_NAME_MAX_LENGTH` bound are the schema's, so widening or
 * narrowing the rule there moves this with it. That matters here more than it usually would: the
 * console's ONE create screen applies all three rules client-side (see `configure-project.tsx`) and
 * the action applied NONE of them, which is the second half of #4644 — `projects.project_name` is
 * an unbounded `text()` column, so the action was reachable with a name no schema had seen.
 */
const PROJECT_NAME_RULE = projectSchema.shape.project_name;

/**
 * Why this project name is refused, or `null` if it is fine.
 *
 * The PREDICATE is always the schema's — nothing here decides whether a name passes. What is
 * decided here is the WORDING, and the mapping below is not a pass-through, so read it as three
 * separate calls rather than one:
 *
 *   · `too_big` — the schema passes NO message to its `.max()`, so zod's default ("Too big:
 *     expected string to have <=100 characters") is what a user would otherwise be shown. The
 *     sentence written here is the one `updateProjectName` and the Configure form already show, and
 *     its NUMBER is interpolated from `PROJECT_NAME_MAX_LENGTH` rather than typed.
 *   · `too_small` — the schema's own message is "Project name is required"; the console's two name
 *     fields both say "A project name is required", so that is what is returned. A deliberate
 *     override of a message that exists, not a gap being filled.
 *   · anything else — `issue.message` verbatim. Today those are `refineProjectName`'s two
 *     sentences (an invisible character; no Latin, Cyrillic or Greek letter or digit), which need no help; a rule added to the schema later
 *     therefore arrives here with its own wording instead of silently reading as a too-long name.
 *
 * `"Enter a valid project name"` is unreachable while zod reports at least one issue per failure,
 * and exists so a `safeParse` that somehow failed with an empty `issues` array cannot return `null`
 * — which would read as "this name is fine".
 *
 * @param name the display name as submitted
 * @returns a sentence to show the user, or null when the name passes
 */
export function projectNameProblem(name: unknown): string | null {
	const parsed = PROJECT_NAME_RULE.safeParse(
		typeof name === "string" ? normalizeProjectName(name) : name,
	);
	if (parsed.success) return null;
	const issue = parsed.error.issues[0];
	if (!issue) return "Enter a valid project name";
	if (issue.code === "too_small") return "A project name is required";
	if (issue.code === "too_big")
		return `Project name must be ${PROJECT_NAME_MAX_LENGTH} characters or fewer`;
	return issue.message;
}

/**
 * A name `projectNameProblem` refuses, as something a caller can CATCH.
 *
 * `createProject` keeps the throwing shape (see its JSDoc), so the only way {@link tryCreateProject}
 * can tell "the name broke a rule" apart from "the database fell over" is the error's TYPE. A bare
 * `new Error(problem)` is indistinguishable from either.
 *
 * THIS CLASS IS THE REASON THE GUARD CAN STAY FIRST. Without a catchable type the wrapper would have
 * to re-ask the rule before delegating — which means before `authorize`, since the wrapper is its own
 * `"use server"` export — and an unauthenticated POST to that action id would get the validator's
 * answer. With it, the rule is asked once, inside `createProject`, after its `authorize`, and the
 * refusal travels back out as a value. It is caught in exactly one place; `grep ProjectNameInvalid`
 * is the whole audit.
 *
 * It lives here, outside the `"use server"` action file, because a runtime export of that file is a
 * POST-addressable action; this module is server-only and exports nothing a request can call.
 */
export class ProjectNameInvalidError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ProjectNameInvalidError";
	}
}
