// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Where a project's design file is to live (spec git-app-pr-loop.md §4.3): a repository, a branch and
// a path. Pure schemas, with no database behind them, so a request-body schema (the CLI's
// management route, lib/validations/cli-request-bodies.ts) and the proposal (lib/git/pr-loop/
// proposal.ts) validate a target by one rule.

import { z } from "zod";

/** A git ref name the loop accepts: plain segments, no `..`, no leading or trailing `/` or `-`. */
export const designBranchSchema = z
	.string()
	.min(1)
	.max(200)
	.regex(/^[A-Za-z0-9._/-]+$/)
	.refine((b) => !b.includes("..") && !b.startsWith("/") && !b.endsWith("/") && !b.startsWith("-") && !b.includes("//"), {
		message: "not a plain branch name",
	});

/** A repository-relative path of a YAML file: plain segments only. */
export const designPathSchema = z
	.string()
	.min(1)
	.max(300)
	.regex(/^[A-Za-z0-9._/-]+\.ya?ml$/)
	.refine((p) => p.split("/").every((s) => s !== "" && s !== "." && s !== ".."), { message: "not a plain path" });

/** Where a project's design file is to live: a repository the project's org's installation holds. */
export const designTargetSchema = z.object({
	repoRowId: z.string().uuid(),
	branch: designBranchSchema,
	path: designPathSchema,
});

/** A parsed design target. */
export type DesignTarget = z.infer<typeof designTargetSchema>;
